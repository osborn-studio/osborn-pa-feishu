import { test } from "node:test";
import assert from "node:assert/strict";
import { createMemoryPort } from "../../rules/src/memory-port.js";
import { runPeriodShift } from "../../rules/src/period-shift-run.js";
import { wallToInstant } from "../../rules/src/time.js";
import { dayClose, moveToTomorrow, tomorrowRange } from "../src/day-close.js";
import { openDayClose } from "../src/day-close-view.js";
import { createBaseSdkPort } from "../src/base-sdk-port.js";
import { applyBaseSetup } from "../src/base-setup.js";
import { MANIFEST } from "../../schema/manifest.js";
import { emptyBase } from "./fake-base.js";

const today = "2026-12-31", tomorrow = "2027-01-01", tz = "Asia/Shanghai";
const at = (time, day = today) => wallToInstant(day + "T" + time, tz);
const viewer = { role: "member", userId: "me" };
const goal = { id: "goal", title: "报告", status: "in_progress", bucket: "today", ownerId: "me",
  revision: 1, lastShiftDate: "2026-12-30", dueDate: today };
const block = { id: "block", title: "撰写", ownerId: "me", state: "planned", revision: 1, goalId: goal.id,
  startMs: at("13:00"), endMs: at("13:45") };
const other = { ...block, id: "next", startMs: at("07:00", tomorrow), endMs: at("08:00", tomorrow) };
const model = (goals, blocks) => dayClose({ viewer: { ...viewer, role: "admin" }, goals, blocks, projects: [], today, tz });
const ids = (rows) => rows.map((r) => r.id);
const goalMove = { kind: "goal", expected: goal, today, operationKey: "move-goal" };
const blockMove = { kind: "block", expected: block, range: tomorrowRange(block, [], tomorrow, tz), today, operationKey: "move" };
const move = (port, input, actor = viewer) => moveToTomorrow(port, actor, input, () => at("18:00"));

test("done goals use current completion date independently of block state, period or first completion", () => {
  const completed = { ...goal, status: "done", bucket: "this_week", completedAt: at("23:59") };
  const m = model([goal, { ...completed, id: "yes" }, { ...completed, id: "no", completedAt: at("00:00", tomorrow) },
    { ...completed, id: "old", completedAt: undefined, firstCompletedAt: at("13:00") },
    { ...goal, id: "other", ownerId: "other" }, { ...goal, id: "archived", archived: true },
    { ...goal, id: "assigned", ownerId: "other", assigneeIds: ["me"] }, { ...goal, id: "next", bucket: "tomorrow" }],
  [{ ...block, state: "done" }, { ...block, id: "cancel", state: "cancelled", goalId: "assigned" },
    { ...block, id: "foreign", ownerId: "other" }, other]);
  assert.deepEqual(ids(m.doneGoals), ["yes"]);
  assert.deepEqual(ids(m.doneBlocks), ["block"]);
  assert.deepEqual(ids(m.pendingGoals), ["goal"]);
  assert.deepEqual(ids(m.unscheduled), ["assigned"]);
  assert.deepEqual(m.pendingBlocks, []);
  assert.deepEqual(ids(m.nextBlocks), ["next"]);
  assert.deepEqual(ids(m.nextGoals), ["next"]);
});

test("move goal alone, anchor once and shift exactly once on the next day", async () => {
  const port = createMemoryPort({ goals: [goal], timeBlocks: [block] });
  port.faults.loseNextResponse = true;
  assert.equal((await move(port, goalMove)).status, "committed");
  assert.equal((await move(port, goalMove)).status, "conflict");
  assert.deepEqual(await port.getGoal(goal.id), { ...goal, bucket: "tomorrow", lastShiftDate: today, revision: 2 });
  assert.deepEqual(await port.getTimeBlock(block.id), block);
  assert.equal((await runPeriodShift(port, viewer, today)).moved, 0);
  assert.equal((await runPeriodShift(port, viewer, tomorrow)).moved, 1);
  assert.equal((await runPeriodShift(port, viewer, tomorrow)).moved, 0);
  assert.equal(port.log.length, 2);
});

