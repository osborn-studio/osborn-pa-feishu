import { test } from "node:test";
import assert from "node:assert/strict";
import { createMemoryPort } from "../src/memory-port.js";
import { cancelBlock, completeBlock, reconcile, rescheduleBlock } from "../src/commands.js";
import { createSeries, generateSeriesWindow, editOccurrence, cancelOccurrence } from "../src/series-run.js";
import { addDays, wallToInstant } from "../src/time.js";

const today = "2026-11-02";
const day = (i) => addDays(today, i);
const instant = (i, time) => wallToInstant(`${day(i)}T${time}`);
const owner = { userId: "owner", role: "member" };
const admin = { userId: "admin", role: "admin" };
const seed = { goals: [{ id: "goal", title: "复盘", ownerId: owner.userId }] };
const input = {
  goalId: "goal", operationKey: "schedule", today, frequency: "daily", timezone: "Asia/Shanghai",
  startLocal: `${today}T09:00`, durationMinutes: 45, endMode: "rolling",
};
async function scheduled(options = {}) {
  const port = createMemoryPort(seed);
  const receipt = await createSeries(port, owner, { ...input, ...options });
  assert.equal(receipt.status, "committed");
  return { port, blocks: await port.listTimeBlocks(), series: (await port.listSeries())[0], receipt };
}
const action = (b, operationKey, scope = "this") => ({
  blockId: b.id, expectedRevision: b.revision, expected: b, operationKey, scope, today,
});

test("a daily schedule generates 56 days once, never writes on the same day, then appends one day", async () => {
  const { port, series, blocks, receipt } = await scheduled();
  assert.equal(receipt.created, 56);
  assert.equal(blocks.length, 56);
  assert.equal(series.generatedUntil, day(55));
  assert.equal(series.generation, 1);
  for (const [i, b] of blocks.entries()) {
    const key = `${series.seriesId}#g1@${day(i)}`;
    assert.equal(b.occurrenceKey, key);
    assert.equal(b.operationKey, `occ:${key}`);
    assert.equal(b.seriesId, series.id);
    assert.equal(b.title, "复盘");
    assert.equal(b.goalId, "goal");
    assert.equal(b.ownerId, owner.userId);
    assert.equal(b.startMs, instant(i, "09:00"));
    assert.equal(b.endMs, instant(i, "09:45"));
    assert.equal(b.state, "planned");
    assert.equal(b.source, "generator");
  }
  const writes = port.log.length;
  assert.equal((await createSeries(port, owner, input)).status, "duplicate");
  assert.equal((await generateSeriesWindow(port, owner, today)).created, 0);
  assert.equal(port.log.length, writes);
  assert.equal((await generateSeriesWindow(port, owner, day(1))).created, 1);
  assert.equal((await port.listTimeBlocks()).at(-1).startMs, instant(56, "09:00"));
  assert.equal((await port.listSeries())[0].generatedUntil, day(56));
});

test("cancelled keys never come back, including on later opens and after reload", async () => {
  const { port, blocks } = await scheduled();
  const { block } = await cancelOccurrence(port, owner, action(blocks[10], "cancel"));
  assert.equal(block.recurrenceException, "cancelled");
  assert.equal(block.state, "cancelled");
  const reopened = createMemoryPort(port.snapshot());
  for (const i of [0, 1, 8, 11]) {
    await generateSeriesWindow(reopened, owner, day(i));
    assert.deepEqual((await reopened.listTimeBlocks()).filter((b) => b.occurrenceKey === block.occurrenceKey), [block]);
  }
});

test("manual tombstones without times or exception flags also reserve their keys", async () => {
  const { series } = await scheduled();
  const port = createMemoryPort({ series: [series], timeBlocks: [
    { id: "removed", occurrenceKey: `${series.seriesId}#g1@${today}`, state: "cancelled" },
  ] });
  assert.equal((await generateSeriesWindow(port, owner, today)).created, 55);
  assert.equal(port.snapshot().timeBlocks.length, 56);
});

