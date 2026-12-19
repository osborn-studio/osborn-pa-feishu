// Workbench prototype. Scheduling creates a block, moving updates one in place:
//   1. drag a goal from the right panel into a calendar slot   → scheduleGoal (source: workbench_drag)
//   2. drag an existing block or choose "改时间…"               → rescheduleBlock
//   3. click "安排…" and fill in a time                         → scheduleGoal (source: workbench_form)
// Storage, chosen by the address:
//   default        in-memory reference port backed by localStorage (synthetic
//                  data; tabs share one store, a stale tab gets a conflict).
//   ?data=base     the current Base through the Base JS SDK, as the viewing
//                  user (only inside a Base plugin). Never falls back to the
//                  local store if the SDK is unavailable.

import { createMemoryPort } from "../../rules/src/memory-port.js";
import { scheduleGoal, rescheduleBlock, cancelBlock, completeBlock, reconcile, createGoal, updateGoalPriority, joinWorkspace, createProject, updateProjectInputs, pinProject, unpinProject, addStakeholder, recordReview } from "../../rules/src/commands.js";
import { redactBlockForViewer } from "../../rules/src/policy.js";
import { scoreGoal, compareGoals } from "../../rules/src/priority.js";
import { BUCKETS, MAX_CATCH_UP_DAYS } from "../../rules/src/period-shift.js";
import { runPeriodShift } from "../../rules/src/period-shift-run.js";
import { cancelOccurrence, createSeries, editOccurrence, generateSeriesWindow } from "../../rules/src/series-run.js";
import { addDays, DEFAULT_TIMEZONE, diffDays, wallParts, wallToInstant } from "../../rules/src/time.js";
import { GRID, weekDays, slotsPerDay, slotToRange, blockPlacement, moveRange } from "./slots.js";
import { changeGoal, completeBlockAndCheckGoal, completionPreview } from "../../rules/src/goal-run.js";
import { appendGoalActions, confirmGoal, BUCKET_LABELS, createGoalDetails, createBucketSection, markGoalReadOnly } from "./goal-card.js";
import { accessHint, hiddenGoalsHint, uiCapabilities, visibleGoals } from "./capabilities.js";
import { reasonMessage, detailedReceiptReason as receiptReason } from "./reasons.js";
import { createQuadrantMatrix, appendPriorityControl } from "./quadrant.js";
import { createProjectCard, rankProjects } from "./project-card.js";
import { createReviewForm, createReviewView } from "./review-view.js";
import { createDayCloseView, openDayClose } from "./day-close-view.js";
import { createTodayView } from "./today-view.js";
import { scheduleFocus, slotReadError, suggestSlot } from "./focus-slot.js";
import { ACTORS, buildSeed, upgradePreview } from "./seed.js";
import { createBaseSdkPort, withTimeout, loadBitable, embeddedBitable } from "./base-sdk-port.js";
import { classifyInstall, conflictReason, isCoreField } from "../../installer/src/plan.js";
import { readInstallSnapshot, applyBaseSetup, canResumeSetup, persistBlockedUpgrade, projectFeaturesForPlan, PROFILE } from "./base-setup.js";
import { MANIFEST } from "../../schema/manifest.js";

let TZ = DEFAULT_TIMEZONE;
const STORE_KEY = "osborn-pa-workbench:v1";
const GOAL_MIME = "application/x-osborn-goal";
const BLOCK_MIME = "application/x-osborn-block";
const STATUS_LABELS = { committed: "已保存", duplicate: "已存在（未重复创建）", conflict: "版本冲突，未覆盖", rejected: "被拒绝", unknown: "结果待确认", not_committed: "确认未保存" };

let today = wallParts(Date.now(), TZ).date;
let viewMonday = weekDays(today)[0];
let showTimeGrid = false;
let actorKey = "alice";
let goalView = "board";
let goalUpdatesAvailable = true;
let seriesAvailable = true;
const views = { today: renderToday, workbench: renderWorkbench, projects: renderProjects, reviews: renderReviews };
let currentView = "workbench";
let renderVersion = 0;
let projectFeatures = projectFeaturesForPlan([]);
const pendingDrops = new Map(); // operationKey -> {goalId, startMs, endMs, title}
const $ = (sel) => document.querySelector(sel);

// After a local storage failure keep this session in memory. Reloading a
// stale snapshot on the next read would silently undo the user's last edit.
let temporaryStore = false;
function useTemporaryStore(message) {
  temporaryStore = true;
  const hint = $("#storageHint");
  hint.textContent = `${message}，更改只在当前页面有效`;
  hint.hidden = false;
}

function localPort() {
  const seed = buildSeed(viewMonday, TZ, today);
  const store = {
    load() {
      if (temporaryStore) return null;
      try { return upgradePreview(JSON.parse(localStorage.getItem(STORE_KEY) || "null"), seed); }
      catch { useTemporaryStore("本地数据读取失败"); return null; }
    },
    save(s) {
      if (temporaryStore) return;
      try { localStorage.setItem(STORE_KEY, JSON.stringify(s)); }
      catch { useTemporaryStore("本地数据保存失败"); }
    },
  };
  const reviewerLabels = new Map(Object.values(ACTORS).map((a) => [a.userId, a.label]));
  return createMemoryPort(seed, { store, tz: TZ, reviewerLabels, faults: { latencyMs: 250 } });
}
// Inside the table-view extension there is no query string: always Base mode.
const MODE = embeddedBitable() || new URLSearchParams(location.search).get("data") === "base" ? "base" : "local";
let port = MODE === "local" ? localPort() : null;
let baseActor = null; // resolved viewing user in base mode

const actor = () => ({ ...(baseActor || ACTORS[actorKey]), source: "workbench" });
const fmtTime = (ms, tz = TZ) => { const p = wallParts(ms, tz); return `${String(p.hour).padStart(2, "0")}:${String(p.minute).padStart(2, "0")}`; };
const newKey = (prefix) => `${prefix}:${crypto.randomUUID()}`;
// Receipts use the same timezone as the calendar, not the browser's.
const fmtClock = (ms) => { const p = wallParts(ms, TZ); return [p.hour, p.minute, p.second].map((n) => String(n).padStart(2, "0")).join(":"); };

// A stale SDK cache can briefly show both clients their own successful
// write. Detect a different winner of the same revision on a later refresh.
const confirmedBlocks = new Map();
function checkBlockReceipts(blocks) {
  for (const block of blocks) {
    const saved = confirmedBlocks.get(block.id);
    if (!saved || block.revision < saved.revision) continue;
    if (block.revision === saved.revision) {
      if (block.lastOperationKey === saved.key) continue;
      saved.li.className = "st-conflict";
      saved.li.dataset.status = "conflict";
      saved.li.textContent = `${saved.label} → 同一版本被另一处修改，请核对最新安排`;
      $("#log").prepend(saved.li);
    }
    confirmedBlocks.delete(block.id);
  }
}

