import { test } from "node:test";
import assert from "node:assert/strict";
import { createMemoryPort } from "../../rules/src/memory-port.js";
import { wallToInstant } from "../../rules/src/time.js";
import { scheduleFocus, suggestSlot } from "../src/focus-slot.js";

const date = "2026-12-17";
const tz = "Asia/Shanghai";
const at = (time) => wallToInstant(date + "T" + time, tz);
const actor = { userId: "a", role: "member" };
const goal = { id: "g", title: "提案", ownerId: "a", bucket: "today", status: "not_started", lastShiftDate: date };
const block = (start, end, extra) => ({
  ownerId: "a", state: "planned", startMs: at(start), endMs: at(end), ...extra,
});
const clock = () => at("09:40");
const input = {
  operationKey: "focus", goalId: goal.id, expected: goal, date, timezone: tz,
  startMs: at("11:00"), endMs: at("11:30"),
};
const pick = (rows, minutes = 30, now = clock()) => suggestSlot(rows, actor, { date, tz, minutes, now });
const setup = (timeBlocks = [], g = goal) => createMemoryPort({ goals: [g], timeBlocks: timeBlocks.map((b, i) => ({ id: "seed" + i, ...b })) });
const save = (port, changes) => scheduleFocus(port, actor, { ...input, ...changes }, clock);

test("finds the earliest full gap, even between irregular, nested and adjacent blocks", () => {
  const rows = [
    block("11:37", "12:01"), block("10:10", "10:15"), block("10:00", "11:00"),
    block("11:00", "11:07", { state: "done" }), block("11:00", "15:00", { state: "cancelled" }),
    block("07:00", "22:00", { ownerId: "b", title: "secret" }),
  ];
  const before = structuredClone(rows);
  const short = pick(rows);
  assert.deepEqual([short.startMs, short.endMs], [at("11:07"), at("11:37")]);
  assert.equal(pick(rows, 60).startMs, at("12:01"));
  assert.doesNotMatch(JSON.stringify(short), /secret/);
  assert.deepEqual(rows, before);
  assert.equal(pick([], 30, clock() + 1).startMs, at("09:41"));
  assert.equal(pick([], 30, at("05:00")).startMs, at("07:00"));
  assert.equal(pick([], 30, at("21:30")).endMs, at("22:00"));
  assert.equal(pick([], 30, at("21:30") + 1).reason, "slot_full");
});

test("overnight, date-only all-day and unreadable ranges cannot become free time", () => {
  const overnight = block("00:00", "10:11", { startMs: at("00:00") - 3600000 });
  assert.equal(pick([overnight]).startMs, at("10:11"));
  assert.equal(pick([{ allDay: true, ownerId: "a", allDayStart: "2026-12-16", allDayEnd: date }]).reason, "slot_full");
  assert.equal(pick([{ ownerId: "a" }]).reason, "slot_incomplete");
  assert.equal(pick([block("10:00", "10:00")]).reason, "slot_incomplete");
  assert.equal(pick([], 60, at("00:00") - 1).reason, "slot_day_changed");
  const zone = "America/Los_Angeles";
  for (const day of ["2026-03-08", "2026-11-01"]) {
    const now = wallToInstant(day + "T01:30", zone);
    assert.equal(suggestSlot([], actor, { tz: zone, date: day, now, minutes: 30 }).startMs, wallToInstant(day + "T07:00", zone));
  }
});

test("confirmation rechecks current personal goals, time, capacity and all physical rows", async () => {
  for (const change of [{ title: "changed" }, { status: "done" }, { bucket: "tomorrow" }, { ownerId: "other" }]) {
    const port = setup([], { ...goal, ...change });
    assert.equal((await save(port)).status, "rejected");
    assert.equal((await port.listTimeBlocks()).length, 0);
  }
  const port = setup();
  assert.equal((await scheduleFocus(port, { ...actor, readOnly: true }, input, clock)).reason, "forbidden");
  assert.equal((await scheduleFocus(port, actor, input, () => at("00:00") - 1)).reason, "slot_day_changed");
  assert.equal((await save(port, { startMs: at("09:00") })).reason, "slot_past");
  assert.equal((await save(port, { endMs: at("22:01") })).reason, "slot_outside");
  assert.equal((await save(port, { endMs: at("00:30") })).reason, "slot_outside");
  assert.equal((await save(setup([block("11:29", "11:40")]))).reason, "slot_taken");
  assert.equal((await save(setup([{ ownerId: "a" }]))).reason, "slot_incomplete");
  const full = Array.from({ length: 2000 }, (_, id) => ({ id: String(id), state: "cancelled" }));
  assert.equal((await save(setup(full))).reason, "slot_limit");
  for (const [message, reason] of [["permission denied", "slot_forbidden"], ["timeout", "read_failed"]]) {
    port.listTimeBlocks = async () => { throw Error(message); };
    assert.equal((await save(port)).reason, reason);
  }
  assert.equal(await port.findOperation(input.operationKey), null);
});

test("the new block links the goal, leaves it open and retries the same key after response loss", async () => {
  const port = setup([block("10:00", "11:00", { id: "existing" })]);
  const before = await port.getGoal("g");
  port.faults.loseNextResponse = true;
  assert.equal((await save(port)).status, "unknown");
  const result = await save(port);
  assert.equal(result.status, "duplicate");
  assert.equal(result.block.goalId, "g");
  assert.equal(result.block.ownerId, "a");
  assert.deepEqual(await port.getGoal("g"), before);
  assert.equal((await port.listTimeBlocks()).length, 2);
});

test("a racing insert withdraws only this new block through revision checks", async () => {
  const port = setup();
  const create = port.createTimeBlockOnce;
  port.createTimeBlockOnce = async (...args) => {
    await create("other", block("11:10", "12:00"));
    return create(...args);
  };
  assert.equal((await save(port)).reason, "slot_withdrawn");
  const [other, mine] = await port.listTimeBlocks();
  assert.deepEqual([other.state, mine.state, mine.revision], ["planned", "cancelled", 2]);
});

test("two physical rows with one operation key require review without cancelling the canonical row", async () => {
  const port = setup();
  const create = port.createTimeBlockOnce;
  port.createTimeBlockOnce = async (...args) => {
    const result = await create(...args);
    const list = port.listTimeBlocks;
    port.listTimeBlocks = async () => [...await list(), { ...result.block, id: "racing-copy" }];
    return result;
  };
  assert.equal((await save(port)).reason, "slot_review");
  assert.equal((await port.findOperation(input.operationKey)).block.state, "planned");
});

test("verification failures and concurrent manual edits never trigger a blind cancellation", async () => {
  for (const edit of [true, false]) {
    const port = setup();
    const list = port.listTimeBlocks;
    const create = port.createTimeBlockOnce;
    port.createTimeBlockOnce = async (...args) => {
      const result = await create(...args);
      if (edit) {
        await create("other", block("11:10", "12:00"));
        await port.updateTimeBlockIfRevision("edit", result.block.id, 1, { title: "changed" });
      } else port.listTimeBlocks = async () => { throw Error("timeout"); };
      return result;
    };
    assert.equal((await save(port)).reason, "slot_review");
    assert.equal((await list())[0].state, "planned");
  }
});
