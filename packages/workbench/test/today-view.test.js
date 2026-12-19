import { test } from "node:test";
import assert from "node:assert/strict";
import { createTodayView, dueReviews, pickTodayFocus, todayBlocks } from "../src/today-view.js";

const today = "2026-12-15";
const tz = "Asia/Shanghai";
const viewer = { role: "member", userId: "a", projectIds: ["shared"] };
const goal = { id: "g", title: "写提案", ownerId: "a", bucket: "today", importanceManual: 50, urgencyManual: 50 };
const project = { id: "p", title: "试点", ownerId: "a", nextReview: today };
const block = {
  id: "b", title: "沟通", ownerId: "a", state: "planned", revision: 2,
  startMs: Date.parse("2026-12-15T09:00+08:00"), endMs: Date.parse("2026-12-15T10:00+08:00"),
};
const ids = (rows) => rows.map((r) => r.id);

test("focus ranks only active, personal goals by tier before score, including private assignments", () => {
  const assigned = { ...goal, id: "assigned", ownerId: "b", visibility: "private", assigneeIds: ["a"], importanceManual: 100, urgencyManual: 49 };
  const excluded = [
    { status: "done" }, { done: true }, { archived: true }, { bucket: "tomorrow" },
    { ownerId: "b", projectId: "shared" }, { ownerId: "b", visibility: "private" },
  ].map((g, i) => ({ ...goal, id: String(i), importanceManual: 100, ...g }));
  const goals = [assigned, ...excluded, goal];
  const before = structuredClone(goals);
  for (const actor of [viewer, { ...viewer, role: "admin" }]) {
    for (const { id } of [...excluded, { id: "gone" }]) {
      const { focus, others, count } = pickTodayFocus(goals, actor, { pinnedId: id });
      assert.equal(count, 2);
      assert.equal(focus.id, goal.id);
      assert.equal(focus.tier, "P0");
      assert.deepEqual(ids(others), ["assigned"]);
      assert.ok(others[0].score > focus.score);
    }
  }
  assert.equal(pickTodayFocus(excluded, viewer).focus, null);
  assert.deepEqual(goals, before);
});

const ranked = Array.from({ length: 7 }, (_, i) => ({ ...goal, id: String(i), title: "目标" + i, importanceManual: 95 - i * 5 }));

test("pinning outside the first five preserves the next four in priority order without duplicating the focus", () => {
  const goals = [...ranked].reverse();
  const { focus, others, count } = pickTodayFocus(goals, viewer, { pinnedId: "6" });
  assert.equal(count, 7);
  assert.equal(focus.id, "6");
  assert.deepEqual(ids(others), ["0", "1", "2", "3"]);
  assert.deepEqual(ids(pickTodayFocus(goals, viewer, { pinnedId: "1" }).others), ["0", "2", "3", "4"]);
  assert.equal(pickTodayFocus(goals, viewer).focus.id, "0");
});

test("instance-day overlap is half-open, sorted by start, and returns only a count for other owners even for admins", () => {
  const start = Date.parse("2026-12-15T00:00+08:00");
  const end = Date.parse("2026-12-16T00:00+08:00");
  const other = { ...block, ownerId: "b", title: "不可透露", goalId: "secret" };
  const blocks = [
    { ...block, id: "late", startMs: end - 1, endMs: end + 1 },
    { ...block, id: "tomorrow", startMs: end, endMs: end + 1 },
    { ...block, id: "early", startMs: start - 1, endMs: start + 1, timezone: "UTC" },
    { ...block, id: "yesterday", startMs: start - 1, endMs: start },
    { ...block, id: "empty", endMs: block.startMs },
    { ...block, id: "invalid", startMs: null },
    { ...block, id: "done", state: "done" },
    { ...block, id: "cancelled", state: "cancelled", startMs: start, endMs: start + 1 },
    other, { ...other, state: "cancelled" }, { ...other, state: "done" }, { ...other, startMs: end, endMs: end + 1 },
  ];
  for (const role of ["member", "admin"]) {
    const result = todayBlocks(blocks, { ...viewer, role }, today, tz);
    assert.deepEqual(ids(result.mine), ["early", "cancelled", "done", "late"]);
    assert.equal(result.busyCount, 2);
    assert.doesNotMatch(JSON.stringify(result), /不可透露|secret/);
  }
  assert.equal(blocks[0].id, "late");
});

test("date-only and timed all-day blocks use local calendar boundaries on short and long days", () => {
  const zone = "America/Los_Angeles";
  const allDay = { ownerId: "a", allDay: true, state: "planned" };
  for (const [date, start, hours] of [["2026-03-08", "2026-03-08T08:00Z", 23], ["2026-11-01", "2026-11-01T07:00Z", 25]]) {
    const startMs = Date.parse(start);
    const endMs = startMs + hours * 3600000;
    const { mine, busyCount } = todayBlocks([
      { ...allDay, id: "dates", allDayStart: date, allDayEnd: date },
      { ...allDay, id: "ms", startMs, endMs },
      { ...allDay, id: "span", date: "2026-03-07", endDate: date, startMs: null, endMs: null },
      { ...allDay, id: "other", ownerId: "b", date },
      { ...allDay, id: "past", allDayStart: "2026-03-07" },
      { ...block, id: "next", startMs: endMs, endMs: endMs + 1 },
      { ...block, id: "last", startMs: endMs - 1, endMs },
    ], viewer, date, zone);
    assert.deepEqual(ids(mine), ["span", "dates", "ms", "last"]);
    assert.deepEqual([mine[1].startMs, mine[1].endMs], [startMs, endMs]);
    assert.equal(busyCount, 1);
  }
});