function logReceipt(label, r, retry) {
  // retry() re-sends the same operation key and resolves to a receipt.
  const li = document.createElement("li");
  li.className = `st-${r.status}`;
  li.dataset.status = r.status;
  if (r.reason === "slot_review" || r.reason === "slot_withdrawn") {
    // An insert occurred. The usual stale-edit message would be misleading.
    li.textContent = `${fmtClock(Date.now())} ${label} → ${reasonMessage(r.reason)}`;
    $("#log").prepend(li);
    return;
  }
  const reason = receiptReason(r);
  let status = temporaryStore && r.status === "committed" ? "仅保存在本页" : STATUS_LABELS[r.status];
  if (r.status === "conflict" && r.reason === "block_changed") status = "版本冲突";
  if (r.block?.lastOperationKey && r.block.lastOperationKey === r.operationKey) {
    confirmedBlocks.set(r.block.id, { revision: r.block.revision, key: r.operationKey, li, label });
  }
  li.textContent = `${fmtClock(Date.now())} ${label} → ${status}${reason ? `（${reason}）` : ""}`;
  if (r.reason === "block_busy") {
    const refresh = document.createElement("button");
    refresh.textContent = "刷新安排";
    refresh.onclick = () => render();
    li.append(refresh);
  }
  if (r.status === "unknown") {
    const viewerId = actor().userId;
    // One key cannot reconcile a multi-row operation. Refresh all rows.
    if (r.reason === "goal_unconfirmed") {
      const refresh = document.createElement("button");
      refresh.textContent = "刷新核对";
      refresh.onclick = () => render();
      li.append(refresh);
      $("#log").prepend(li);
      return;
    }
    const rec = document.createElement("button");
    rec.textContent = "对账";
    const again = document.createElement("button");
    again.textContent = "用同一键重试";
    const settle = (x) => { if (x.status !== "unknown") { rec.disabled = again.disabled = true; } };
    rec.onclick = async () => {
      let x;
      try { x = await reconcile(port, r.operationKey, r.blockCheck); }
      catch {
        if (actor().userId === viewerId) logReceipt("对账", { status: "rejected", reason: "read_failed" });
        return;
      }
      if (actor().userId !== viewerId) return;
      logReceipt("对账", x, retry);
      settle(x);
      if (x.status !== "unknown") pendingDrops.delete(r.operationKey);
      render();
    };
    again.onclick = async () => settle(await retry());
    li.append(rec);
    if (retry && !r.blockCheck) li.append(again);
  }
  $("#log").prepend(li);
}

async function shiftOnOpen() {
  if (!goalUpdatesAvailable || !uiCapabilities(actor()).canWrite) return;
  const viewer = actor();
  const messages = [];
  try {
    const { moved, skippedConflict, needsReview, failed } = await runPeriodShift(port, viewer, today, { tz: TZ });
    if ((moved || skippedConflict) && ["workbench", "today"].includes(currentView)) render();
    if (moved) messages.push(`${moved} 个目标已顺延`);
    if (skippedConflict) messages.push(`${skippedConflict} 个因已修改而跳过`);
    if (needsReview.length) messages.push(`${needsReview.length} 个超过 ${MAX_CATCH_UP_DAYS} 天，请核对`);
    if (failed) messages.push(`${failed} 个未确认，请刷新查看`);
  } catch {
    messages.push("读取失败，本次已跳过");
  }
  if (!messages.length || actor().userId !== viewer.userId) return;
  const li = document.createElement("li");
  li.textContent = `${fmtClock(Date.now())} 周期迁移：${messages.join("；")}`;
  $("#log").prepend(li);
}

async function generateOnOpen() {
  if (!seriesAvailable || !uiCapabilities(actor()).canWrite) return;
  const viewer = actor();
  try {
    const { created, failed } = await generateSeriesWindow(port, viewer, today);
    if ((!created && !failed) || viewer.userId !== actor().userId) return;
    if (created && ["workbench", "today"].includes(currentView)) render();
    const li = document.createElement("li");
    li.textContent = `${fmtClock(Date.now())} 重复系列已生成 ${created} 个安排${failed ? "，部分安排请刷新补齐" : ""}`;
    $("#log").prepend(li);
  } catch {
    if (viewer.userId === actor().userId) logReceipt("重复系列", { status: "rejected", reason: "read_failed" });
  }
}

// Runs one command with the fault checkboxes armed for it alone: whatever the
// outcome (even a rejection before storage), the faults are cleared afterwards
// so they never leak into a later, unrelated save. exec() must reuse its key.
async function runCommand(label, exec, viewerId = actor().userId) {
  if (actor().readOnly) return { status: "rejected", reason: "forbidden" };
  if (viewerId !== actor().userId) return { status: "rejected", reason: "viewer_changed" };
  port.faults.loseNextResponse = $("#lose").checked;
  port.faults.failNextBeforeCommit = $("#failBefore").checked;
  $("#lose").checked = $("#failBefore").checked = false;
  let r;
  try { r = await exec(); }
  catch { r = { status: "rejected", reason: "save_failed" }; }
  finally { port.faults.loseNextResponse = port.faults.failNextBeforeCommit = false; }
  if (viewerId !== actor().userId) return r;
  logReceipt(label, r, () => runCommand(label, exec, viewerId));
  render();
  return r;
}

async function runSchedule(goal, range, operationKey, source) {
  pendingDrops.set(operationKey, { goalId: goal.id, ...range, title: goal.title });
  render();
  return runCommand(`${source === "workbench_drag" ? "拖入" : "表单安排"}「${goal.title}」${fmtTime(range.startMs)}`, async () => {
    let r;
    try {
      r = await scheduleGoal(port, { ...actor(), source }, { goalId: goal.id, ...range, operationKey, timezone: TZ });
      return r;
    } finally {
      if (r?.status !== "unknown") pendingDrops.delete(operationKey);
    }
  });
}

// Quick-add: the goal is owned by the current viewer. Hidden for read-only viewers.
function setupNewGoal() {
  const f = $("#newGoal");
  for (const b of BUCKETS) f.bucket.append(new Option(BUCKET_LABELS[b], b));
  f.bucket.value = "today";
  f.addEventListener("submit", async (e) => {
    e.preventDefault();
    const title = f.title.value.trim();
    if (!title) return;
    const operationKey = newKey("goal");
    const input = { title, bucket: f.bucket.value, operationKey };
    $("#newGoalSubmit").disabled = true;
    try {
      const r = await runCommand(`新建目标「${title}」`, () => createGoal(port, actor(), input));
      if (r.status === "committed" || r.status === "duplicate") f.title.value = "";
    } finally { $("#newGoalSubmit").disabled = false; }
  });
}

// Narrow widths only (the toggle is hidden by CSS otherwise): fold the goals
// panel so the calendar gets the full height. Dragging a goal needs it open.
function setGoalsCollapsed(collapsed) {
  const btn = $("#goalsToggle");
  $(".layout").classList.toggle("goalsCollapsed", collapsed);
  $("#goalBody").hidden = collapsed;
  btn.setAttribute("aria-expanded", String(!collapsed));
  btn.textContent = collapsed ? "展开目标" : "收起目标";
}
function setupGoalsToggle() {
  $("#goalsToggle").onclick = () => setGoalsCollapsed(!$("#goalBody").hidden);
}

function saveGoalPriority(goal, values, viewerId) {
  const input = { ...values, goalId: goal.id, expectedRevision: goal.revision, operationKey: newKey("priority") };
  return runCardAction(`调整优先级「${goal.title}」`, updateGoalPriority, input, viewerId);
}

function appendHint(parent, message) {
  if (!message) return;
  const hint = document.createElement("p");
  hint.className = "viewHint";
  hint.textContent = message;
  parent.append(hint);
}

async function goalAction(goal, action, viewerId, fromBlock = false) {
  const label = { complete: "完成目标", reopen: "重开目标", today: "移到今日" }[action];
  const save = (planned) => runCardAction(`${label}「${goal.title}」`, changeGoal, {
    action, expected: goal, planned, operationKey: newKey(action), now: Date.now(),
  }, viewerId);
  if (viewerId !== actor().userId || !goalUpdatesAvailable) return;
  if (action !== "complete") return save();
  let planned;
  try { planned = fromBlock ? [] : await completionPreview(port, actor(), goal.id); }
  catch {
    if (viewerId === actor().userId) logReceipt(label, { status: "rejected", reason: "read_failed" });
    return;
  }
  if (viewerId !== actor().userId || $("#goalDialog").open) return;
  if (!planned) return logReceipt(label, { status: "rejected", reason: "linked_forbidden" });
  confirmGoal(document, $("#goalDialog"), goal, planned.length, fromBlock, () => save(planned));
}

