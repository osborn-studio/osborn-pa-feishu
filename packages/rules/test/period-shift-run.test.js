import { test } from "node:test";
import assert from "node:assert/strict";
import { createGoal } from "../src/commands.js";
import { createMemoryPort } from "../src/memory-port.js";
import { runPeriodShift } from "../src/period-shift-run.js";

const member = { userId: "me", role: "member", projectIds: ["shared"] };
const today = "2026-11-03"; // Tuesday
const goal = (id, extra) => ({
  id, ownerId: member.userId, bucket: "tomorrow", lastShiftDate: "2026-11-02", ...extra,
});
const empty = { moved: 0, anchored: 0, skippedConflict: 0, needsReview: [], failed: 0 };

test("an ordinary day moves tomorrow, anchors missing and unchanged dates, and a second run does no writes", async (t) => {
  const port = createMemoryPort({ goals: [
    goal("next", { revision: 7, urgencyManual: 81 }),
    goal("unknown", { lastShiftDate: null }),
    goal("week", { bucket: "this_week" }),
  ] });
  const before = await port.getGoal("next");
  assert.deepEqual(await runPeriodShift(port, member, today), { ...empty, moved: 1, anchored: 2 });
  const patch = { bucket: "today", lastShiftDate: today };
  assert.deepEqual(await port.getGoal("next"), { ...before, ...patch, revision: 8 });
  assert.deepEqual(port.log[0], { op: "updateGoal", operationKey: "shift:next:2026-11-03", id: "next", patch });
  assert.deepEqual((await port.listGoals()).map((g) => [g.bucket, g.lastShiftDate]), [
    ["today", today], ["tomorrow", today], ["this_week", today],
  ]);
  assert.equal(port.log.length, 3);
  const writes = t.mock.method(port, "updateGoalIfRevision");
  assert.deepEqual(await runPeriodShift(port, member, today), empty);
  assert.equal(writes.mock.callCount(), 0);
});

test("Friday to Monday catch-up applies the first of the month before Monday in a single write per goal", async () => {
  const port = createMemoryPort({ goals: ["this_month", "next_month", "this_week", "next_week"].map(
    (bucket) => goal(bucket, { bucket, lastShiftDate: "2026-10-30" }),
  ) });
  const result = await runPeriodShift(port, member, "2026-11-02");
  assert.deepEqual(result, { ...empty, moved: 4 });
  assert.deepEqual((await port.listGoals()).map((g) => [g.bucket, g.revision]), [
    ["today", 2], ["this_month", 2], ["today", 2], ["this_week", 2],
  ]);
});

test("a manual edit after planning wins and a conflict does not stop the next goal", async () => {
  const port = createMemoryPort({ goals: [goal("edited"), goal("other")] });
  const write = port.updateGoalIfRevision;
  port.updateGoalIfRevision = async (key, id, revision, patch, expected) => {
    if (id === "edited") await write("manual", id, 1, { bucket: "next_month" });
    return write(key, id, revision, patch, expected);
  };
  assert.deepEqual(await runPeriodShift(port, member, today), { ...empty, moved: 1, skippedConflict: 1 });
  assert.deepEqual(await port.getGoal("edited"), goal("edited", { bucket: "next_month", revision: 2 }));
  assert.equal((await port.getGoal("other")).bucket, "today");
});

test("completion or reassignment in the shared store wins even when the revision is unchanged", async () => {
  const saved = { goals: [goal("completed"), goal("reassigned", { ownerId: "other", assigneeIds: ["me"] })] };
  const port = createMemoryPort({}, { store: { load: () => saved, save: (s) => Object.assign(saved, s) } });
  const list = port.listGoals;
  port.listGoals = async () => {
    const snapshot = await list();
    saved.goals[0].status = "done";
    saved.goals[1].assigneeIds = ["other"];
    return snapshot;
  };
  assert.deepEqual(await runPeriodShift(port, member, today), { ...empty, skippedConflict: 2 });
  assert.equal(port.log.length, 0);
});

test("done, archived and read-only goals are untouched, including for guests and unregistered viewers", async () => {
  const port = createMemoryPort({ projects: [{ id: "shared" }], goals: [
    goal("done", { status: "done" }), goal("archived", { archived: true }),
    goal("visible", { ownerId: "other", projectId: "shared" }),
    goal("assigned", { ownerId: "other", assigneeIds: [member.userId] }),
  ] });
  const before = await port.listGoals();
  for (const viewer of [{ ...member, role: "guest" }, { ...member, registered: false }]) {
    assert.deepEqual(await runPeriodShift(port, viewer, today), empty);
  }
  assert.deepEqual(await runPeriodShift(port, member, today), { ...empty, moved: 1 });
  assert.deepEqual((await port.listGoals()).slice(0, 3), before.slice(0, 3));
  assert.deepEqual(port.log.map((r) => r.id), ["assigned"]);
});

test("a gap over 31 days keeps the original goal and reports it for review", async () => {
  const port = createMemoryPort({ goals: [
    goal("old", { lastShiftDate: "2026-10-02" }), goal("limit", { lastShiftDate: "2026-10-03" }),
  ] });
  const old = await port.getGoal("old");
  assert.deepEqual(await runPeriodShift(port, member, today), {
    ...empty, moved: 1, needsReview: [{ id: "old", lastShiftDate: "2026-10-02", gapDays: 32, reason: "catch_up_window_exceeded" }],
  });
  assert.deepEqual(await port.getGoal("old"), old);
});

test("two members planning the same shift share a key and only one counts the move", async () => {
  const port = createMemoryPort({ goals: [goal("shared")] });
  const results = await Promise.all([member, { userId: "admin", role: "admin" }].map(
    (actor) => runPeriodShift(port, actor, today),
  ));
  assert.deepEqual(results, [{ ...empty, moved: 1 }, empty]);
  assert.equal(port.log.length, 1);
});

test("one failed write does not prevent later shifts or a same-day retry of the missing shift", async () => {
  const port = createMemoryPort({ goals: [goal("one"), goal("two")] });
  port.faults.failNextBeforeCommit = true;
  assert.deepEqual(await runPeriodShift(port, member, today), { ...empty, failed: 1, moved: 1 });
  assert.equal((await port.getGoal("one")).bucket, "tomorrow");
  assert.deepEqual(await runPeriodShift(port, member, today), { ...empty, moved: 1 });
  assert.equal(port.log.length, 2);
});

test("new goals start on the instance date and reopening that day requires no anchor write", async (t) => {
  const tz = "America/Los_Angeles";
  t.mock.method(Date, "now", () => Date.parse("2026-11-04T03:00:00Z"));
  const port = createMemoryPort({}, { tz });
  const { goal: created } = await createGoal(port, member, { title: "整理记录", bucket: "tomorrow", operationKey: "new" });
  assert.equal(created.lastShiftDate, today);
  assert.deepEqual(await runPeriodShift(port, member, today, { tz }), empty);
  assert.deepEqual(port.log.map((r) => r.op), ["createGoal"]);
});
