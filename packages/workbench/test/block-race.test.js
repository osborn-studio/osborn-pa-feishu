import { test } from "node:test";
import assert from "node:assert/strict";
import { MANIFEST } from "../../schema/manifest.js";
import { reconcile, rescheduleBlock } from "../../rules/src/commands.js";
import { createBaseSdkPort } from "../src/base-sdk-port.js";
import { applyBaseSetup } from "../src/base-setup.js";
import { emptyBase } from "./fake-base.js";

const hour = 3600000;
const start = Date.parse("2026-12-15T09:00:00+08:00");
const actor = { userId: "synthetic", role: "member" };

async function setup(profile = "F1") {
  const { base } = emptyBase();
  await applyBaseSetup(base, MANIFEST, { profile });
  const a = createBaseSdkPort(base);
  const b = createBaseSdkPort(base);
  const { block } = await a.createTimeBlockOnce("seed", {
    ownerId: actor.userId, title: "合成安排", startMs: start, endMs: start + hour,
  });
  const { timeBlocks: { table, fields } } = await a.loadSchema();
  const field = (name) => fields.get(name).id;
  const move = (port, operationKey, offset) => rescheduleBlock(port, actor, {
    blockId: block.id, expectedRevision: 1, expected: block, operationKey,
    startMs: start + offset * hour, endMs: start + (offset + 1) * hour,
  });
  return { a, b, table, block, field, move };
}

// B0-01: B has finished every pre-write check. A can finish before B lands.
test("two writers paused at the last setRecord cannot both confirm revision 2", async (t) => {
  const { a, b, table, block, field, move } = await setup();
  const set = table.setRecord;
  const paused = gate();
  const resume = gate();
  let writes = 0;
  table.setRecord = async (id, data) => {
    if (field("revision") in data.fields && ++writes === 1) {
      paused.resolve();
      await resume.promise;
    }
    return set(id, data);
  };
  const pending = move(b, "B", 4);
  let first;
  try {
    await Promise.race([paused.promise, pending.then(() => assert.fail("B did not reach the write"))]);
    first = await move(a, "A", 2);
  } finally { resume.resolve(); }
  const second = await pending;
  const stored = await a.getTimeBlock(block.id);
  t.diagnostic(JSON.stringify({ A: first.status, B: second.status, writes, revision: stored.revision, winner: stored.lastOperationKey }));
  assert.equal(first.status, "conflict");
  assert.equal(second.status, "committed");
  assert.equal(writes, 1);
  assert.deepEqual(stored, second.block);
});

function gate() {
  let resolve;
  const promise = new Promise((done) => { resolve = done; });
  return { resolve, promise };
}

test("simultaneous announcements elect one writer, including on same-browser F0", async () => {
  for (const profile of ["F1", "F0"]) {
    const { a, b, table, block, field, move } = await setup(profile);
    // Use the real SDK's point-read shape as well as the paginated fallback.
    table.getRecordById = async (id) => ({ fields: structuredClone(table.records.get(id)) });
    const pair = await Promise.all([move(a, "A", 2), move(b, "B", 4)]);
    assert.deepEqual(pair.map((r) => r.status).sort(), ["committed", "conflict"]);
    const winner = pair.find((r) => r.status === "committed");
    assert.deepEqual(await a.getTimeBlock(block.id), winner.block);
    assert.equal(winner.block.revision, 2);
    if (profile === "F1") assert.equal(table.records.get(block.id)[field("edit_lease")], null);
  }
});

test("a competing edit without a revision bump before the final check is preserved", async () => {
  const { a, table, block, field, move } = await setup();
  const set = table.setRecord;
  table.setRecord = async (id, data) => {
    await set(id, data);
    if (data.fields[field("edit_lease")]) await set(id, { fields: { [field("start_at")]: start - hour } });
  };
  const r = await move(a, "A", 2);
  assert.equal(r.status, "conflict");
  assert.equal(r.current.startMs, start - hour);
  assert.equal((await a.getTimeBlock(block.id)).revision, 1);
});