function renderGoals(goals, projects) {
  const viewer = actor();
  const { visible, hiddenCount } = visibleGoals(viewer, goals, projects);
  const list = $("#goalList");
  list.replaceChildren();
  appendHint(list, accessHint(viewer, goalView));
  appendHint(list, hiddenGoalsHint(hiddenCount));
  if (!visible.length && !hiddenCount) appendHint(list, "还没有目标");
  const card = (g) => {
    const el = document.createElement("div");
    el.className = "goal";
    el.dataset.goalId = g.id;
    el.append(createGoalDetails(document, g));
    const actions = () => appendGoalActions(document, el, g, (action) => goalAction(g, action, viewer.userId));
    if (goalUpdatesAvailable && g.canReopen) {
      actions();
      return el;
    }
    if (!g.schedulable) {
      markGoalReadOnly(document, el, viewer);
      return el;
    }
    el.draggable = true;
    const btn = document.createElement("button");
    btn.textContent = "安排…";
    btn.onclick = () => openForm(g);
    el.append(btn);
    if (goalUpdatesAvailable) actions();
    if (goalView === "priority" && goalUpdatesAvailable) {
      appendPriorityControl(document, el, g, (values) => saveGoalPriority(g, values, viewer.userId));
    }
    el.addEventListener("dragstart", (e) => {
      e.dataTransfer.setData(GOAL_MIME, g.id);
      e.dataTransfer.setData("text/plain", g.title);
      e.dataTransfer.effectAllowed = "copy";
    });
    return el;
  };
  $("#newGoal").hidden = !uiCapabilities(viewer).canCreateGoal;
  const hasAction = visible.some((g) => g.schedulable);
  $("#scheduleHint").hidden = !hasAction;
  if (goalView === "priority") {
    if (visible.length && visible.every((g) => g.done || g.status === "done")) appendHint(list, "没有未完成的目标");
    if (!goalUpdatesAvailable && hasAction) appendHint(list, "请先升级数据表，再调整优先级。");
    list.append(createQuadrantMatrix(document, visible, { renderCard: card }));
    return;
  }
  const scored = visible.map((g) => ({ ...g, ...scoreGoal(g) }));
  for (const b of [...BUCKETS, "done"]) {
    const items = scored.filter((g) => (g.status === "done" ? "done" : g.bucket || "inbox") === b).sort(compareGoals);
    if (!items.length) continue;
    const sec = createBucketSection(document, b);
    items.forEach((g) => sec.append(card(g)));
    list.append(sec);
  }
}

function renderCalendar(blocks) {
  const days = weekDays(viewMonday);
  const compact = window.innerWidth < 480 && !showTimeGrid;
  $("#range").textContent = `${days[0].slice(5)} – ${days[6].slice(5)}`;
  const grid = $("#grid");
  grid.classList.toggle("agenda", compact);
  grid.replaceChildren();
  const wd = ["一", "二", "三", "四", "五", "六", "日"];
  const dayLabel = (date, i) => `周${wd[i]} ${date.slice(5)}`;
  const n = slotsPerDay();
  if (!compact) {
    grid.append(Object.assign(document.createElement("div"), { className: "dayHead" }));
    days.forEach((d, i) => grid.append(Object.assign(document.createElement("div"), {
      className: `dayHead${d === today ? " today" : ""}`, textContent: dayLabel(d, i),
    })));
    const hours = document.createElement("div");
    hours.className = "hours";
    for (let h = GRID.startHour; h <= GRID.endHour; h++) {
      const label = document.createElement("div");
      label.className = "hourLabel";
      label.style.top = `${(h - GRID.startHour) / (GRID.endHour - GRID.startHour) * 100}%`;
      label.textContent = `${h}:00`;
      hours.append(label);
    }
    grid.append(hours);
  }
  const me = actor();
  const allowDrops = uiCapabilities(me).canWrite;
  // Use the same displayed revision for a drag as for the move form.
  const movable = new Map();
  days.forEach((date, index) => {
    const col = document.createElement("div");
    col.className = "day";
    col.dataset.date = date;
    if (compact) {
      const heading = document.createElement("h3");
      heading.textContent = dayLabel(date, index);
      heading.className = "agendaDay";
      col.append(heading);
    }
    for (let i = 0; !compact && i < n; i++) {
      const slot = document.createElement("div");
      slot.className = "slot";
      slot.dataset.date = date;
      slot.dataset.slot = String(i);
      if (allowDrops) {
        slot.addEventListener("dragover", (e) => {
          const t = e.dataTransfer.types;
          if (t.includes(GOAL_MIME) || t.includes(BLOCK_MIME)) { e.preventDefault(); slot.classList.add("over"); }
        });
        slot.addEventListener("dragleave", () => slot.classList.remove("over"));
        slot.addEventListener("drop", (e) => onDrop(e, date, i, movable));
      }
      col.append(slot);
    }
    grid.append(col);
  });
  const cols = grid.querySelectorAll(".day");
  const all = [...blocks, ...[...pendingDrops.entries()].map(([k, p]) => ({ id: k, pending: true, ownerId: me.userId, state: "planned", ...p }))];
  const placed = all
    .map((raw) => raw.pending ? raw : redactBlockForViewer(me, raw))
    .filter((b) => b && !(b.occurrenceKey && b.state === "cancelled"))
    .map((b) => ({ b, p: blockPlacement(b, days, TZ, compact ? { startHour: 0, endHour: 24 } : GRID) }))
    .filter((x) => x.p)
    .sort((x, y) => x.b.startMs - y.b.startMs);
  const hint = $("#calendarHint");
  hint.textContent = [accessHint(me, "calendar"), !placed.length && (compact ? "本周没有定时安排" : "本周显示时段内没有安排")].filter(Boolean).join("。");
  hint.hidden = !hint.textContent;
  const lanesByDay = new Map(); // dayIndex -> array of lane end times
  for (const x of placed) {
    const lanes = lanesByDay.get(x.p.dayIndex) || [];
    let lane = lanes.findIndex((end) => end <= x.b.startMs);
    if (lane < 0) { lane = lanes.length; lanes.push(0); }
    lanes[lane] = x.b.endMs;
    lanesByDay.set(x.p.dayIndex, lanes);
    x.lane = lane;
  }
  for (const { b, p, lane } of placed) {
    const laneCount = lanesByDay.get(p.dayIndex).length;
    const { canMoveBlock } = uiCapabilities(me, { block: b, seriesAvailable });
    const el = document.createElement(canMoveBlock ? "button" : "div");
    el.className = `block${b.busy ? " busy" : ""}${b.pending ? " pending" : ""} ${b.state || ""}`;
    if (!compact) {
      el.style.top = `${p.top * 100}%`;
      el.style.height = `${Math.max(p.height * 100, 2)}%`;
      el.style.left = `calc(${(lane / laneCount) * 100}% + 2px)`;
      el.style.width = `calc(${100 / laneCount}% - 4px)`;
      el.style.right = "auto";
    }
    el.dataset.blockId = b.id;
    const title = document.createElement("span");
    title.textContent = b.busy ? "忙碌" : b.pending ? `保存中：${b.title}` : b.occurrenceKey ? `↻ ${b.title}` : b.title;
    const small = document.createElement("small");
    small.textContent = `${fmtTime(b.startMs)}–${fmtTime(b.endMs)}${p.crossesMidnight ? " (+1)" : ""}${b.state === "done" ? " · 已完成" : ""}`;
    el.append(title, small);
    if (canMoveBlock) {
      movable.set(b.id, b);
      el.type = "button";
      el.draggable = true;
      el.addEventListener("dragstart", (e) => { e.dataTransfer.setData(BLOCK_MIME, b.id); e.dataTransfer.effectAllowed = "move"; });
      el.addEventListener("click", (e) => openBlockMenu(e, b));
    }
    cols[p.dayIndex].append(el);
  }
}

