import { canEditProject, redactBlockForViewer } from "../../rules/src/policy.js";
import { compareGoals, scoreGoal } from "../../rules/src/priority.js";
import { addDays, wallParts, wallToInstant, weekdayOf, withBlockTimes } from "../../rules/src/time.js";
import { quadrantLabel } from "./quadrant.js";
import { createReviewQueue, visibleReviewProjects } from "./review-view.js";
import { accessHint, hiddenGoalsHint, uiCapabilities, visibleGoals } from "./capabilities.js";
import { markGoalReadOnly } from "./goal-card.js";

export function pickTodayFocus(goals, actor, { pinnedId, projects = [] } = {}) {
  const { visible, hiddenCount } = visibleGoals(actor, goals, projects);
  const ranked = visible.filter((g) => g.bucket === "today" && !g.done && g.status !== "done"
    && actor?.userId && (g.ownerId === actor.userId || g.assigneeIds?.includes(actor.userId)))
    .map((g) => ({ ...g, ...scoreGoal(g) })).sort(compareGoals);
  // Resolve the pin against eligible goals before limiting the visible rows.
  const focus = ranked.find((g) => g.id === pinnedId) || ranked[0] || null;
  const rest = ranked.filter((g) => g !== focus);
  return { focus, others: rest.slice(0, 4), more: rest.slice(4), count: ranked.length, hiddenCount };
}

export function todayBlocks(blocks, actor, today, tz) {
  const start = wallToInstant(`${today}T00:00`, tz);
  const end = wallToInstant(`${addDays(today, 1)}T00:00`, tz);
  const mine = [];
  let busyCount = 0;
  for (const raw of blocks) {
    const b = withBlockTimes(raw, tz);
    if (!Number.isFinite(b.startMs) || !Number.isFinite(b.endMs) || b.endMs <= b.startMs) continue;
    if (b.startMs >= end || b.endMs <= start || !b.ownerId) continue;
    // Even an admin gets only a count for other members in this view.
    if (b.ownerId === actor?.userId) {
      const own = redactBlockForViewer(actor, b);
      if (own && !own.busy) mine.push(own);
    } else if (b.state !== "cancelled") busyCount++;
  }
  return { mine: mine.sort((a, b) => a.startMs - b.startMs), busyCount };
}

export function dueReviews(projects, reviews, actor, today) {
  // A temporary schema block hides the action, not the viewer's review queue.
  return visibleReviewProjects(projects, reviews, actor)
    .filter((p) => canEditProject(actor, p) && p.nextReview && p.nextReview <= today)
    .sort((a, b) => a.nextReview.localeCompare(b.nextReview));
}

function element(document, tag, className, text) {
  const el = document.createElement(tag);
  if (className) el.className = className;
  if (text != null) el.textContent = text;
  return el;
}

function button(document, label, run) {
  const el = element(document, "button", "", label);
  el.type = "button";
  el.onclick = run;
  return el;
}

const pinHint = "只在本设备上生效，仅限今天。";

function focusSection(document, { focus, others, more, hiddenCount }, { viewer, pinnedId, temporaryPin, onPin, onSchedule, onCompleteGoal, onWorkbench }) {
  const section = element(document, "section", "todayFocus");
  section.append(element(document, "h2", "", "今日焦点"));
  const canPin = uiCapabilities(viewer).canWrite;
  if (hiddenCount) section.append(element(document, "p", "hint", hiddenGoalsHint(hiddenCount)));
  if (!focus) {
    if (!hiddenCount) section.append(element(document, "p", "hint", canPin
      ? "今天还没有目标。可以从目标看板把一个目标放进「今日」。" : "今天还没有目标"));
    section.append(button(document, "打开工作台", onWorkbench));
    return section;
  }
  const pin = (label, id) => {
    const control = button(document, label, () => onPin(id));
    control.title = pinHint;
    return control;
  };
  const list = element(document, "ol");
  for (const goal of [focus, ...others]) {
    const row = element(document, "li", goal === focus ? "focusGoal" : "");
    const info = element(document, "div");
    info.append(element(document, "strong", "", goal.title || "未命名目标"),
      element(document, "div", "todayMeta", `${goal.tier} · ${quadrantLabel(goal.quadrant)}`));
    row.append(info);
    if (goal === focus && goal.schedulable) row.append(button(document, "找空档", () => onSchedule(goal, { findSlot: true })));
    if (goal.schedulable) row.append(button(document, "安排…", () => onSchedule(goal)));
    else markGoalReadOnly(document, row, viewer);
    if (goal.schedulable && onCompleteGoal) row.append(button(document, "完成目标", () => onCompleteGoal(goal)));
    if (canPin && goal !== focus) row.append(pin("设为焦点", goal.id));
    else if (canPin && goal.id === pinnedId) row.append(pin("取消固定", null));
    list.append(row);
  }
  section.append(list);
  if (temporaryPin) section.append(element(document, "p", "hint", "本设备无法保存选择，关闭页面后会失效。"));
  if (canPin && more.length) {
    const select = element(document, "select");
    select.title = pinHint;
    select.setAttribute("aria-label", "从其他目标中选择今日焦点");
    const prompt = element(document, "option", "", `从其余 ${more.length} 个目标中选择焦点…`);
    prompt.value = "";
    select.append(prompt);
    for (const goal of more) {
      const option = element(document, "option", "", goal.title || "未命名目标");
      option.value = goal.id;
      select.append(option);
    }
    select.onchange = () => { if (select.value) onPin(select.value); };
    section.append(select);
  }
  return section;
}

