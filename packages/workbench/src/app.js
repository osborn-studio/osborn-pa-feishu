// Workbench prototype. Three distinct interactions, never substituted for one another:
//   1. drag a goal from the right panel into a calendar slot   → scheduleGoal (source: workbench_drag)
//   2. drag an existing block inside the calendar               → rescheduleBlock
//   3. click "安排…" and fill in a time                         → scheduleGoal (source: workbench_form)
// Storage, chosen by the address:
//   default        in-memory reference port backed by localStorage (synthetic
//                  data; tabs share one store, a stale tab gets a conflict).
//   ?data=base     the current Base through the Base JS SDK, as the viewing
//                  user (only inside a Base plugin). Never falls back to the
//                  local store if the SDK is unavailable.

import { createMemoryPort } from "../../rules/src/memory-port.js";
import { scheduleGoal, rescheduleBlock, cancelBlock, completeBlock, reconcile, createGoal, updateGoalPriority, joinWorkspace, createProject, updateProjectInputs, pinProject, unpinProject, addStakeholder, recordReview } from "../../rules/src/commands.js";
import { canReadGoal, canScheduleGoal, canCreateProject, redactBlockForViewer } from "../../rules/src/policy.js";
import { scoreGoal, compareGoals } from "../../rules/src/priority.js";
import { BUCKETS, MAX_CATCH_UP_DAYS } from "../../rules/src/period-shift.js";
import { runPeriodShift } from "../../rules/src/period-shift-run.js";
import { cancelOccurrence, createSeries, editOccurrence, generateSeriesWindow } from "../../rules/src/series-run.js";
import { addDays, DEFAULT_TIMEZONE, wallParts, wallToInstant } from "../../rules/src/time.js";
import { GRID, weekDays, slotsPerDay, slotToRange, blockPlacement, moveRange } from "./slots.js";
import { BUCKET_LABELS, createGoalDetails, createBucketSection } from "./goal-card.js";
import { createQuadrantMatrix, appendPriorityControl } from "./quadrant.js";
import { createProjectCard, rankProjects } from "./project-card.js";
import { createReviewForm, createReviewView } from "./review-view.js";
import { createTodayView } from "./today-view.js";
import { ACTORS, buildSeed, upgradePreview } from "./seed.js";
import { createBaseSdkPort, withTimeout, loadBitable, embeddedBitable } from "./base-sdk-port.js";
import { planBaseSetup, applyBaseSetup, classifySetupPlan, projectFeaturesForPlan, PROFILE } from "./base-setup.js";
import { MANIFEST } from "../../schema/manifest.js";

let TZ = DEFAULT_TIMEZONE;
const STORE_KEY = "osborn-pa-workbench:v1";
const GOAL_MIME = "application/x-osborn-goal";
const BLOCK_MIME = "application/x-osborn-block";
const STATUS_LABELS = { committed: "已保存", duplicate: "已存在（未重复创建）", conflict: "版本冲突，未覆盖", rejected: "被拒绝", unknown: "结果待确认", not_committed: "确认未保存" };

let today = wallParts(Date.now(), TZ).date;
let viewMonday = weekDays(today)[0];
let actorKey = "alice";
let goalView = "board";
let goalUpdatesAvailable = true;
let seriesAvailable = true;
const views = { today: renderToday, workbench: renderWorkbench, projects: renderProjects, reviews: renderReviews };
let currentView = "workbench";
let renderVersion = 0;
let projectFeatures = projectFeaturesForPlan([]);
const pendingDrops = new Map(); // operationKey -> {goalId, startMs, endMs, title}

function localPort() {
  const seed = buildSeed(viewMonday, TZ, today);
  const store = {
    load() { try { return upgradePreview(JSON.parse(localStorage.getItem(STORE_KEY) || "null"), seed); } catch { return null; } },
    save(s) { try { localStorage.setItem(STORE_KEY, JSON.stringify(s)); } catch { /* storage unavailable */ } },
  };
  const reviewerLabels = new Map(Object.values(ACTORS).map((a) => [a.userId, a.label]));
  return createMemoryPort(seed, { store, tz: TZ, reviewerLabels, faults: { latencyMs: 250 } });
}
// Inside the table-view extension there is no query string: always Base mode.
const MODE = embeddedBitable() || new URLSearchParams(location.search).get("data") === "base" ? "base" : "local";
let port = MODE === "local" ? localPort() : null;
let baseActor = null; // resolved viewing user in base mode