async function onDrop(e, date, slotIndex, movable) {
  e.preventDefault();
  e.currentTarget.classList.remove("over");
  const goalId = e.dataTransfer.getData(GOAL_MIME);
  const blockId = e.dataTransfer.getData(BLOCK_MIME);
  const viewer = actor();
  const reject = (reason) => logReceipt(goalId ? "拖入" : "改时间", { status: "rejected", reason });
  try {
    if (goalId) {
      const goal = await port.getGoal(goalId);
      const project = goal?.projectId ? await port.getProject(goal.projectId) : null;
      if (viewer.userId !== actor().userId) return;
      if (!goal || goal.archived) return reject("goal_not_found");
      if (!uiCapabilities(viewer, { goal, project }).canScheduleGoal) return reject("forbidden");
      return runSchedule(goal, slotToRange(date, slotIndex, TZ), newKey("drag"), "workbench_drag");
    }
    if (blockId) {
      const block = movable.get(blockId);
      if (!uiCapabilities(viewer, { block, seriesAvailable }).canMoveBlock) return reject("forbidden");
      return moveBlock(block, moveRange(block, date, slotIndex, TZ), newKey("move"), viewer.userId);
    }
  } catch {
    if (viewer.userId === actor().userId) reject("read_failed");
  }
}

function moveBlock(block, range, operationKey, viewerId) {
  return runCardAction(`改时间「${block.title}」`, rescheduleBlock, {
    blockId: block.id, ...range, expectedRevision: block.revision, expected: block, operationKey,
  }, viewerId);
}

const blockVersion = (b) => `${b.revision}|${b.startMs}|${b.endMs}|${b.state}`;
// A menu opened on a block that has since moved, changed or disappeared is stale: close it.
function closeStaleMenu(blocks) {
  const pop = document.querySelector(".popover[data-block-id]");
  if (!pop) return;
  const b = blocks.find((x) => x.id === pop.dataset.blockId);
  if (!uiCapabilities(actor(), { block: b, seriesAvailable }).canMoveBlock || blockVersion(b) !== pop.dataset.version) pop.remove();
}

async function runBlockAction(block, command, viewerId) {
  const done = command === completeBlock;
  const execute = done && goalUpdatesAvailable ? completeBlockAndCheckGoal : command;
  const result = await runCardAction(`${done ? "完成" : "取消安排"}「${block.title}」`, execute, {
    blockId: block.id, expectedRevision: block.revision, expected: block, operationKey: newKey(done ? "done" : "cancel"), now: Date.now(),
  }, viewerId);
  if (result.offerGoal) await goalAction(result.offerGoal, "complete", viewerId, true);
  return result;
}

function openBlockMenu(e, b) {
  const access = uiCapabilities(actor(), { block: b, seriesAvailable });
  if (!access.canMoveBlock) return;
  document.querySelector(".popover")?.remove();
  const pop = document.createElement("div");
  pop.className = "popover";
  pop.dataset.blockId = b.id;
  pop.dataset.version = blockVersion(b);
  const button = (label, run) => {
    const btn = document.createElement("button");
    btn.textContent = label;
    btn.onclick = () => { pop.remove(); return run?.(); };
    pop.append(btn);
  };
  const viewerId = actor().userId;
  if (access.canEditSeries) {
    const heading = document.createElement("strong");
    heading.textContent = "重复系列";
    pop.append(heading);
    button("编辑系列…", () => openOccurrence(b, true));
    button("取消…", () => openOccurrence(b, false));
  }
  button("改时间…", () => openMoveForm(b));
  if (b.state !== "done") button("完成", () => runBlockAction(b, completeBlock, viewerId));
  if (!access.canEditSeries) button("取消安排", () => runBlockAction(b, cancelBlock, viewerId));
  const trigger = e.currentTarget;
  button("关闭", () => trigger?.focus());
  pop.onkeydown = (event) => {
    if (event.key === "Escape") { pop.remove(); trigger?.focus(); }
  };
  document.body.append(pop);
  pop.style.left = `${Math.max(8, Math.min(e.clientX, window.innerWidth - pop.offsetWidth - 8))}px`;
  pop.style.top = `${Math.max(8, Math.min(e.clientY, window.innerHeight - pop.offsetHeight - 8))}px`;
  pop.querySelector("button").focus();
}

function occurrenceChanges(block) {
  const changes = {};
  const title = $("#occurrenceTitle").value.trim();
  const startTime = $("#occurrenceStart").value;
  const durationMinutes = $("#occurrenceDuration").valueAsNumber;
  if (title !== block.title) changes.title = title;
  if (startTime !== fmtTime(block.startMs, block.timezone)) changes.startTime = startTime;
  if (durationMinutes !== (block.endMs - block.startMs) / 60_000) changes.durationMinutes = durationMinutes;
  return changes;
}

function openOccurrence(block, editing) {
  const label = editing ? "修改重复安排" : "取消重复安排";
  const submit = $("#occurrenceSubmit");
  const viewerId = actor().userId;
  const operationKey = newKey(editing ? "edit" : "cancel");
  $("#occurrenceHeading").textContent = `${label}「${block.title}」`;
  $("#occurrenceScope").value = "this";
  $("#originalDate").textContent = `“此次及之后”按原定日期 ${block.occurrenceKey.slice(-10)} 起算。`;
  $("#occurrenceFields").hidden = !editing;
  $("#occurrenceTitle").value = block.title;
  $("#occurrenceStart").value = fmtTime(block.startMs, block.timezone);
  $("#occurrenceDuration").value = String((block.endMs - block.startMs) / 60_000);
  for (const id of ["#occurrenceTitle", "#occurrenceStart", "#occurrenceDuration"]) $(id).disabled = !editing;
  $("#occurrenceError").textContent = "";
  submit.textContent = editing ? "保存" : "确认取消";
  $("#occurrenceForm").onsubmit = async (event) => {
    if (submit.disabled) { event.preventDefault(); return; }
    if (event.submitter?.value !== "ok") return;
    event.preventDefault();
    submit.disabled = true;
    try {
      const input = {
        blockId: block.id, expectedRevision: block.revision, expected: block,
        operationKey, today, scope: $("#occurrenceScope").value,
      };
      if (editing) {
        input.changes = occurrenceChanges(block);
        if (!Object.keys(input.changes).length) {
          $("#occurrenceError").textContent = "请先修改时间、时长或标题。";
          return;
        }
      }
      $("#occurrenceError").textContent = "";
      submit.textContent = "正在保存…";
      const r = await runCardAction(`${label}「${block.title}」`, editing ? editOccurrence : cancelOccurrence, input, viewerId);
      if (r.status === "rejected" || r.status === "conflict") {
        $("#occurrenceError").textContent = receiptReason(r);
      } else $("#occurrenceDialog").close();
    } finally {
      submit.disabled = false;
      submit.textContent = editing ? "保存" : "确认取消";
    }
  };
  $("#occurrenceDialog").showModal();
}

