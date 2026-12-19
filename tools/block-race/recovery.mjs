// Inject transport loss at the write boundary, never disable the host network.
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { setTimeout as delay } from "node:timers/promises";
import { guard, OutcomeUnknownError, reconcile } from "../../packages/rules/src/commands.js";
import { editBlock } from "../../packages/workbench/src/block-write.js";
import { createFixture } from "./synthetic-base.mjs";

if (process.argv.length !== 3 || process.argv[2] !== "--live-f0-test-a") {
  throw new Error("Requires explicit --live-f0-test-a");
}
const start = Date.parse("2026-12-15T09:00:00+08:00");
const hour = 3600000;
const seed = { startMs: start, endMs: start + hour, revision: 1, lastOperationKey: "" };
const tag = "race:" + randomUUID();
const fixture = await createFixture(seed, tag);
assert.deepEqual((await fixture.read()).block, seed);
const check = (step, actual, expected) => {
  console.log(JSON.stringify({ at: new Date(), step, actual, expected, pass: actual === expected }));
  assert.equal(actual, expected);
};

let saves = 0;
async function attempt(expected, operationKey, patch, fault) {
  const write = async (values) => {
    if (!values.revision) return fixture.write(values);
    if (fault === "disconnect") throw new OutcomeUnknownError("connection lost before save");
    await fixture.write(values);
    saves++;
    if (fault === "lost-response") throw new OutcomeUnknownError("connection lost after save");
  };
  const result = await guard(null, operationKey, () => editBlock(
    { coordinated: true, read: fixture.read, write },
    { expected, expectedRevision: expected.revision, operationKey, patch },
  ));
  return result.status ?? (result.conflict ? result.reason ?? "conflict" : result.duplicate ? "duplicate" : "committed");
}

const patch = { startMs: start + 2 * hour, endMs: start + 3 * hour };
const key = tag + "A";
const lookup = async () => {
  // Each read starts a fresh CLI process. No in-memory operation history.
  const port = { getTimeBlock: async () => (await fixture.read()).block };
  return (await reconcile(port, key, { blockId: tag, revision: 2, patch })).status;
};
check("disconnect before final write", await attempt(seed, key, patch, "disconnect"), "unknown");
const interrupted = await fixture.read();
assert.deepEqual(interrupted.block, seed);
check("lease active", await attempt(seed, tag + "B", patch), "block_busy");
const expires = Number(interrupted.lease.split(":")[0]);
assert.ok(Number.isSafeInteger(expires) && expires <= Date.now() + 30000);
await delay(Math.max(0, expires - Date.now() + 100));
check("save after expiry with lost response", await attempt(seed, key, patch, "lost-response"), "unknown");
check("reconcile after reconnect", await lookup(), "duplicate");
check("same-key retry", await attempt(seed, key, patch), "duplicate");
check("writes before subsequent edit", saves, 1);
const saved = await fixture.read();
assert.deepEqual(saved.block, { ...patch, revision: 2, lastOperationKey: key });
const next = { startMs: start + 6 * hour, endMs: start + 7 * hour };
check("subsequent edit", await attempt(saved.block, tag + "B", next), "committed");
check("reconcile replaced key", await lookup(), "unknown");
const final = await fixture.read();
assert.deepEqual(final.block, { ...next, revision: 3, lastOperationKey: tag + "B" });
check("lease and intent cleared", !final.lease && !final.intent, true);
check("total business writes", saves, 2);