const $ = (sel) => document.querySelector(sel);
const actor = () => ({ ...(baseActor || ACTORS[actorKey]), source: "workbench" });
const fmtTime = (ms, tz = TZ) => { const p = wallParts(ms, tz); return `${String(p.hour).padStart(2, "0")}:${String(p.minute).padStart(2, "0")}`; };
const newKey = (prefix) => `${prefix}:${crypto.randomUUID()}`;
// Receipts use the same timezone as the calendar, not the browser's.
const fmtClock = (ms) => { const p = wallParts(ms, TZ); return [p.hour, p.minute, p.second].map((n) => String(n).padStart(2, "0")).join(":"); };
const snapshotOf = (b) => ({ startMs: b.startMs, endMs: b.endMs, state: b.state });

function logReceipt(label, r, retry) {
  // retry() re-sends the same operation key and resolves to a receipt.
  const li = document.createElement("li");
  li.className = `st-${r.status}`;
  li.dataset.status = r.status;
  li.textContent = `${fmtClock(Date.now())} ${label} → ${STATUS_LABELS[r.status] || r.status}${r.reason ? `（${r.reason}）` : ""} · key=${(r.operationKey || "").slice(0, 18)}…`;
  if (r.status === "unknown") {
    const rec = document.createElement("button");
    rec.textContent = "对账";
    const again = document.createElement("button");
    again.textContent = "用同一键重试";
    const settle = (x) => { if (x.status !== "unknown") { rec.disabled = again.disabled = true; } };
    rec.onclick = async () => {
      const x = await reconcile(port, r.operationKey);
      logReceipt("对账", x);
      settle(x);
      if (x.status !== "unknown") pendingDrops.delete(r.operationKey);
      render();
    };
    again.onclick = async () => settle(await retry());
    li.append(rec, again);
  }
  $("#log").prepend(li);
}

async function shiftOnOpen() {
  if (!goalUpdatesAvailable || !canCreateGoals()) return;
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
  if (!seriesAvailable || !canCreateGoals()) return;
  const viewer = actor();
  try {
    const { created, failed } = await generateSeriesWindow(port, viewer, today);
    if (!created || viewer.userId !== actor().userId) return;
    if (["workbench", "today"].includes(currentView)) render();
    const li = document.createElement("li");
    li.textContent = `${fmtClock(Date.now())} 重复系列已生成 ${created} 个安排${failed ? "，部分安排请刷新补齐" : ""}`;
    $("#log").prepend(li);
  } catch { /* Opening the calendar must not depend on a successful series scan. */ }
}

// Runs one command with the fault checkboxes armed for it alone: whatever the
// outcome (even a rejection before storage), the faults are cleared afterwards
// so they never leak into a later, unrelated save. exec() must reuse its key.
async function runCommand(label, exec) {
  port.faults.loseNextResponse = $("#lose").checked;
  port.faults.failNextBeforeCommit = $("#failBefore").checked;
  $("#lose").checked = $("#failBefore").checked = false;
  let r;
  try { r = await exec(); } finally { port.faults.loseNextResponse = port.faults.failNextBeforeCommit = false; }
  logReceipt(label, r, () => runCommand(label, exec));
  render();
  return r;
}

async function runSchedule(goal, range, operationKey, source) {
  pendingDrops.set(operationKey, { goalId: goal.id, ...range, title: goal.title });
  render();
  return runCommand(`${source === "workbench_drag" ? "拖入" : "表单安排"}「${goal.title}」${fmtTime(range.startMs)}`, async () => {
    const r = await scheduleGoal(port, { ...actor(), source }, { goalId: goal.id, ...range, operationKey, timezone: TZ });
    if (r.status !== "unknown") pendingDrops.delete(operationKey);
    return r;
  });
}