function updateRepeatFields() {
  const repeating = Boolean($("#repeatFrequency").value);
  const dated = repeating && $("#endMode").value === "date";
  $("#repeatEnd").hidden = !repeating;
  $("#untilLabel").hidden = !dated;
  $("#until").disabled = !dated;
  $("#until").required = dated;
  $("#until").min = $("#scheduleForm").date.value;
}
$("#repeatFrequency").onchange = $("#endMode").onchange = updateRepeatFields;

let formState = null;
function openMoveForm(block) {
  openForm(null, { block });
}

// Keep the end on the same relative day when moving an overnight block.
function syncMoveDate() {
  const date = $("#scheduleForm").date.value;
  if (!formState?.block || !date || date === formState.date) return;
  const end = $("#moveEndDate");
  if (end.value) end.value = addDays(date, diffDays(formState.date, end.value));
  formState.date = date;
}
$("#scheduleForm").date.onchange = () => { syncMoveDate(); updateRepeatFields(); };

async function chooseSlot(minutes) {
  const state = formState;
  const f = $("#scheduleForm");
  const hint = $("#slotHint");
  if (!state?.findSlot || state.saving) return;
  const request = state.lookup = Symbol();
  for (const n of [30, 60]) $("#slot" + n).setAttribute("aria-pressed", String(n === minutes));
  $("#formError").textContent = "";
  f.start.value = f.end.value = "";
  f.start.disabled = f.end.disabled = $("#formSubmit").disabled = true;
  hint.textContent = "正在读取本人安排…";
  let slot;
  try {
    const rows = await port.listTimeBlocks({ allStored: true });
    slot = suggestSlot(rows, actor(), { date: state.date, tz: TZ, now: Date.now(), minutes });
  } catch (error) { slot = { reason: slotReadError(error) }; }
  if (state !== formState || state.lookup !== request || !$("#form").open) return;
  const ranges = slot.skipped?.slice(0, 3).map((b) => {
    if (b.allDay) return "全天";
    const overnight = [b.startMs, b.endMs].some((ms) => wallParts(ms, TZ).date !== state.date);
    return `${overnight ? "跨日 " : ""}${fmtTime(b.startMs)}–${fmtTime(b.endMs)}`;
  });
  const avoided = ranges?.length ? `已避开 ${ranges.join("、")}${slot.skipped.length > 3 ? " 等安排" : ""}。` : "";
  if (slot.reason) {
    hint.textContent = slot.reason === "slot_full"
      ? `${avoided}今天没有连续 ${minutes} 分钟的空档，可用「安排…」改期。` : reasonMessage(slot.reason);
    return;
  }
  f.start.value = fmtTime(slot.startMs);
  f.end.value = fmtTime(slot.endMs);
  hint.textContent = `${avoided}建议 ${f.start.value}–${f.end.value}。可修改时间，保存时会再次检查。`;
  f.start.disabled = f.end.disabled = $("#formSubmit").disabled = false;
}
$("#slot30").onclick = () => chooseSlot(30);
$("#slot60").onclick = () => chooseSlot(60);

function openForm(goal, { block = null, findSlot = false } = {}) {
  // The operation key is minted when the form opens, so a double submit reuses it.
  const date = block ? wallParts(block.startMs, TZ).date : today;
  formState = { goal, block, date, findSlot, operationKey: newKey(block ? "move" : "form"), viewerId: actor().userId };
  const f = $("#scheduleForm");
  $("#slotPicker").hidden = !findSlot;
  f.date.readOnly = findSlot;
  f.start.disabled = f.end.disabled = $("#formSubmit").disabled = false;
  $("#formTitle").textContent = block ? `改时间${block.occurrenceKey ? "（仅此一次）" : ""}：${block.title}` : `安排：${goal.title}`;
  f.date.value = date;
  f.start.value = block ? fmtTime(block.startMs) : "09:00";
  f.end.value = block ? fmtTime(block.endMs) : "10:00";
  $("#moveEndLabel").hidden = $("#moveEndDate").disabled = !block;
  $("#moveEndDate").value = block ? wallParts(block.endMs, TZ).date : "";
  $("#repeatLabel").hidden = Boolean(block) || findSlot;
  $("#repeatFrequency").value = "";
  $("#repeatFrequency").disabled = Boolean(block) || findSlot || !seriesAvailable;
  $("#repeatUpgrade").hidden = Boolean(block) || findSlot || seriesAvailable;
  $("#endMode").value = "rolling";
  $("#until").value = "";
  updateRepeatFields();
  $("#formError").textContent = "";
  $("#form").showModal();
  if (findSlot) return chooseSlot(30);
}
$("#scheduleForm").addEventListener("submit", async (e) => {
  const submit = $("#formSubmit");
  if (formState?.findSlot && !formState.saving && e.submitter?.value === "cancel") return;
  if (submit.disabled) { e.preventDefault(); return; }
  if (e.submitter?.value !== "ok" || !formState) return;
  e.preventDefault();
  const f = e.target;
  const state = formState;
  const { goal, block, operationKey, viewerId, findSlot } = state;
  if (viewerId !== actor().userId) return;
  syncMoveDate();
  const date = f.date.value;
  const startLocal = `${date}T${f.start.value}`;
  const endDate = block ? $("#moveEndDate").value : date;
  const range = { startMs: wallToInstant(startLocal, TZ), endMs: wallToInstant(`${endDate}T${f.end.value}`, TZ) };
  const frequency = !block && $("#repeatFrequency").value;
  submit.disabled = true;
  state.saving = true;
  if (findSlot) $("#slot30").disabled = $("#slot60").disabled = f.start.disabled = f.end.disabled = true;
  try {
    if (frequency && !seriesAvailable) {
      $("#formError").textContent = "请先升级数据表。";
      return;
    }
    $("#formError").textContent = "";
    submit.textContent = "正在保存…";
    let r;
    if (findSlot) {
      const input = { ...range, date: state.date, expected: goal, goalId: goal.id, operationKey, timezone: TZ };
      r = await runCommand(`焦点安排「${goal.title}」${fmtTime(range.startMs)}`,
        () => scheduleFocus(port, { ...actor(), source: "workbench_form" }, input), viewerId);
    } else if (block) {
      r = await moveBlock(block, range, operationKey, viewerId);
    } else if (frequency) {
      r = await runCardAction(`重复安排「${goal.title}」`, createSeries, {
        goalId: goal.id, startLocal, durationMinutes: (range.endMs - range.startMs) / 60_000,
        frequency, endMode: $("#endMode").value, until: $("#until").value, timezone: TZ, today, operationKey,
      }, viewerId);
    } else {
      r = await runSchedule(goal, range, operationKey, "workbench_form");
    }
    if (r.status === "rejected") { $("#formError").textContent = receiptReason(r); return; }
    $("#form").close();
    formState = null;
    if (r.status === "conflict") return; // Reopen on the refreshed revision.
    viewMonday = weekDays(date)[0];
    render();
  } finally {
    state.saving = false;
    if (findSlot) $("#slot30").disabled = $("#slot60").disabled = f.start.disabled = f.end.disabled = false;
    submit.disabled = false;
    submit.textContent = "保存";
  }
});
for (const [dialog, submit] of [["#form", "#formSubmit"], ["#occurrenceDialog", "#occurrenceSubmit"]]) {
  $(dialog).addEventListener("cancel", (e) => {
    if (dialog === "#form" ? formState?.saving : $(submit).disabled) e.preventDefault();
  });
}