export function blockTime(block, today, tz) {
  if (block.allDay) return "全天";
  const time = (ms) => {
    const { date, hour, minute } = wallParts(ms, tz);
    const clock = [hour, minute].map((n) => String(n).padStart(2, "0")).join(":");
    return date === today ? clock : `${date.slice(5)} ${clock}`;
  };
  return `${time(block.startMs)}–${time(block.endMs)}`;
}

const stateLabels = { planned: "计划", done: "已完成", cancelled: "已取消" };

function scheduleSection(document, { mine, busyCount }, { viewer, today, tz, seriesAvailable = true, onComplete, onCancel, onMove }) {
  const section = element(document, "section", "todaySchedule");
  section.append(element(document, "h2", "", "今日安排"));
  const list = element(document, "ul");
  for (const block of mine) {
    const row = element(document, "li");
    const info = element(document, "div");
    const title = element(document, block.state === "cancelled" ? "s" : "strong", "", block.title || "未命名安排");
    const repeat = block.occurrenceKey ? " · ↻ 重复" : "";
    const state = block.state === "done" && block.lastOperationKey?.startsWith("goal-complete:") ? "目标联动完成" : stateLabels[block.state];
    info.append(title, element(document, "div", "todayMeta", `${blockTime(block, today, tz)} · ${state}${repeat}`));
    row.append(info);
    const access = uiCapabilities(viewer, { block, seriesAvailable });
    if (block.state === "planned" && access.canEditTimeBlock) {
      const move = access.canMoveBlock && onMove ? button(document, "改时间…", () => onMove(block)) : null;
      const submit = async (action) => {
        if (complete.disabled) return;
        if (move) move.disabled = true;
        complete.disabled = cancel.disabled = true;
        try { await action(block); }
        finally {
          if (move) move.disabled = false;
          complete.disabled = cancel.disabled = false;
        }
      };
      const complete = button(document, "完成", () => submit(onComplete));
      const cancel = button(document, "取消", () => submit(onCancel));
      if (move) row.append(move);
      row.append(complete, cancel);
    }
    list.append(row);
  }
  if (mine.length) section.append(list);
  else if (uiCapabilities(viewer).canWrite) section.append(element(document, "p", "hint", "今天还没有安排。"));
  section.append(element(document, "p", "hint", `其他成员今天有 ${busyCount} 段忙碌`));
  return section;
}

export function createTodayView(document, options) {
  const { goals, blocks, projects, reviews, viewer, today, tz, pinnedId, onRecord } = options;
  const canRecord = options.reviewsAvailable !== false && options.canRecordReviews !== false;
  const focus = pickTodayFocus(goals, viewer, { pinnedId, projects });
  const schedule = todayBlocks(blocks, viewer, today, tz);
  const due = dueReviews(projects, reviews, viewer, today);
  const planned = schedule.mine.filter((b) => b.state === "planned").length;
  const [, month, day] = today.split("-").map(Number);
  const view = element(document, "div", "todayView");
  const header = element(document, "header", "todayHeader");
  header.append(element(document, "h1", "", `${month}月${day}日 周${"日一二三四五六"[weekdayOf(today)]}`),
    element(document, "span", "todayMeta", `目标 ${focus.count} · 计划 ${planned} · 待复盘 ${due.length}`));
  if (options.onDayClose && uiCapabilities(viewer).canWrite) {
    header.append(button(document, "日结清单", options.onDayClose));
  }
  const sections = element(document, "div", "viewSections");
  const queue = createReviewQueue(document, due, true, today, canRecord ? onRecord : null);
  const hint = accessHint(viewer, "today");
  if (hint) sections.append(element(document, "p", "hint", hint));
  if (!canRecord && !hint) queue.append(element(document, "p", "hint", "请在上方升级数据表，再记录复盘。"));
  sections.append(focusSection(document, focus, options), scheduleSection(document, schedule, options), queue);
  view.append(header, sections);
  return view;
}
