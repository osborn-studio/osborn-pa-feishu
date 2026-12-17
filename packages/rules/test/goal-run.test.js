import { test } from "node:test";
import assert from "node:assert/strict";
import { createMemoryPort } from "../src/memory-port.js";
import { changeGoal, completeBlockAndCheckGoal, completionPreview } from "../src/goal-run.js";
import { scheduleGoal } from "../src/commands.js";
import { runPeriodShift } from "../src/period-shift-run.js";
import { createSeries, generateSeriesWindow } from "../src/series-run.js";

const now = Date.parse("2026-12-16T16:05:00Z");
const me = { userId: "me", role: "member" };
const goal = { id: "g", ownerId: "me", bucket: "inbox", status: "not_started", lastShiftDate: "2026-12-11" };
const block = (id, extra) => ({ id, goalId: "g", ownerId: "me", state: "planned", startMs: now, endMs: now + 60000, ...extra });
const fixture = (...rows) => createMemoryPort({ goals: [goal], timeBlocks: rows });
const change = async (port, action, overrides) => changeGoal(port, me, {
  expected: await port.getGoal("g"), planned: await completionPreview(port, me, "g"),
  operationKey: action, action, now, ...overrides,
});
async function finish(port, id) {
  const expected = await port.getTimeBlock(id);
  return completeBlockAndCheckGoal(port, me, { blockId: id, expectedRevision: expected.revision, expected, operationKey: "manual-" + id, now });
}

test("today anchors in the instance zone, skips same-day shifts and catches up only once tomorrow", async () => {
  const port = fixture();
  const expected = await port.getGoal("g");
  const moved = await change(port, "today");
  assert.equal(moved.goal.bucket, "today");
  assert.equal(moved.goal.lastShiftDate, "2026-12-17");
  assert.equal((await change(port, "today", { expected })).status, "duplicate");
  await runPeriodShift(port, me, "2026-12-17");
  assert.equal(port.log.length, 1);
  for (let i = 0; i < 2; i++) await runPeriodShift(port, me, "2026-12-18");
  assert.equal(port.log.length, 2);
  assert.equal(port.snapshot().auditEvents.length, 1);
});

test("cascade includes future blocks, preserves manual completion, cancellation and other goals across reopen", async () => {
  const port = fixture(block("one"), block("two", { startMs: now + 86400000, endMs: now + 90000000 }),
    block("cancel", { state: "cancelled" }), block("other", { goalId: "another" }));
  const result = await finish(port, "one");
  assert.equal(result.offerGoal, undefined);
  assert.equal((await port.getGoal("g")).status, "not_started");
  const before = port.snapshot().timeBlocks;
  const done = await change(port, "complete");
  assert.equal(done.linked, 1);
  assert.equal(done.goal.firstCompletedAt, now);
  assert.equal(done.goal.completedAt, now);
  assert.equal((await scheduleGoal(port, me, { goalId: "g", operationKey: "stale", startMs: now, endMs: now + 100 })).reason, "goal_done");
  const after = port.snapshot().timeBlocks;
  assert.deepEqual(after[0], before[0]);
  assert.deepEqual(after[1], { ...before[1], state: "done", revision: 2, lastOperationKey: "goal-complete:complete:two" });
  assert.deepEqual(after.slice(2), before.slice(2));
  const fresh = createMemoryPort(port.snapshot());
  const reopened = await change(fresh, "reopen", { now: now + 86400000 });
  assert.equal(reopened.goal.status, "in_progress");
  assert.equal(reopened.goal.lastShiftDate, "2026-12-18");
  assert.equal(reopened.goal.completedAt, null);
  assert.equal(reopened.goal.firstCompletedAt, now);
  assert.deepEqual(fresh.snapshot().timeBlocks, after);
  const again = await change(fresh, "complete", { operationKey: "again", now: now + 90000000 });
  assert.equal(again.goal.firstCompletedAt, now);
  assert.equal(again.goal.completedAt, now + 90000000);
  assert.deepEqual(fresh.snapshot().auditEvents.map((e) => e.action), ["complete", "complete_from_goal", "complete", "reopen", "complete"]);
});

test("last active block offers separate confirmation and cannot sweep in a newly scheduled block", async () => {
  const port = fixture(block("last"), block("cancel", { state: "cancelled" }));
  const { offerGoal } = await finish(port, "last");
  assert.deepEqual(offerGoal, await port.getGoal("g"));
  assert.equal(offerGoal.status, "not_started");
  await scheduleGoal(port, me, { goalId: "g", operationKey: "new", startMs: now, endMs: now + 100 });
  assert.equal((await change(port, "complete", { expected: offerGoal, planned: [] })).status, "conflict");
  assert.equal((await port.getGoal("g")).status, "not_started");
  assert.equal((await port.listTimeBlocks()).at(-1).state, "planned");
});