async function renderWorkbench(version) {
  if (!$("#goalList").childElementCount) $("#goalList").textContent = "正在读取目标…";
  const [goals, blocks, projects] = await Promise.all([
    port.listGoals(), port.listTimeBlocks(), port.listProjects(),
  ]);
  if (version !== renderVersion) return;
  checkBlockReceipts(blocks);
  renderGoals(goals, projects);
  renderCalendar(blocks);
  closeStaleMenu(blocks);
}

const projectActions = {
  createProject: ["新建项目", createProject],
  updateProjectInputs: ["调整项目", updateProjectInputs],
  pinProject: ["置顶", pinProject],
  unpinProject: ["取消置顶", unpinProject],
  addStakeholder: ["添加相关人", addStakeholder],
};

function runProjectAction(action, values, project) {
  const [label, command] = projectActions[action];
  const operationKey = newKey(action);
  const input = { ...values, operationKey, projectId: project?.id, expectedRevision: project?.revision };
  return runCardAction(`${label}「${project?.title || values.title}」`, command, input, actor().userId);
}

function runCardAction(label, command, input, viewerId) {
  return runCommand(label, () => command(port, actor(), input), viewerId);
}

function setupNewProject() {
  const form = $("#newProject");
  const button = form.querySelector("button");
  form.onsubmit = async (event) => {
    event.preventDefault();
    const title = form.elements.title.value.trim();
    if (!title || button.disabled) return;
    button.disabled = true;
    try {
      const r = await runProjectAction("createProject", { title, dueDate: form.elements.dueDate.value || null });
      if (r.status === "committed" || r.status === "duplicate") form.reset();
    } finally { button.disabled = false; }
  };
}

async function renderProjects(version) {
  const list = $("#projectList");
  const viewer = actor();
  if (!list.childElementCount) list.textContent = "正在读取项目…";
  const [projects, people, reviews] = await Promise.all([
    port.listProjects(), projectFeatures.stakeholdersAvailable ? port.listStakeholders() : [],
    projectFeatures.reviewsAvailable ? port.listReviews() : [],
  ]);
  if (version !== renderVersion) return;
  const { canCreateProject } = uiCapabilities(viewer);
  $("#newProject").hidden = !canCreateProject;
  const hint = $("#projectHint");
  hint.hidden = projectFeatures.stakeholdersAvailable || !canCreateProject;
  hint.textContent = "本次评分未计入相关人热度。请在上方升级数据表。";
  const ranked = rankProjects(projects, people, viewer, Date.now(), TZ, reviews);
  const expanded = new Set([...list.querySelectorAll(".projectDetails[open]")].map((el) => el.parentElement.dataset.projectId));
  const cards = ranked.map((p) => {
    const card = createProjectCard(document, p, {
      ...projectFeatures, tz: TZ, onRecord: openReview, onAction: (action, values) => runProjectAction(action, values, p),
    });
    if (expanded.has(p.id)) card.querySelector(".projectDetails").open = true;
    return card;
  });
  list.replaceChildren();
  appendHint(list, accessHint(viewer, "projects"));
  if (!ranked.length) appendHint(list, projects.length ? "工作台未向你展示这些项目" : "还没有项目");
  list.append(...cards);
}

function openReview(project) {
  const dialog = $("#reviewDialog");
  const operationKey = newKey("review");
  const viewerId = actor().userId;
  const form = createReviewForm(document, project, {
    today: wallParts(Date.now(), TZ).date,
    onClose: () => dialog.close(),
    onSave: (values) => runCardAction(`记录复盘「${project.title}」`, recordReview, {
      ...values, operationKey, projectId: project.id, expectedRevision: project.revision, now: Date.now(),
    }, viewerId),
  });
  dialog.replaceChildren(form);
  dialog.oncancel = (event) => { if (form.querySelector("button").disabled) event.preventDefault(); };
  dialog.showModal();
  form.querySelector("textarea").focus();
}

async function renderReviews(version) {
  const list = $("#reviewList");
  const viewer = actor();
  if (!list.childElementCount) list.textContent = "正在读取复盘…";
  const [projects, reviews] = projectFeatures.reviewsAvailable
    ? await Promise.all([port.listProjects(), port.listReviews()]) : [[], []];
  if (version !== renderVersion) return;
  list.replaceChildren(createReviewView(document, {
    ...projectFeatures, projects, reviews, viewer, tz: TZ, today: wallParts(Date.now(), TZ).date,
    reviewerLabel: (id) => port.reviewerLabel(id) || (id === viewer.userId ? viewer.label : undefined),
    onRecord: openReview, onProjects: () => switchView("projects"),
  }));
}

const focusKey = (userId, date) => `focus:${userId}:${date}`;
const temporaryPins = new Map();
let closing = null;

async function renderToday(version) {
  const list = $("#today");
  const viewer = actor();
  if (!list.childElementCount) list.textContent = "正在读取今日安排…";
  const [goals, blocks, projects, reviews] = await Promise.all([
    port.listGoals(), port.listTimeBlocks(), port.listProjects(), projectFeatures.reviewsAvailable ? port.listReviews() : [],
  ]);
  if (version !== renderVersion) return;
  checkBlockReceipts(blocks);
  const key = focusKey(viewer.userId, today);
  if (closing && closing.today === today && closing.viewerId === viewer.userId && uiCapabilities(viewer).canWrite) {
    list.replaceChildren(createDayCloseView(document, {
      goals, blocks, projects, viewer, today, tz: TZ, seriesAvailable, goalUpdatesAvailable, port,
      state: closing, refresh: render, active: () => version === renderVersion,
      back: () => { closing = null; return render(); },
    }));
    return;
  }
  closing = null;
  let pinnedId = temporaryPins.get(key);
  if (!temporaryPins.has(key)) {
    try { pinnedId = localStorage.getItem(key); } catch { /* Storage may be disabled in the host. */ }
  }
  const show = () => list.replaceChildren(createTodayView(document, {
    ...projectFeatures, goals, blocks, projects, reviews, viewer, today, tz: TZ, pinnedId, seriesAvailable,
    temporaryPin: temporaryPins.has(key),
    onDayClose: async () => {
      const instance = MODE === "base" ? (await port.loadSchema()).goals.id : "preview";
      if (version !== renderVersion) return;
      closing = openDayClose(instance, viewer.userId, today);
      return render();
    },
    onSchedule: openForm, onMove: openMoveForm, onRecord: openReview, onWorkbench: () => switchView("workbench"),
    onCompleteGoal: goalUpdatesAvailable ? (g) => goalAction(g, "complete", viewer.userId) : null,
    onComplete: (block) => runBlockAction(block, completeBlock, viewer.userId),
    onCancel: (block) => runBlockAction(block, cancelBlock, viewer.userId),
    onPin(id) {
      if (key !== focusKey(actor().userId, wallParts(Date.now(), TZ).date)) return render();
      try {
        if (id) localStorage.setItem(key, id);
        else localStorage.removeItem(key);
        temporaryPins.delete(key);
      } catch { temporaryPins.set(key, id); }
      pinnedId = id;
      show();
      list.querySelector(".focusGoal")?.querySelector("button")?.focus();
    },
  }));
  show();
}

function showReadFailure(list, retryAction = render, reason = "read_failed") {
  list.textContent = reasonMessage(reason);
  const retry = document.createElement("button");
  retry.textContent = "重试";
  retry.onclick = retryAction;
  list.hidden = false;
  list.append(retry);
}

function clearWorkbench() {
  $("#grid").replaceChildren();
  $("#goalList").replaceChildren();
  $("#calendarHint").hidden = $("#scheduleHint").hidden = $("#newGoal").hidden = true;
  document.querySelector(".popover")?.remove();
}