test("drag and this-only edit keep the original key and actual day, including across midnight", async () => {
  const { port, blocks } = await scheduled();
  const { block } = await rescheduleBlock(port, owner, {
    ...action(blocks[3], "drag"), startMs: instant(5, "10:00"), endMs: instant(5, "10:45"),
  });
  assert.equal(block.occurrenceKey, blocks[3].occurrenceKey);
  assert.equal(block.recurrenceException, "moved");
  const edited = await editOccurrence(port, owner, {
    ...action(block, "edit"), changes: { startTime: "23:45", durationMinutes: 60, title: "单独安排" },
  });
  assert.equal(edited.block.title, "单独安排");
  assert.equal(edited.block.endMs, instant(6, "00:45"));
  assert.equal(edited.block.occurrenceKey, block.occurrenceKey);
  assert.equal(edited.block.recurrenceException, "moved");
  assert.equal((await generateSeriesWindow(port, owner, today)).created, 0);
  assert.equal((await port.listSeries())[0].title, "复盘");
  assert.deepEqual(await port.getTimeBlock(blocks[5].id), blocks[5]);
});

test("following retires at the original date, carries exceptions, skips done dates and cancels superseded rows", async () => {
  const { port, blocks, series } = await scheduled();
  const { block: moved } = await rescheduleBlock(port, owner, {
    ...action(blocks[14], "move"), startMs: instant(12, "15:00"), endMs: instant(12, "16:00"),
  });
  await cancelBlock(port, owner, action(blocks[17], "cancel"));
  const { block: done } = await completeBlock(port, owner, action(blocks[20], "done"));
  const edit = { ...action(moved, "split", "following"), changes: { startTime: "11:00", durationMinutes: 30, title: "新复盘" } };
  const r = await editOccurrence(port, owner, edit);
  assert.equal(r.status, "committed");
  const [old, next] = await port.listSeries();
  assert.equal(old.retiredFrom, day(14));
  assert.equal(next.seriesId, series.seriesId);
  assert.equal(next.generation, 2);
  assert.equal(next.operationKey, `split:${series.seriesId}:2`);
  assert.equal(next.supersedes, moved.occurrenceKey);
  assert.equal(next.startLocal, `${day(14)}T11:00`);
  assert.equal(next.generatedUntil, day(55));
  const reopened = createMemoryPort(port.snapshot());
  assert.equal((await generateSeriesWindow(reopened, owner, today)).created, 0);
  assert.equal(reopened.log.length, 0);
  assert.deepEqual(await reopened.getTimeBlock(done.id), done);
  const all = await reopened.listTimeBlocks();
  const oldRows = all.filter((b) => b.seriesId === old.id);
  assert.equal(oldRows.length, 56);
  assert.deepEqual(oldRows.slice(0, 14), blocks.slice(0, 14));
  assert.ok(oldRows.slice(14).every((b) => b.id === done.id || b.state === "cancelled"));
  const occurrence = (i) => all.find((b) => b.occurrenceKey === `${next.seriesId}#g2@${day(i)}`);
  assert.equal(occurrence(14).startMs, moved.startMs);
  assert.equal(occurrence(14).recurrenceException, "moved");
  assert.equal(occurrence(15).endMs, instant(15, "11:30"));
  assert.equal(occurrence(15).title, next.title);
  assert.equal(occurrence(15).seriesId, next.id);
  assert.equal(occurrence(17).state, "cancelled");
  assert.equal(occurrence(17).recurrenceException, "cancelled");
  assert.equal(occurrence(20), undefined);
  assert.equal((await editOccurrence(reopened, owner, edit)).status, "duplicate");
  assert.equal(reopened.log.length, 0);
});