// Quick-add: the goal is owned by the current viewer. Hidden for read-only viewers.
function canCreateGoals() {
  const a = actor();
  return Boolean(a.userId) && a.role !== "guest" && a.registered !== false;
}
function setupNewGoal() {
  const f = $("#newGoal");
  for (const b of BUCKETS) f.bucket.append(new Option(BUCKET_LABELS[b], b));
  f.bucket.value = "today";
  f.addEventListener("submit", async (e) => {
    e.preventDefault();
    const title = f.title.value.trim();
    if (!title) return;
    const operationKey = newKey("goal");
    const input = { title, bucket: f.bucket.value, visibility: f.private.checked ? "private" : "project", operationKey };
    $("#newGoalSubmit").disabled = true;
    try {
      const r = await runCommand(`新建目标「${title}」`, () => createGoal(port, actor(), input));
      if (r.status === "committed" || r.status === "duplicate") { f.title.value = ""; f.private.checked = false; }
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

function renderGoals(goals, projects) {
  const viewer = actor();
  const projectById = new Map(projects.map((p) => [p.id, p]));
  const visible = goals.filter((g) => !g.archived && canReadGoal(viewer, g, projectById.get(g.projectId)));
  const list = $("#goalList");
  list.replaceChildren();
  const card = (g) => {
    const el = document.createElement("div");
    el.className = "goal";
    el.draggable = true;
    el.dataset.goalId = g.id;
    el.append(createGoalDetails(document, g));
    const btn = document.createElement("button");
    btn.textContent = "安排…";
    btn.onclick = () => openForm(g);
    el.append(btn);
    if (goalView === "priority" && goalUpdatesAvailable && canScheduleGoal(viewer, g, projectById.get(g.projectId))) {
      appendPriorityControl(document, el, g, (values) => saveGoalPriority(g, values, viewer.userId));
    }
    el.addEventListener("dragstart", (e) => {
      e.dataTransfer.setData(GOAL_MIME, g.id);
      e.dataTransfer.setData("text/plain", g.title);
      e.dataTransfer.effectAllowed = "copy";
    });
    return el;
  };
  $("#newGoal").hidden = !canCreateGoals();
  if (goalView === "priority") {
    if (!goalUpdatesAvailable && canCreateGoals()) list.append("请先升级数据表，再调整优先级。");
    list.append(createQuadrantMatrix(document, visible, { renderCard: card }));
    return;
  }
  const scored = visible.map((g) => ({ ...g, ...scoreGoal(g) }));
  for (const b of BUCKETS) {
    const items = scored.filter((g) => (g.bucket || "inbox") === b).sort(compareGoals);
    if (!items.length) continue;
    const sec = createBucketSection(document, b);
    items.forEach((g) => sec.append(card(g)));
    list.append(sec);
  }
  if (!visible.length) {
    list.textContent = canCreateGoals()
      ? "还没有你能看到的目标。在上面输入一个目标名称并点“添加”，它就会出现在这里，然后可以拖进日历。"
      : "当前身份没有可见目标（不是加载失败）。";
  }
}

function renderCalendar(blocks) {
  const days = weekDays(viewMonday);
  $("#range").textContent = `${days[0].slice(5)} – ${days[6].slice(5)}`;
  const grid = $("#grid");
  grid.replaceChildren();
  grid.append(Object.assign(document.createElement("div"), { className: "dayHead" }));
  const wd = ["一", "二", "三", "四", "五", "六", "日"];
  days.forEach((d, i) => grid.append(Object.assign(document.createElement("div"), { className: `dayHead${d === today ? " today" : ""}`, textContent: `周${wd[i]} ${d.slice(5)}` })));
  const n = slotsPerDay();
  const hours = document.createElement("div");
  hours.className = "hours";
  hours.style.height = `${n * 22}px`;
  for (let h = GRID.startHour; h <= GRID.endHour; h++) {
    const l = document.createElement("div");
    l.className = "hourLabel";
    l.style.top = `${((h - GRID.startHour) * 60 / GRID.slotMinutes) * 22}px`;
    l.textContent = `${h}:00`;
    hours.append(l);
  }
  grid.append(hours);
  const me = actor();
  days.forEach((date) => {
    const col = document.createElement("div");
    col.className = "day";
    col.dataset.date = date;
    for (let i = 0; i < n; i++) {
      const slot = document.createElement("div");
      slot.className = "slot";
      slot.dataset.date = date;
      slot.dataset.slot = String(i);
      slot.addEventListener("dragover", (e) => {
        const t = e.dataTransfer.types;
        if (t.includes(GOAL_MIME) || t.includes(BLOCK_MIME)) { e.preventDefault(); slot.classList.add("over"); }
      });
      slot.addEventListener("dragleave", () => slot.classList.remove("over"));
      slot.addEventListener("drop", (e) => onDrop(e, date, i));
      col.append(slot);
    }
    grid.append(col);
  });
  const cols = grid.querySelectorAll(".day");
  const all = [...blocks, ...[...pendingDrops.entries()].map(([k, p]) => ({ id: k, pending: true, ownerId: me.userId, state: "planned", ...p }))];
  const placed = all
    .map((raw) => raw.pending ? raw : redactBlockForViewer(me, raw))
    .filter((b) => b && !(b.occurrenceKey && b.state === "cancelled"))
    .map((b) => ({ b, p: blockPlacement(b, days, TZ) }))
    .filter((x) => x.p)
    .sort((x, y) => x.b.startMs - y.b.startMs);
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
    const el = document.createElement("div");
    el.className = `block${b.busy ? " busy" : ""}${b.pending ? " pending" : ""} ${b.state || ""}`;
    el.style.top = `${p.top * 100}%`;
    el.style.height = `${Math.max(p.height * 100, 2)}%`;
    el.style.left = `calc(${(lane / laneCount) * 100}% + 2px)`;
    el.style.width = `calc(${100 / laneCount}% - 4px)`;
    el.style.right = "auto";
    el.dataset.blockId = b.id;
    const title = document.createElement("span");
    title.textContent = b.busy ? "忙碌" : b.pending ? `保存中：${b.title}` : b.occurrenceKey ? `↻ ${b.title}` : b.title;
    const small = document.createElement("small");
    small.textContent = `${fmtTime(b.startMs)}–${fmtTime(b.endMs)}${p.crossesMidnight ? " (+1)" : ""}${b.state === "done" ? " · 已完成" : ""}`;
    el.append(title, small);
    const readOnlyOccurrence = b.occurrenceKey && (!seriesAvailable || b.state === "done");
    if (!b.busy && !b.pending && b.state !== "cancelled" && !readOnlyOccurrence) {
      el.draggable = true;
      el.addEventListener("dragstart", (e) => { e.dataTransfer.setData(BLOCK_MIME, b.id); e.dataTransfer.effectAllowed = "move"; });
      el.addEventListener("click", (e) => openBlockMenu(e, b));
    }
    cols[p.dayIndex].append(el);
  }
}

async function onDrop(e, date, slotIndex) {
  e.preventDefault();
  e.currentTarget.classList.remove("over");
  const goalId = e.dataTransfer.getData(GOAL_MIME);
  const blockId = e.dataTransfer.getData(BLOCK_MIME);
  if (goalId) {
    const goal = await port.getGoal(goalId);
    if (!goal) return logReceipt("拖入", { status: "rejected", reason: "goal_not_found" });
    await runSchedule(goal, slotToRange(date, slotIndex, TZ), newKey("drag"), "workbench_drag");
  } else if (blockId) {
    const block = await port.getTimeBlock(blockId);
    const range = moveRange(block, date, slotIndex, TZ);
    const args = { blockId, ...range, expectedRevision: block.revision, expected: snapshotOf(block), operationKey: newKey("move") };
    await runCommand(`改期「${block.title}」→ ${date.slice(5)} ${fmtTime(range.startMs)}`, () => rescheduleBlock(port, actor(), args));
  }
}

const blockVersion = (b) => `${b.revision}|${b.startMs}|${b.endMs}|${b.state}`;
// A menu opened on a block that has since moved, changed or disappeared is stale: close it.
function closeStaleMenu(blocks) {
  const pop = document.querySelector(".popover[data-block-id]");
  if (!pop) return;
  const b = blocks.find((x) => x.id === pop.dataset.blockId);
  if (!b || blockVersion(b) !== pop.dataset.version) pop.remove();
}

function runBlockAction(block, command, viewerId) {
  const done = command === completeBlock;
  return runCardAction(`${done ? "完成" : "取消安排"}「${block.title}」`, command, {
    blockId: block.id, expectedRevision: block.revision, expected: block, operationKey: newKey(done ? "done" : "cancel"),
  }, viewerId);
}

function openBlockMenu(e, b) {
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
  if (b.occurrenceKey) {
    const heading = document.createElement("strong");
    heading.textContent = "重复系列";
    pop.append(heading);
    button("修改时间…", () => openOccurrence(b, true));
    button("取消…", () => openOccurrence(b, false));
  }
  button("完成", () => runBlockAction(b, completeBlock, viewerId));
  if (!b.occurrenceKey) button("取消安排", () => runBlockAction(b, cancelBlock, viewerId));
  button("关闭");
  document.body.append(pop);
  pop.style.left = `${Math.max(8, Math.min(e.clientX, window.innerWidth - pop.offsetWidth - 8))}px`;
  pop.style.top = `${Math.max(8, Math.min(e.clientY, window.innerHeight - pop.offsetHeight - 8))}px`;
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
        $("#occurrenceError").textContent = r.reason || "安排已变化，请重新打开。";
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
$("#repeatFrequency").onchange = $("#endMode").onchange = $("#scheduleForm").date.onchange = updateRepeatFields;

let formState = null;
function openForm(goal) {
  // The operation key is minted when the form opens, so a double submit reuses it.
  formState = { goal, operationKey: newKey("form"), viewerId: actor().userId };
  const f = $("#scheduleForm");
  $("#formTitle").textContent = `安排：${goal.title}`;
  f.date.value = today;
  f.start.value = "09:00";
  f.end.value = "10:00";
  $("#repeatFrequency").value = "";
  $("#repeatFrequency").disabled = !seriesAvailable || !canCreateGoals();
  $("#repeatUpgrade").hidden = seriesAvailable;
  $("#endMode").value = "rolling";
  $("#until").value = "";
  updateRepeatFields();
  $("#formError").textContent = "";
  $("#form").showModal();
}
$("#scheduleForm").addEventListener("submit", async (e) => {
  const submit = $("#formSubmit");
  if (submit.disabled) { e.preventDefault(); return; }
  if (e.submitter?.value !== "ok" || !formState) return;
  e.preventDefault();
  const f = e.target;
  const { goal, operationKey, viewerId } = formState;
  const date = f.date.value;
  const startLocal = `${date}T${f.start.value}`;
  const range = { startMs: wallToInstant(startLocal, TZ), endMs: wallToInstant(`${date}T${f.end.value}`, TZ) };
  const frequency = $("#repeatFrequency").value;
  submit.disabled = true;
  try {
    if (frequency && !seriesAvailable) {
      $("#formError").textContent = "请先升级数据表。";
      return;
    }
    $("#formError").textContent = "";
    submit.textContent = "正在保存…";
    const r = frequency
      ? await runCardAction(`重复安排「${goal.title}」`, createSeries, {
        goalId: goal.id, startLocal, durationMinutes: (range.endMs - range.startMs) / 60_000,
        frequency, endMode: $("#endMode").value, until: $("#until").value, timezone: TZ, today, operationKey,
      }, viewerId)
      : await runSchedule(goal, range, operationKey, "workbench_form");
    if (r.status === "rejected") { $("#formError").textContent = `未保存：${r.reason}`; return; }
    $("#form").close();
    viewMonday = weekDays(date)[0];
    formState = null;
    render();
  } finally {
    submit.disabled = false;
    submit.textContent = "保存";
  }
});
for (const [dialog, submit] of [["#form", "#formSubmit"], ["#occurrenceDialog", "#occurrenceSubmit"]]) {
  $(dialog).addEventListener("cancel", (e) => { if ($(submit).disabled) e.preventDefault(); });
}

async function renderWorkbench(version) {
  const [goals, blocks, projects] = await Promise.all([
    port.listGoals(), port.listTimeBlocks(), goalView === "priority" ? port.listProjects() : [],
  ]);
  if (version !== renderVersion) return;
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

const cardErrors = {
  invalid_conclusion: "请填写 1 到 2000 字的复盘结论",
  invalid_series: "请检查标题、日期和时长，结束时间要晚于开始时间", block_done: "安排已完成", block_cancelled: "安排已取消",
  invalid_priority: "请填写 0 到 100 的整数", goal_not_found_or_archived: "目标不存在或已归档",
  forbidden: "没有操作权限", project_not_found: "项目不存在", empty_title: "请填写项目名称",
  title_too_long: "项目名称最多 200 字", invalid_score: "分值应在 0 到 100 之间",
  invalid_due_date: "截止日期无效", invalid_next_review: "复盘日期无效", invalid_attention_state: "关注状态无效",
  pin_reason_required: "请填写置顶理由", pin_target_required: "请选择象限或等级",
  invalid_quadrant: "象限无效", invalid_tier: "等级无效", invalid_label: "请填写相关人称呼",
  invalid_sentiment: "态度无效", invalid_influence: "影响力应在 0 到 100 之间", invalid_next_touchpoint: "联系日期无效",
};

function runProjectAction(action, values, project) {
  const [label, command] = projectActions[action];
  const operationKey = newKey(action);
  const input = { ...values, operationKey, projectId: project?.id, expectedRevision: project?.revision };
  return runCardAction(`${label}「${project?.title || values.title}」`, command, input, actor().userId);
}

function runCardAction(label, command, input, viewerId) {
  const { operationKey } = input;
  return runCommand(label, async () => {
    if (actor().userId !== viewerId) return { status: "rejected", operationKey, reason: "身份已切换" };
    try {
      const r = await command(port, actor(), input);
      if (r.reason === "project_conflict") return { ...r, reason: "项目版本冲突，未覆盖项目日期" };
      if (r.reason === "project_update_unconfirmed") return { ...r, reason: "项目日期更新未确认，请刷新查看" };
      if (r.conflicts?.length) return { ...r, reason: `${r.conflicts.length} 个例外与重复规则冲突，请先核对` };
      if (r.failed) return { ...r, reason: "部分安排未生成，请刷新补齐" };
      if (r.created) return { ...r, reason: `生成 ${r.created} 个安排` };
      if (r.status === "unknown") return { ...r, reason: "请先对账" };
      if (r.status === "rejected") return { ...r, reason: cardErrors[r.reason] || "请检查输入后重试" };
      return r;
    } catch {
      return { status: "rejected", operationKey, reason: "无法读取数据，请刷新后重试" };
    }
  });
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
  const canCreate = canCreateProject(viewer);
  $("#newProject").hidden = !canCreate;
  const hint = $("#projectHint");
  hint.hidden = projectFeatures.stakeholdersAvailable;
  hint.textContent = "本次评分未计入相关人热度。请在上方升级数据表。";
  if (!list.childElementCount) list.textContent = "正在读取项目…";
  const [projects, people, reviews] = await Promise.all([
    port.listProjects(), projectFeatures.stakeholdersAvailable ? port.listStakeholders() : [],
    projectFeatures.reviewsAvailable ? port.listReviews() : [],
  ]);
  if (version !== renderVersion) return;
  const ranked = rankProjects(projects, people, viewer, Date.now(), TZ, reviews);
  if (!ranked.length) {
    list.textContent = canCreate ? "还没有项目。在上方输入名称，点击“新建项目”。" : "还没有项目。请联系管理员确认查看权限。";
    return;
  }
  const expanded = new Set([...list.querySelectorAll(".projectDetails[open]")].map((el) => el.parentElement.dataset.projectId));
  const cards = ranked.map((p) => {
    const card = createProjectCard(document, p, {
      ...projectFeatures, tz: TZ, onRecord: openReview, onAction: (action, values) => runProjectAction(action, values, p),
    });
    if (expanded.has(p.id)) card.querySelector(".projectDetails").open = true;
    return card;
  });
  list.replaceChildren(...cards);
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

async function renderToday(version) {
  const list = $("#today");
  const viewer = actor();
  if (!list.childElementCount) list.textContent = "正在读取今日安排…";
  const [goals, blocks, projects, reviews] = await Promise.all([
    port.listGoals(), port.listTimeBlocks(), port.listProjects(), projectFeatures.reviewsAvailable ? port.listReviews() : [],
  ]);
  if (version !== renderVersion) return;
  const key = focusKey(viewer.userId, today);
  let pinnedId = temporaryPins.get(key);
  if (!temporaryPins.has(key)) {
    try { pinnedId = localStorage.getItem(key); } catch { /* Storage may be disabled in the host. */ }
  }
  const show = () => list.replaceChildren(createTodayView(document, {
    ...projectFeatures, goals, blocks, projects, reviews, viewer, today, tz: TZ, pinnedId, seriesAvailable,
    temporaryPin: temporaryPins.has(key),
    onSchedule: openForm, onRecord: openReview, onWorkbench: () => switchView("workbench"),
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

async function render() {
  if (!port) return;
  today = wallParts(Date.now(), TZ).date;
  const version = ++renderVersion;
  try {
    await views[currentView](version);
  } catch {
    if (version !== renderVersion) return;
    const list = $({ today: "#today", workbench: "#goalList", projects: "#projectList", reviews: "#reviewList" }[currentView]);
    list.textContent = "读取失败，请检查数据表和权限。";
    const retry = document.createElement("button");
    retry.textContent = "重试";
    retry.onclick = render;
    list.append(retry);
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
  let bitable;
  try {
    bitable = await loadBitable();
  } catch (e) {
    throw new Error(`无法加载 Base SDK：${e.message}`);
  }
  // First run in this Base: offer to create the tables instead of failing.
  const plan = await withTimeout(planBaseSetup(bitable.base, MANIFEST), 30000, "检查数据表结构");
  const decision = classifySetupPlan(MANIFEST, plan);
  if (decision.blocking) { showSetup(bitable.base, plan); return false; }
  if (decision.upgrade) {
    showUpgrade(bitable.base, decision.extraSteps);
    projectFeatures = projectFeaturesForPlan(decision.extraSteps);
    seriesAvailable = !decision.extraSteps.some((s) => s.table === "重复系列" || s.table === "时间安排");
  }
  const p = createBaseSdkPort(bitable.base, { callTimeoutMs: 8000, onStep: ({ what, ok }) => { if (ok) $("#dataTag").textContent = `连接中：${what} ✓`; } });
  const s = await p.loadSchema();
  goalUpdatesAvailable = s.goals.fields.has("last_operation_key");
  TZ = p.timezone;
  today = wallParts(Date.now(), TZ).date;
  viewMonday = weekDays(today)[0];
  const userId = await withTimeout(bitable.bridge.getUserId(), 8000, "读取当前用户 getUserId");
  baseActor = await p.resolveActor(userId);
  port = p;
  let timer = null;
  for (const [table, ...affected] of [
    [s.timeBlocks, "workbench", "today"], [s.goals, "workbench", "today"], [s.stakeholders, "projects"],
    [s.projects, "projects", "reviews", "today"], [s.reviews, "projects", "reviews", "today"],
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
  $("#dataTag").title = "写入保证：无原子创建／无条件更新（去重收敛＋写后读回）";
  if (!baseActor.registered) await showJoin(p);
  return true;
}

function showSetup(base, plan) {
  $("#dataTag").textContent = "当前多维表格 · 需要初始化";
  $(".layout").hidden = true;
  $(".log").hidden = true;
  $("#setup").hidden = false;
  const tables = plan.steps.filter((x) => x.op === "create_table").map((x) => x.table);
  const fields = plan.steps.filter((x) => x.op === "create_field").length;
  $("#setupDetail").textContent = plan.conflicts.length
    ? `已有字段类型不符，不能自动处理：${plan.conflicts.map((c) => `${c.table}.${c.field}`).join("、")}。请联系管理员核对后刷新。`
    : `将新建 ${tables.length} 张表${tables.length ? `（${tables.join("、")}）` : ""}，补 ${fields} 个字段。`;
  $("#setupRun").disabled = plan.conflicts.length > 0;
  bindSetup(base, $("#setupRun"), $("#setupStatus"));
}

function showUpgrade(base, steps) {
  const tables = steps.filter((s) => s.op === "create_table").map((s) => s.table);
  const changes = tables.length ? `新增${tables.join("、")}等表并补齐字段` : "补齐缺少的字段";
  $("#upgradeDetail").textContent = `数据表可升级：将${changes}。已有数据不会被改动。`;
  $("#upgrade").hidden = false;
  bindSetup(base, $("#upgradeRun"), $("#upgradeStatus"));
}

function bindSetup(base, button, status) {
  button.onclick = async () => {
    button.disabled = true;
    status.textContent = "正在检查数据表…";
    try {
      const after = await applyBaseSetup(base, MANIFEST, { profile: PROFILE, onStep: ({ done, total, label }) => { status.textContent = `${done}/${total} ${label}`; } });
      if (after.conflicts.length) throw new Error("存在字段冲突，请联系管理员");
      if (after.steps.length) throw new Error(`还有 ${after.steps.length} 步未完成`);
      status.textContent = "已完成，正在打开工作台…";
      location.reload();
    } catch (e) {
      status.textContent = `创建失败：${e.message}。请确认有管理权限。已创建的部分会保留，再点一次会接着创建。`;
      button.disabled = false;
    }
  };
}

async function showJoin(p) {
  const bar = $("#join");
  if (baseActor.canJoin === false) {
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
    const r = await joinWorkspace(p, baseActor);
    if (r.status === "committed" || r.status === "duplicate") { $("#joinStatus").textContent = "已加入，正在刷新…"; location.reload(); return; }
    $("#joinStatus").textContent = `加入失败（${r.reason || r.status}）。请刷新后重试。`;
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
      const isAdmin = baseActor.registered && baseActor.role === "admin";
      const diagnostics = globalThis.__osbornDiagnostics === true || !embeddedBitable();
      $(".faults").hidden = !(isAdmin && diagnostics);
      if (embeddedBitable() && isAdmin && diagnostics) $("#selftest").hidden = false;
    } catch (e) {
      $("#dataTag").textContent = "未连接";
      $("#goalList").textContent = `${e.message}。工作台不会改用本地样例数据。请在多维表格插件中打开本页。`;
      return;
    }
  } else {
    for (const [k, a] of Object.entries(ACTORS)) sel.append(new Option(a.label, k));
    sel.onchange = () => {
      actorKey = sel.value;
      document.querySelector(".popover")?.remove();
      $("#today").replaceChildren();
      $("#projectList").replaceChildren();
      $("#reviewList").replaceChildren();
      if ($("#reviewDialog").open) $("#reviewDialog").close();
      $("#reviewDialog").replaceChildren();
      $("#newProject").reset();
      $("#log").replaceChildren();
      render();
    };
  }
  $("#prev").onclick = () => { viewMonday = addDays(viewMonday, -7); render(); };
  $("#next").onclick = () => { viewMonday = addDays(viewMonday, 7); render(); };
  $("#reload").onclick = () => location.reload();
  $("#reset").onclick = () => { localStorage.removeItem(STORE_KEY); location.reload(); };
  $("#otherTab").onclick = async () => {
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