async function render() {
  if (!port) return;
  today = wallParts(Date.now(), TZ).date;
  const version = ++renderVersion;
  try {
    await views[currentView](version);
  } catch (error) {
    if (version !== renderVersion) return;
    if (currentView === "workbench") {
      clearWorkbench();
      showReadFailure($("#calendarHint"));
    }
    if (currentView === "projects") $("#newProject").hidden = $("#projectHint").hidden = true;
    const list = $({ today: "#today", workbench: "#goalList", projects: "#projectList", reviews: "#reviewList" }[currentView]);
    showReadFailure(list, render, currentView === "today" ? slotReadError(error) : "read_failed");
  }
}

function switchView(next) {
  if (next === currentView) return;
  document.querySelector(".popover")?.remove();
  $(`#${currentView}`).hidden = true;
  currentView = next;
  $(`#${currentView}`).hidden = false;
  $(".weekControls").hidden = currentView !== "workbench";
  for (const b of document.querySelectorAll(".views button")) {
    b.setAttribute("aria-pressed", String(b.getAttribute("aria-controls") === next));
  }
  return render();
}

function setupViews() {
  for (const button of document.querySelectorAll(".views button")) {
    button.disabled = false;
    button.onclick = () => switchView(button.getAttribute("aria-controls"));
  }
  window.matchMedia?.("(max-width: 479px)").addEventListener("change", () => {
    if (currentView === "workbench") render();
  });
  return window.innerWidth < 768 ? switchView("today") : render();
}

// A sidebar can stay open overnight. Expire the pin at instance midnight.
function watchMidnight() {
  const midnight = wallToInstant(`${addDays(today, 1)}T00:00`, TZ);
  window.setTimeout(() => {
    today = wallParts(Date.now(), TZ).date;
    if (currentView === "today") render();
    watchMidnight();
  }, Math.max(1000, midnight - Date.now()));
}

async function connectBase() {
  $("#dataTag").textContent = "连接当前多维表格…";
  const bitable = await loadBitable();
  const { base } = bitable;
  const current = await withTimeout(readInstallSnapshot(base, MANIFEST), 30000, "检查数据表结构");
  const decision = classifyInstall(MANIFEST, PROFILE, current);
  const blocked = decision.state === "blocked_upgrade";
  // Do not resolve privileges from broken membership fields.
  if (decision.state === "new" || decision.state === "schema_partial" ||
      (blocked && [...decision.core, ...decision.conflicts].some((c) => c.table === "成员"))) {
    showSetup(base, decision);
    return false;
  }
  const p = createBaseSdkPort(base, { callTimeoutMs: 8000, onStep: ({ what, ok }) => { if (ok) $("#dataTag").textContent = `连接中：${what} ✓`; } });
  let s;
  try {
    s = await p.loadSchema();
    const userId = await withTimeout(bitable.bridge.getUserId(), 8000, "读取当前用户 getUserId");
    if (!userId) throw new Error(reasonMessage("no_user"));
    baseActor = await p.resolveActor(userId);
  } catch (error) {
    if (!blocked) throw error;
    showSetup(base, decision);
    return false;
  }
  if (blocked) {
    await persistBlockedUpgrade(base, MANIFEST, current, baseActor);
    if (decision.core.length || decision.conflicts.some((c) => isCoreField(MANIFEST, c.table, c.field))) {
      showSetup(base, decision);
      return false;
    }
    baseActor.readOnly = true;
  }
  projectFeatures = projectFeaturesForPlan(decision.extra, decision.conflicts);
  seriesAvailable = !decision.extra.some((s) => s.table === "重复系列" ||
    (s.table === "时间安排" && ["series", "occurrence_key", "recurrence_exception"].includes(s.field?.name)));
  goalUpdatesAvailable = s.goals.fields.has("last_operation_key");
  TZ = p.timezone;
  today = wallParts(Date.now(), TZ).date;
  viewMonday = weekDays(today)[0];
  // The permission check must not hold up the workbench.
  if (blocked || decision.state === "upgrade_available") void showUpgrade(base, decision, current);
  port = p;
  let timer = null;
  for (const [table, ...affected] of [
    [s.timeBlocks, "workbench", "today"], [s.goals, "workbench", "today"], [s.stakeholders, "projects"],
    [s.projects, "projects", "reviews", "today", "workbench"], [s.reviews, "projects", "reviews", "today"],
  ]) {
    if (!table) continue;
    const t = table.table;
    const refresh = () => {
      if (!affected.includes(currentView)) return;
      clearTimeout(timer);
      timer = setTimeout(() => { if (affected.includes(currentView)) render(); }, 300);
    };
    try { t.onRecordAdd(refresh); t.onRecordModify(refresh); t.onRecordDelete?.(refresh); } catch { /* events optional */ }
  }
  $("#dataTag").textContent = `当前多维表格 · ${baseActor.label}`;
  // Technical note for admins/debugging only, not shown to everyday users.
  $("#dataTag").title = "飞书无原子创建或条件更新。多人改期依赖各端读取到最新数据。";
  if (!blocked && uiCapabilities(baseActor).notJoined) await showJoin(p);
  return true;
}

function offerRecheck(button) {
  $("#setupRun").disabled = $("#upgradeRun").disabled = true;
  button.hidden = false;
  button.onclick = () => location.reload();
}

function showSetup(base, { state, core, extra, reasons }) {
  const blocked = state === "blocked_upgrade";
  $("#dataTag").textContent = blocked ? "当前多维表格 · 升级暂停" : "当前多维表格 · 需要初始化";
  $(".layout").hidden = true;
  $(".weekControls").hidden = true;
  $(".log").hidden = true;
  $("#setup").hidden = false;
  if (blocked) {
    $("#setupTitle").textContent = "请先修复数据表";
    $("#setupHelp").textContent = "升级已暂停。请管理员核对以下字段，保留原有数据。";
    $("#setupDetail").textContent = reasons.join("\n");
    $("#setupRun").textContent = "升级已暂停";
    offerRecheck($("#setupRefresh"));
    return;
  }
  const steps = [...core, ...extra];
  const tables = steps.filter((x) => x.op === "create_table").map((x) => x.table);
  const fields = steps.filter((x) => x.op === "create_field").length;
  if (state === "schema_partial") {
    $("#setupTitle").textContent = "继续初始化工作台";
    $("#setupRun").textContent = "继续初始化";
  }
  $("#setupDetail").textContent = `将新建 ${tables.length} 张表${tables.length ? `（${tables.join("、")}）` : ""}，补 ${fields} 个字段。`;
  bindSetup(base, $("#setupRun"), $("#setupStatus"));
}

async function showUpgrade(base, { state, extra, reasons }, current) {
  $("#upgrade").hidden = false;
  if (state === "blocked_upgrade") {
    $("#upgradeDetail").textContent = ["升级已暂停，工作台只读。请管理员核对以下字段。", ...reasons].join("\n");
    offerRecheck($("#upgradeRefresh"));
    return;
  }
  const button = $("#upgradeRun");
  const detail = $("#upgradeDetail");
  const warning = extra.some((s) => s.table === "时间安排" && ["edit_intent", "edit_lease"].includes(s.field?.name))
    ? "升级前请勿在多台设备上同时修改同一安排。" : "";
  button.textContent = extra.length ? "升级数据表" : "继续初始化";
  button.disabled = true;
  detail.textContent = "正在检查实例设置权限…";
  const { guest, inactive } = uiCapabilities(baseActor);
  const allowed = !guest && !inactive &&
    await withTimeout(canResumeSetup(base, MANIFEST, current), 8000, "检查实例设置权限").catch(() => false);
  if (!allowed) {
    detail.textContent = "原有功能可以继续使用。请管理员打开工作台完成初始化。" + warning;
    return;
  }
  const tables = extra.filter((s) => s.op === "create_table").map((s) => s.table);
  const changes = tables.length ? `新增${tables.join("、")}等表并补齐字段` : extra.length ? "补齐缺少的字段" : "更新实例设置";
  detail.textContent = `将${changes}。已有业务数据会保留。${warning}`;
  bindSetup(base, button, $("#upgradeStatus"));
  button.disabled = false;
}