test("all starts today without shifting the weekday, creating earlier dates or touching history", async () => {
  const { port, blocks } = await scheduled({ frequency: "weekly", endMode: "date", until: day(28) });
  const { block: done } = await completeBlock(port, owner, action(blocks[2], "done"));
  const r = await editOccurrence(port, admin, {
    ...action(blocks[3], "all", "all"), today: day(3), changes: { title: "每周" },
  });
  assert.equal(r.status, "committed");
  const [old, next] = await port.listSeries();
  assert.equal(old.retiredFrom, day(3));
  assert.equal(next.ownerId, owner.userId);
  assert.deepEqual(await port.getTimeBlock(blocks[0].id), blocks[0]);
  assert.deepEqual(await port.getTimeBlock(done.id), done);
  const planned = (await port.listTimeBlocks()).filter((b) => b.seriesId === next.id && b.state === "planned");
  assert.deepEqual(planned.map((b) => b.startMs), [7, 21, 28].map((i) => instant(i, "09:00")));
  assert.ok(planned.every((b) => b.title === "每周"));
});

test("cancel this, following and all preserve history and completed rows and never delete records", async () => {
  for (const scope of ["this", "following", "all"]) {
    const { port, blocks } = await scheduled({ endMode: "date", until: day(10) });
    const { block: done } = await completeBlock(port, owner, action(blocks[7], "done"));
    const r = await cancelOccurrence(port, owner, { ...action(blocks[5], "stop", scope), today: day(2) });
    assert.equal(r.status, "committed");
    const cutoff = scope === "all" ? 2 : 5;
    const [series] = await port.listSeries();
    assert.equal(series.retiredFrom, scope === "this" ? null : day(cutoff));
    assert.equal((await generateSeriesWindow(port, owner, day(3))).created, 0);
    const all = await port.listTimeBlocks();
    assert.equal(all.length, blocks.length);
    for (const [i, b] of all.entries()) {
      if (i === 7) assert.deepEqual(b, done);
      else if (scope === "this" ? i === 5 : i >= cutoff) {
        assert.equal(b.state, "cancelled");
        assert.equal(b.recurrenceException, "cancelled");
      } else assert.deepEqual(b, blocks[i]);
    }
  }
});

test("following and all cancel every planned copy even when the canonical copy is done", async () => {
  const { series, blocks: [first, second, third] } = await scheduled({ endMode: "date", until: day(2) });
  const done = { ...second, state: "done" };
  const operationOnly = { ...third, occurrenceKey: "" };
  for (const scope of ["following", "all"]) {
    const port = createMemoryPort({ series: [series], timeBlocks: [
      { ...first, id: "z1" }, first, done, { ...second, id: "z2" },
      operationOnly, { ...operationOnly, id: "z3" },
    ] });
    assert.equal((await cancelOccurrence(port, owner, action(first, "stop", scope))).status, "committed");
    for (const id of [first.id, "z1", "z2", third.id, "z3"]) {
      const block = await port.getTimeBlock(id);
      assert.equal(block.state, "cancelled");
      assert.equal(block.recurrenceException, "cancelled");
    }
    assert.deepEqual(await port.getTimeBlock(done.id), done);
  }
});

test("a split supersedes both copies and carries only the lowest id's move", async () => {
  const { series, blocks: [block] } = await scheduled({ endMode: "date", until: today });
  const moved = { ...block, recurrenceException: "moved", startMs: instant(0, "13:00"), endMs: instant(0, "14:00") };
  const port = createMemoryPort({ series: [series], timeBlocks: [{ ...block, id: "z" }, moved] });
  const edit = { ...action(moved, "split", "following"), changes: { startTime: "10:00" } };
  assert.equal((await editOccurrence(port, owner, edit)).status, "committed");
  const rows = port.snapshot().timeBlocks;
  assert.deepEqual(rows.filter((b) => b.seriesId === series.id).map((b) => b.state), ["cancelled", "cancelled"]);
  assert.deepEqual(rows.filter((b) => b.state === "planned").map((b) => b.startMs), [moved.startMs]);
});