test("due reviews use the effective date and edit permissions, oldest first", () => {
  const projects = [
    project, { ...project, id: "shared", ownerId: "b" }, { ...project, id: "future", nextReview: "2026-12-16" },
    { ...project, id: "advanced" }, { ...project, id: "early", nextReview: "2026-12-10" },
    { ...project, id: "from-review", nextReview: null }, { ...project, id: "none", nextReview: null },
  ];
  const reviews = [
    { projectId: "advanced", reviewedAt: 2, nextReview: "2026-12-20" },
    { projectId: "advanced", reviewedAt: 1, nextReview: "2026-12-10" },
    { projectId: "from-review", reviewedAt: 1, nextReview: "2026-12-12" },
    { projectId: "future", reviewedAt: 1, nextReview: "2026-12-10" },
  ];
  const due = (actor) => dueReviews(projects, reviews, actor, today);
  assert.deepEqual(ids(due(viewer)), ["early", "from-review", "p"]);
  assert.equal(due(viewer)[1].nextReview, "2026-12-12");
  assert.deepEqual(ids(due({ role: "project_admin", userId: "lead", adminProjectIds: ["shared"] })), ["shared"]);
  assert.deepEqual(due({ ...viewer, role: "guest" }), []);
});

// A sealed fake rejects writes to markup properties.
const document = {
  createElement(tag) {
    const children = [];
    let text = "";
    return Object.seal({
      tag, children, className: "", title: "", type: "", value: "", disabled: false, onclick: null, onchange: null,
      setAttribute() {}, append(...nodes) { children.push(...nodes); },
      set textContent(value) { text = String(value); children.length = 0; },
      get textContent() { return text + children.map((n) => n.textContent).join(""); },
    });
  },
};
const all = (el) => [el, ...el.children.flatMap(all)];
const byTag = (el, tag) => all(el).filter((n) => n.tag === tag);
const button = (el, label) => byTag(el, "button").find((b) => b.textContent === label);
const view = (options) => createTodayView(document, { viewer, today, tz, goals: [], blocks: [], projects: [], reviews: [], ...options });

test("empty sections give clear guidance and a button to open the workbench", () => {
  let opened = false;
  const page = view({ onWorkbench: () => { opened = true; } });
  assert.match(page.textContent, /12月15日 周二.*目标 0 · 计划 0 · 待复盘 0/);
  assert.match(page.textContent, /今天还没有目标。可以从目标看板把一个目标放进「今日」。/);
  assert.match(page.textContent, /今日安排.*今天还没有安排。.*待复盘.*没有待复盘的项目/);
  button(page, "打开工作台").onclick();
  assert.ok(opened);
});

test("the five goal rows have a device-only pin, a picker for remaining goals, and a reversible choice", () => {
  const pins = [];
  const options = { goals: ranked, onPin: (id) => pins.push(id) };
  const page = view(options);
  assert.match(page.textContent, /目标 7/);
  assert.equal(byTag(page, "li").length, 5);
  const pin = button(page, "设为焦点");
  assert.match(pin.title, /本设备.*今天/);
  pin.onclick();
  const [select] = byTag(page, "select");
  assert.deepEqual(byTag(select, "option").map((o) => o.value), ["", "5", "6"]);
  select.value = "6";
  select.onchange();
  const pinned = view({ ...options, pinnedId: "6" });
  assert.match(byTag(pinned, "li")[0].textContent, /目标6.*取消固定/);
  button(pinned, "取消固定").onclick();
  assert.deepEqual(pins, ["1", "6", null]);
});

test("today renders literal titles, localized times and states, and fires only the chosen row's actions", async () => {
  const unsafe = "<img src=x onerror=alert(1)>";
  const calls = [];
  const page = view({
    goals: [{ ...goal, title: unsafe }], projects: [{ ...project, title: unsafe }],
    blocks: [
      { ...block, title: unsafe, occurrenceKey: "repeat" },
      { ...block, id: "d", title: "外出", state: "done", allDay: true },
      { ...block, id: "c", title: "晚会", state: "cancelled" },
      { ...block, ownerId: "b", title: "不可透露" },
    ],
    onSchedule: (g) => calls.push(g.id), onRecord: (p) => calls.push(p.id),
    onComplete: (b) => calls.push("done-" + b.id), onCancel: (b) => calls.push("cancel-" + b.id),
  });
  assert.equal(byTag(page, "img").length, 0);
  assert.equal(page.textContent.split(unsafe).length, 4);
  assert.match(page.textContent, /P0 · 重要且紧急.*09:00–10:00 · 计划 · ↻ 重复.*全天 · 已完成.*已取消/);
  assert.match(page.textContent, /其他成员今天有 1 段忙碌/);
  assert.doesNotMatch(page.textContent, /不可透露/);
  assert.equal(byTag(page, "s")[0].textContent, "晚会");
  assert.deepEqual(byTag(page, "button").map((b) => b.textContent), ["找空档", "安排…", "完成", "取消", "记录复盘"]);
  button(page, "安排…").onclick();
  button(page, "记录复盘").onclick();
  await Promise.all([button(page, "完成").onclick(), button(page, "取消").onclick()]);
  await button(page, "取消").onclick();
  assert.deepEqual(calls, ["g", "p", "done-b", "cancel-b"]);
});

test("guest and partial-upgrade views have no unavailable write buttons", () => {
  const guest = view({ viewer: { ...viewer, role: "guest" }, goals: [goal], projects: [project], blocks: [block] });
  assert.equal(byTag(guest, "button").length, 0);
  const old = view({ projects: [project], canRecordReviews: false, seriesAvailable: false, blocks: [{ ...block, occurrenceKey: "r" }] });
  assert.match(old.textContent, /升级数据表/);
  assert.doesNotMatch(old.textContent, /完成|取消/);
  assert.equal(button(old, "记录复盘"), undefined);
});