test("unauthorized actors and foreign plans fail before the first write", async () => {
  const port = fixture(block("mine"), block("theirs", { ownerId: "other" }));
  assert.equal(await completionPreview(port, me, "g"), null);
  assert.equal((await change(port, "complete")).reason, "linked_forbidden");
  for (const actor of [{ ...me, readOnly: true }, { ...me, role: "guest" }, { ...me, userId: "other" }]) {
    const result = await changeGoal(port, actor, { action: "today", expected: await port.getGoal("g"), operationKey: "move", now });
    assert.equal(result.reason, "forbidden");
  }
  assert.equal(port.log.length, 0);
});

test("a same-revision relink is rejected and interrupted cascades can resume without touching history", async () => {
  const port = fixture(block("one"), block("two"));
  const planned = await completionPreview(port, me, "g");
  const write = port.updateTimeBlockIfRevision;
  port.updateTimeBlockIfRevision = (...args) => args[1] === "two" ? { conflict: true } : write(...args);
  const partial = await change(port, "complete");
  assert.equal(partial.status, "conflict");
  assert.equal(partial.linked, 1);
  assert.equal((await port.getGoal("g")).status, "not_started");
  const fresh = createMemoryPort(port.snapshot());
  assert.equal((await change(fresh, "complete", { operationKey: "resume" })).linked, 1);
  assert.equal((await fresh.getTimeBlock("one")).revision, 2);
  const changed = fixture(block("one"), block("two", { goalId: "other" }));
  assert.equal((await change(changed, "complete", { planned })).status, "conflict");
  assert.equal(changed.log.length, 0);
});

test("read, response and audit failures never claim a full success or roll back confirmed work", async () => {
  const port = fixture(block("one"));
  const planned = await completionPreview(port, me, "g");
  port.faults.loseNextResponse = true;
  // Losing both response and read-back leaves a genuinely unknown outcome.
  const read = port.getTimeBlock;
  port.getTimeBlock = async (id) => {
    const row = await read(id);
    if (row.state === "done") throw Error("offline");
    return row;
  };
  assert.equal((await change(port, "complete", { planned })).status, "unknown");
  port.getTimeBlock = read;
  assert.equal((await port.getTimeBlock("one")).state, "done");
  assert.equal((await port.getGoal("g")).status, "not_started");
  port.appendAudit = async () => { throw Error("full"); };
  const confirmed = await change(port, "complete", { operationKey: "resume" });
  assert.equal(confirmed.status, "committed");
  assert.equal(confirmed.auditMissing, true);
  const failed = fixture(block("one"));
  failed.listTimeBlocks = async () => { throw Error("no access"); };
  const result = await finish(failed, "one");
  assert.equal(result.reason, "goal_check_failed");
  assert.equal(result.offerGoal, undefined);
  assert.equal(result.status, "committed");
});

test("generation pauses while done and resumes only for missing dates on reopen", async () => {
  const port = fixture();
  await createSeries(port, me, { goalId: "g", today: "2026-12-17", startLocal: "2026-12-17T09:00",
    frequency: "weekly", durationMinutes: 60, endMode: "rolling", operationKey: "repeat" });
  assert.equal((await change(port, "complete")).linked, 8);
  assert.equal((await generateSeriesWindow(port, me, "2026-12-24")).created, 0);
  await change(port, "reopen");
  assert.equal((await generateSeriesWindow(port, me, "2026-12-24")).created, 1);
  assert.equal((await port.listTimeBlocks()).filter((b) => b.state === "done").length, 8);
});

test("verified lost responses preserve both audit entries without replay", async () => {
  const port = fixture(block("one"));
  port.faults.loseNextResponse = true;
  const update = port.updateGoalIfRevision;
  port.updateGoalIfRevision = (...args) => {
    port.faults.loseNextResponse = true;
    return update(...args);
  };
  const result = await change(port, "complete");
  assert.equal(result.status, "committed");
  assert.equal(result.linked, 1);
  assert.equal(port.log.length, 2);
  assert.deepEqual(port.snapshot().auditEvents.map((e) => e.action), ["complete_from_goal", "complete"]);
});

test("reopening an imported goal keeps the only known completion time", async () => {
  const port = createMemoryPort({ goals: [{ ...goal, status: "done", completedAt: now - 1000 }] });
  const { goal: open } = await change(port, "reopen");
  assert.equal(open.firstCompletedAt, now - 1000);
  assert.equal(open.completedAt, null);
});