test("window recovery takes the predecessor exception from the lowest record id", async () => {
  const { series, blocks: [block] } = await scheduled({ endMode: "date", until: today });
  const next = { ...series, id: "next", generation: 2, supersedes: block.occurrenceKey };
  const port = createMemoryPort({ series: [next], timeBlocks: [
    { ...block, id: "z", state: "cancelled" },
    { ...block, state: "cancelled", recurrenceException: "cancelled" },
  ] });
  await generateSeriesWindow(port, owner, today);
  const recovered = port.snapshot().timeBlocks.find((b) => b.seriesId === next.id);
  assert.equal(recovered.state, "cancelled");
  assert.equal(recovered.recurrenceException, "cancelled");
});

test("only owners and admins can generate or act, and a series edit also checks the block owner", async () => {
  const { port, blocks } = await scheduled();
  const writes = port.log.length;
  for (const viewer of [{ ...owner, role: "guest" }, { ...owner, registered: false }, { ...owner, userId: "other" }]) {
    assert.equal((await createSeries(port, viewer, { ...input, operationKey: "unauthorized" })).reason, "forbidden");
    assert.equal((await generateSeriesWindow(port, viewer, day(1))).created, 0);
    for (const scope of ["this", "following", "all"]) {
      const args = action(blocks[1], "denied", scope);
      assert.equal((await editOccurrence(port, viewer, { ...args, changes: { title: "修改" } })).reason, "forbidden");
      assert.equal((await cancelOccurrence(port, viewer, args)).reason, "forbidden");
    }
  }
  assert.equal(port.log.length, writes);
  const snapshot = port.snapshot();
  snapshot.series[0].ownerId = "other";
  const other = createMemoryPort(snapshot);
  assert.equal((await cancelOccurrence(other, owner, action(blocks[1], "stop", "all"))).reason, "forbidden");
  assert.equal(other.log.length, 0);
  assert.equal((await generateSeriesWindow(port, admin, day(1))).created, 1);
  assert.equal((await port.listTimeBlocks()).at(-1).ownerId, owner.userId);
});

test("stale edits, invalid changes and ambiguous exceptions stop before retirement", async () => {
  const { port, blocks } = await scheduled();
  await cancelBlock(port, owner, action(blocks[10], "exception"));
  const args = action(blocks[2], "split", "following");
  const writes = port.log.length;
  for (const changes of [{ durationMinutes: 0 }, { startTime: "24:00" }, { title: " " }]) {
    assert.equal((await editOccurrence(port, owner, { ...args, changes })).status, "rejected");
  }
  assert.equal((await cancelOccurrence(port, owner, { ...args, expectedRevision: 0 })).status, "conflict");
  const r = await editOccurrence(port, owner, { ...args, changes: { frequency: "weekly" } });
  assert.equal(r.status, "conflict");
  assert.equal(r.conflicts[0].occurrenceKey, blocks[10].occurrenceKey);
  assert.equal(port.log.length, writes);
});

test("invalid schedules do not write, and a lost create can be reconciled and resumed once", async () => {
  const port = createMemoryPort(seed);
  for (const patch of [{ startLocal: "2026-11-31T09:00" }, { frequency: "yearly" }, { timezone: "unknown" },
    { durationMinutes: -10 }, { endMode: "date", until: day(-1) }, { endMode: "never" }]) {
    assert.equal((await createSeries(port, owner, { ...input, ...patch })).status, "rejected");
  }
  assert.equal(port.log.length, 0);
  port.faults.loseNextResponse = true;
  assert.equal((await createSeries(port, owner, input)).status, "unknown");
  assert.equal((await reconcile(port, input.operationKey)).series.ownerId, owner.userId);
  assert.equal((await createSeries(port, owner, input)).created, 56);
  assert.equal((await port.listSeries()).length, 1);
});

