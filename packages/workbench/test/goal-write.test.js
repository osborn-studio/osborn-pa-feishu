import { test } from "node:test";
import assert from "node:assert/strict";
import { changeGoal, completionPreview } from "../../rules/src/goal-run.js";
import { MANIFEST } from "../../schema/manifest.js";
import { applyBaseSetup } from "../src/base-setup.js";
import { createBaseSdkPort, writeText } from "../src/base-sdk-port.js";
import { emptyBase } from "./fake-base.js";

const actor = { userId: "viewer", role: "member" };
const now = Date.parse("2026-12-17T00:15:00Z");

async function prepare() {
  const { base } = emptyBase();
  await applyBaseSetup(base, MANIFEST);
  const port = createBaseSdkPort(base);
  const { goals, timeBlocks, audit } = await port.loadSchema();
  for (const name of ["edit_intent", "edit_lease"]) {
    if (!timeBlocks.fields.has(name)) await timeBlocks.table.addField({ name, type: 1 });
  }
  const { goal } = await port.createGoalOnce("goal", { title: "合成目标", ownerId: actor.userId });
  const { block } = await port.createTimeBlockOnce("block", {
    title: "安排", goalId: goal.id, ownerId: actor.userId, startMs: now, endMs: now + 60000,
  });
  const planned = await completionPreview(port, actor, goal.id);
  const writer = createBaseSdkPort(base);
  const save = () => changeGoal(writer, actor, { expected: goal, action: "complete", planned, operationKey: "confirm", now });
  return { save, writer, goal, block, goals, audit, timeBlocks: (await writer.loadSchema()).timeBlocks };
}

test("an active lease prevents linked completion and a later fresh attempt keeps the creation key", async () => {
  const { save, writer, goal, block, timeBlocks, audit } = await prepare();
  const lease = timeBlocks.fields.get("edit_lease").id;
  await timeBlocks.table.setRecord(block.id, { fields: { [lease]: writeText(`${Date.now() + 30000}:other`) } });
  assert.equal((await save()).status, "conflict");
  assert.equal((await writer.getGoal(goal.id)).status, "not_started");
  assert.deepEqual(await writer.getTimeBlock(block.id), block);
  assert.equal(audit.table.records.size, 0);
  await timeBlocks.table.setRecord(block.id, { fields: { [lease]: null } });
  assert.equal((await save()).status, "committed");
  assert.equal((await writer.getTimeBlock(block.id)).operationKey, "block");
  assert.equal(audit.table.records.size, 2);
});

test("a direct goal edit without a version bump stops before touching its blocks", async () => {
  const { save, writer, goal, block, goals } = await prepare();
  await goals.table.setRecord(goal.id, { fields: { [goals.fields.get("first_completed_at").id]: now - 1000 } });
  assert.equal((await save()).status, "conflict");
  assert.equal((await writer.getGoal(goal.id)).firstCompletedAt, now - 1000);
  assert.deepEqual(await writer.getTimeBlock(block.id), block);
});

test("a relink during lease acquisition prevents a completion on the wrong goal", async () => {
  const { save, writer, goal, block, timeBlocks } = await prepare();
  const { table, fields } = timeBlocks;
  const set = table.setRecord;
  table.setRecord = async (id, data) => {
    await set(id, data);
    if (data.fields[fields.get("edit_intent").id]) await set(id, { fields: { [fields.get("goal").id]: null } });
  };
  assert.equal((await save()).status, "conflict");
  assert.equal((await writer.getGoal(goal.id)).status, "not_started");
  assert.deepEqual(await writer.getTimeBlock(block.id), { ...block, goalId: null });
});