function bindSetup(base, button, status) {
  button.onclick = async () => {
    if (button.disabled) return;
    button.disabled = true;
    status.textContent = "正在检查数据表…";
    try {
      const after = await applyBaseSetup(base, MANIFEST, { profile: PROFILE, onStep: ({ done, total, label }) => { status.textContent = `${done}/${total} ${label}`; } });
      if (after.steps.length) throw new Error(`还有 ${after.steps.length} 步未完成`);
      status.textContent = "已完成，正在打开工作台…";
      location.reload();
    } catch (error) {
      // Another editor may have changed the schema since this page opened.
      if (Array.isArray(error?.conflicts) && error.conflicts.length) {
        status.textContent = error.conflicts.map(conflictReason).join("\n");
        location.reload();
        return;
      }
      status.textContent = "创建失败，请检查数据表和管理权限。已创建的部分会保留，再点一次会接着创建。";
      button.disabled = false;
    }
  };
}

async function showJoin(p) {
  const bar = $("#join");
  if (uiCapabilities(baseActor).inactive) {
    $("#joinText").textContent = "你在成员表里的账号已停用，目前只能查看。需要使用请联系管理员。";
    $("#joinRun").hidden = true;
    bar.hidden = false;
    return;
  }
  const first = (await p.countActiveAdmins()) === 0;
  $("#joinText").textContent = first
    ? "这个工作台还没有管理员。你是第一个使用的人，加入后将成为管理员。"
    : "你还没加入这个工作台，目前只能查看。加入后可以新建目标、排时间。";
  $("#joinRun").textContent = first ? "加入并成为管理员" : "加入";
  $("#joinRun").onclick = async () => {
    $("#joinRun").disabled = true;
    $("#joinStatus").textContent = "正在加入…";
    const r = await joinWorkspace(p, baseActor).catch(() => ({ status: "rejected", reason: "save_failed" }));
    if (r.status === "committed" || r.status === "duplicate") { $("#joinStatus").textContent = "已加入，正在刷新…"; location.reload(); return; }
    $("#joinStatus").textContent = r.status === "unknown" ? "加入结果未确认，请刷新查看" : `加入失败，${receiptReason(r)}`;
    $("#joinRun").disabled = false;
  };
  bar.hidden = false;
}

async function init() {
  const sel = $("#actor");
  if (MODE === "base") {
    document.body.classList.add("mode-base");
    for (const id of ["#otherTab", "#reset"]) $(id).hidden = true;
    $(".faults").hidden = true; // shown again below for Base admins only
    // Table-view host only: the self-test ships in the same package (selftest.html).
    if (embeddedBitable()) {
      // Two clicks instead of confirm(): modal dialogs may be blocked in the host iframe.
      let armed = false;
      $("#selftest").onclick = () => {
        if (!uiCapabilities(baseActor).canUseDiagnostics) return;
        if (armed) { location.href = "./selftest.html"; return; }
        armed = true;
        $("#selftest").textContent = "会新建 1 条测试记录并标为已取消；只在测试 Base 用。再点一次开始";
      };
    }
    sel.disabled = true;
    try {
      // Each SDK call has its own 8 s timeout naming the call; this is only a backstop.
      const ready = await withTimeout(connectBase(), 90000, "连接多维表格");
      if (!ready) return; // waiting for first-run setup
      sel.append(new Option(baseActor.label, "base"));
      // Self-test writes a record: offer it to Base admins only.
      // Fault injection and the self-test are diagnostics: Base admins only.
      // Only builds that opt in (the in-house table view) carry diagnostics;
      // the marketplace sidebar build never shows them.
      const { canUseDiagnostics } = uiCapabilities(baseActor);
      const diagnostics = globalThis.__osbornDiagnostics === true || !embeddedBitable();
      $(".faults").hidden = !(canUseDiagnostics && diagnostics);
      if (embeddedBitable() && canUseDiagnostics && diagnostics) $("#selftest").hidden = false;
    } catch {
      $("#dataTag").textContent = "未连接";
      showReadFailure($("#calendarHint"), () => location.reload());
      $("#goalList").textContent = "连接失败，请在多维表格插件中打开工作台。";
      return;
    }
  } else {
    for (const [k, a] of Object.entries(ACTORS)) sel.append(new Option(a.label, k));
    sel.onchange = () => {
      actorKey = sel.value;
      pendingDrops.clear();
      clearWorkbench();
      $(".faults").hidden = !uiCapabilities(actor()).canWrite;
      $("#lose").checked = $("#failBefore").checked = false;
      $("#newGoal").reset();
      $("#newGoal").bucket.value = "today";
      $("#newProject").hidden = $("#projectHint").hidden = true;
      $("#today").replaceChildren();
      $("#projectList").replaceChildren();
      $("#reviewList").replaceChildren();
      for (const id of ["#reviewDialog", "#form", "#occurrenceDialog", "#goalDialog"]) if ($(id).open) $(id).close();
      formState = null;
      $("#reviewDialog").replaceChildren();
      $("#goalDialog").replaceChildren();
      $("#newProject").reset();
      $("#log").replaceChildren();
      render();
    };
  }
  const changeWeek = (offset) => {
    document.querySelector(".popover")?.remove();
    viewMonday = addDays(viewMonday, offset);
    return render();
  };
  $("#prev").onclick = () => changeWeek(-7);
  $("#next").onclick = () => changeWeek(7);
  $("#calendarMode").onclick = () => {
    showTimeGrid = !showTimeGrid;
    $("#calendarMode").textContent = showTimeGrid ? "显示列表" : "显示时间格";
    return changeWeek(0);
  };
  $("#reload").onclick = () => location.reload();
  $("#reset").onclick = () => {
    try { localStorage.removeItem(STORE_KEY); location.reload(); }
    catch { useTemporaryStore("本地数据重置失败"); }
  };
  if (MODE === "local") $("#otherTab").onclick = async () => {
    const [first] = (await port.listTimeBlocks()).filter((b) => b.state !== "cancelled").sort((a, b) => a.startMs - b.startMs);
    if (!first) return;
    await port.updateTimeBlockIfRevision(newKey("othertab"), first.id, first.revision, { title: `${first.title}（他处已改）` });
    logReceipt("另一标签页修改（未刷新本页）", { status: "committed", operationKey: "othertab" });
    // Intentionally do not re-render: this tab now holds a stale revision.
  };
  // Another real tab wrote to the shared store: show its data (this tab's
  // writes would hit a revision conflict anyway, never overwrite it).
  window.addEventListener("storage", (e) => {
    if (e.key === STORE_KEY || (currentView === "today" && e.key === focusKey(actor().userId, today))) render();
  });
  setupGoalsToggle();
  document.querySelectorAll(".tabs [role=tab]").forEach((t) => {
    t.onclick = () => {
      setGoalsCollapsed(false);
      goalView = t.dataset.view;
      document.querySelectorAll(".tabs [role=tab]").forEach((x) => x.setAttribute("aria-selected", String(x === t)));
      render();
    };
  });
  setupNewGoal();
  setupNewProject();
  await setupViews();
  watchMidnight();
  await shiftOnOpen();
  await generateOnOpen();
}
init();