test("a title-only edit leaves the time available for a later series reschedule", async () => {
  const { port, blocks } = await scheduled();
  const { block } = await editOccurrence(port, owner, { ...action(blocks[5], "title"), changes: { title: "临时名称" } });
  assert.equal(block.title, "临时名称");
  assert.equal(block.recurrenceException, blocks[5].recurrenceException);
  assert.equal(block.startMs, blocks[5].startMs);
  assert.equal((await port.listSeries())[0].title, "复盘");
});

test("a failed exception transfer cannot resurrect a cancellation or lose a move on the next open", async () => {
  const { port, blocks } = await scheduled({ endMode: "date", until: day(9) });
  await cancelBlock(port, owner, action(blocks[4], "cancel"));
  await rescheduleBlock(port, owner, { ...action(blocks[5], "move"), startMs: instant(7, "13:00"), endMs: instant(7, "14:00") });
  const interrupted = {
    ...port,
    async createTimeBlockOnce(key, row) {
      port.faults.failNextBeforeCommit = true;
      return port.createTimeBlockOnce(key, row);
    },
  };
  const edit = { ...action(blocks[2], "split", "following"), changes: { startTime: "10:00" } };
  assert.equal((await editOccurrence(interrupted, owner, edit)).status, "unknown");
  const reopened = createMemoryPort(port.snapshot());
  await generateSeriesWindow(reopened, owner, day(1));
  const planned = (await reopened.listTimeBlocks()).filter((b) => b.state === "planned");
  assert.equal(planned.length, 9);
  assert.ok(!planned.some((b) => b.occurrenceKey.endsWith(day(4))));
  const moved = planned.find((b) => b.occurrenceKey.endsWith(day(5)));
  assert.equal(moved.startMs, instant(7, "13:00"));
  assert.equal(moved.recurrenceException, "moved");
});

test("all after a future split also stops the earlier generation from today", async () => {
  const { port, blocks } = await scheduled();
  await editOccurrence(port, owner, { ...action(blocks[12], "split", "following"), changes: { startTime: "13:00" } });
  const later = (await port.listTimeBlocks()).find((b) => b.startMs === instant(14, "13:00"));
  const r = await cancelOccurrence(port, owner, { ...action(later, "stop", "all"), today: day(2) });
  assert.equal(r.status, "committed");
  await generateSeriesWindow(port, owner, day(3));
  assert.deepEqual((await port.listTimeBlocks()).filter((b) => b.state === "planned"), blocks.slice(0, 2));
});

test("a stopped series stays stopped after a time edit to the remaining dates", async () => {
  const { port, blocks } = await scheduled();
  await cancelOccurrence(port, owner, action(blocks[7], "stop", "following"));
  const edit = { ...action(blocks[4], "rename", "all"), changes: { startTime: "12:00" } };
  assert.equal((await editOccurrence(port, owner, edit)).status, "committed");
  await generateSeriesWindow(port, owner, day(8));
  assert.equal((await port.listTimeBlocks()).filter((b) => b.state === "planned").length, 7);
});

test("the watermark is advisory and a failed write never stops the other series", async () => {
  const row = { ...input, ownerId: owner.userId, title: "复盘", generation: 1, endMode: "date", until: day(2) };
  const port = createMemoryPort({ series: [{ ...row, seriesId: "a", id: "first" }, { ...row, seriesId: "b", id: "second" }] });
  port.faults.failNextBeforeCommit = true;
  const unavailable = { ...port, updateSeriesIfRevision: async () => { throw new Error("unavailable"); } };
  assert.deepEqual(await generateSeriesWindow(unavailable, owner, today), { created: 3, failed: 1 });
  assert.ok((await port.listTimeBlocks()).every((b) => b.seriesId === "second"));
  assert.deepEqual(await generateSeriesWindow(port, owner, today), { created: 3, failed: 0 });
  const writes = port.log.length;
  await generateSeriesWindow(port, owner, today);
  assert.equal(port.log.length, writes);
  assert.equal((await port.listTimeBlocks()).length, 6);
});