test("skip occupied and completed intervals, tolerate cancellations and other owners, reject stale slots", async () => {
  const cancelled = { ...other, state: "cancelled", id: "c" };
  const rows = [cancelled, { ...other, id: "foreign", ownerId: "other" }];
  assert.deepEqual(tomorrowRange(block, rows, tomorrow, tz), blockMove.range);
  const busy = { ...other, state: "done" };
  const port = createMemoryPort({ goals: [goal], timeBlocks: [block, busy] });
  assert.equal((await move(port, blockMove)).status, "conflict");
  assert.equal(port.log.length, 0);
  const range = tomorrowRange(block, [busy], tomorrow, tz);
  assert.deepEqual(range, { startMs: at("08:00", tomorrow), endMs: at("08:45", tomorrow) });
  port.faults.loseNextResponse = true;
  assert.equal((await move(port, { ...blockMove, range })).status, "committed");
  assert.deepEqual(await port.getTimeBlock(block.id), { ...block, ...range, revision: 2, lastOperationKey: blockMove.operationKey });
  assert.deepEqual(await port.getGoal(goal.id), goal);
  assert.equal((await move(port, { ...blockMove, range })).status, "conflict");
  assert.equal(port.log.length, 1);
  assert.equal(tomorrowRange(block, [{ ...busy, endMs: at("22:00", tomorrow) }], tomorrow, tz), null);
  assert.equal(tomorrowRange(block, [{ ...busy, endMs: null }], tomorrow, tz), null);
});

test("reject stale snapshots, prior completion, guest, different owner (even admin), and midnight", async () => {
  const port = createMemoryPort({ goals: [goal], timeBlocks: [block] });
  for (const input of [goalMove, blockMove]) {
    for (const actor of [{ ...viewer, readOnly: true }, { ...viewer, role: "guest" }, { userId: "them", role: "admin" }]) {
      assert.equal((await move(port, input, actor)).status, "rejected");
    }
    assert.equal((await moveToTomorrow(port, viewer, input, () => at("00:00", tomorrow))).status, "conflict");
    assert.equal((await move(port, { ...input, expected: { ...input.expected, title: "过期" } })).status, "conflict");
  }
  assert.equal((await move(port, { ...blockMove, expected: { ...block, goalId: "changed" } })).status, "conflict");
  const closed = createMemoryPort({ goals: [{ ...goal, status: "done" }], timeBlocks: [block] });
  for (const input of [goalMove, blockMove]) assert.equal((await move(closed, input)).status, "conflict");
  assert.equal(port.log.length + closed.log.length, 0);
});

test("late overlap after write is unconfirmed, never auto-cancel the original", async () => {
  const port = createMemoryPort({ goals: [goal], timeBlocks: [block] });
  const list = port.listTimeBlocks;
  port.listTimeBlocks = async (opts) => [...await list(opts), ...(port.log.length ? [other] : [])];
  assert.equal((await move(port, blockMove)).status, "unknown");
  assert.equal((await port.getTimeBlock(block.id)).state, "planned");
  assert.equal(port.log.length, 1);
});

test("keep is tab-local, scoped by instance, viewer and day, and reversible", () => {
  const saved = new Map();
  globalThis.sessionStorage = { getItem: (k) => saved.get(k), setItem: (k, v) => saved.set(k, v) };
  try {
    const open = (instance = "A", user = "me", date = today) => openDayClose(instance, user, date);
    open().toggle("goal:1");
    assert.equal(open().kept.size, 1);
    assert.equal(open("B").kept.size + open("A", "them").kept.size + open("A", "me", tomorrow).kept.size, 0);
    open().toggle("goal:1");
    assert.equal(open().kept.size, 0);
  } finally { delete globalThis.sessionStorage; }
});

test("date-only moves preserve local days across DST and mark just one repeated occurrence moved", async () => {
  const timezone = "America/Los_Angeles";
  const { base } = emptyBase();
  await applyBaseSetup(base, MANIFEST, { timezone });
  const port = createBaseSdkPort(base, { tz: timezone });
  const date = "2026-03-07";
  const { block: row } = await port.createTimeBlockOnce("source", {
    title: "全天", allDay: true, allDayStart: date, allDayEnd: date, ownerId: "me", occurrenceKey: "once",
  });
  const range = tomorrowRange(row, [row], "2026-03-08", timezone);
  assert.equal(range.endMs - range.startMs, 23 * 3600000);
  const r = await moveToTomorrow(port, viewer, { ...blockMove, today: date, expected: row, range },
    () => wallToInstant(date + "T17:00", timezone));
  assert.equal(r.status, "committed");
  const after = await port.getTimeBlock(row.id);
  assert.equal(after.allDayStart, "2026-03-08");
  assert.equal(after.allDayEnd, "2026-03-08");
  assert.equal(after.recurrenceException, "moved");
  assert.equal(after.occurrenceKey, row.occurrenceKey);
  assert.equal(after.operationKey, "source");
});