test("a crashed writer blocks changes only until its lease expires", async (t) => {
  const { a, table, block, field, move } = await setup();
  await table.setRecord(block.id, { fields: { [field("edit_lease")]: [{ text: `${start + 30000}:abandoned` }] } });
  let now = start;
  t.mock.method(Date, "now", () => now);
  assert.equal((await move(a, "A", 2)).reason, "block_busy");
  now += 30001;
  assert.equal((await move(a, "A", 2)).status, "committed");
});

test("a suspended writer loses its lease even if the claim still matches", async (t) => {
  const { a, table, block, field, move } = await setup();
  const set = table.setRecord;
  let now = start;
  t.mock.method(Date, "now", () => now);
  table.setRecord = async (id, data) => {
    await set(id, data);
    if (data.fields[field("edit_lease")]) now += 30001;
  };
  assert.equal((await move(a, "A", 2)).reason, "block_busy");
  assert.equal((await a.getTimeBlock(block.id)).revision, 1);
});

for (const [key, value] of [["revision", 3], ["end_at", start + 5 * hour]]) {
  test(`a matching operation key cannot confirm a different ${key} on read-back`, async () => {
    const { a, table, field, move } = await setup();
    const set = table.setRecord;
    table.setRecord = async (id, data) => {
      await set(id, data);
      if (field("revision") in data.fields) await set(id, { fields: { [field(key)]: value } });
    };
    assert.equal((await move(a, "A", 2)).reason, "block_changed");
    assert.equal((await move(a, "A", 2)).status, "conflict");
  });
}

test("a lost read-back stays unconfirmed after a later edit replaces the key", async () => {
  const { a, b, table, block, field, move } = await setup();
  let failRead = false;
  table.getRecordById = async (id) => {
    if (failRead) throw new Error("lost read-back");
    return { fields: table.records.get(id) };
  };
  const set = table.setRecord;
  table.setRecord = async (id, data) => {
    await set(id, data);
    if (field("revision") in data.fields) failRead = true;
  };
  const lost = await move(a, "A", 2);
  assert.equal(lost.status, "unknown");
  table.setRecord = set;
  failRead = false;
  assert.equal((await reconcile(b, "A", lost.blockCheck)).status, "duplicate");
  assert.equal((await move(b, "A", 4)).status, "conflict");
  await b.updateTimeBlockIfRevision("B", block.id, 2, { state: "done" });
  assert.equal((await reconcile(b, "A", lost.blockCheck)).status, "unknown");
});

test("upgrading an earlier F1 adds only the two coordination fields, preserving existing blocks", async () => {
  const { base } = emptyBase();
  const old = structuredClone(MANIFEST);
  const table = old.tables.find((t) => t.logical === "time_blocks");
  table.fields = table.fields.filter((field) => !field.logical.startsWith("edit_"));
  await applyBaseSetup(base, old);
  const port = createBaseSdkPort(base);
  const { block } = await port.createTimeBlockOnce("old", {
    title: "原安排", ownerId: actor.userId, startMs: start, endMs: start + hour,
  });
  const steps = [];
  await applyBaseSetup(base, MANIFEST, { onStep: (step) => steps.push(step.label) });
  assert.equal(steps.length, 2);
  assert.deepEqual(await createBaseSdkPort(base).getTimeBlock(block.id), block);
  await applyBaseSetup(base, MANIFEST, { onStep: () => assert.fail("already upgraded") });
});

test("a late intent between claim and read-back stops both clients without changing the block", async () => {
  const { a, b, table, field, block, move } = await setup();
  const set = table.setRecord;
  const beforeIntent = gate();
  const leaseWritten = gate();
  const intentWritten = gate();
  let firstIntent = true;
  table.setRecord = async (id, data) => {
    if (data.fields[field("edit_intent")] && firstIntent) {
      firstIntent = false;
      beforeIntent.resolve();
      await leaseWritten.promise;
      await set(id, data);
      intentWritten.resolve();
    } else {
      await set(id, data);
      if (data.fields[field("edit_lease")]) {
        leaseWritten.resolve();
        await intentWritten.promise;
      }
    }
  };
  const pending = move(a, "A", 2);
  await beforeIntent.promise;
  const results = await Promise.all([pending, move(b, "B", 4)]);
  assert.deepEqual(results.map((r) => r.status), ["conflict", "conflict"]);
  assert.deepEqual(await b.getTimeBlock(block.id), block);
});
