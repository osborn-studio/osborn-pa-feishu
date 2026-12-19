// node tools/block-race/run.mjs [--live-f0-test-a]
// No network or CLI calls without the explicit synthetic-only switch.
import { Worker } from "node:worker_threads";
import { parseArgs } from "node:util";
import { randomUUID } from "node:crypto";

const { values } = parseArgs({ options: { "live-f0-test-a": { type: "boolean" } } });
const live = values["live-f0-test-a"];
const hour = 3600000;
const start = Date.parse("2026-12-15T09:00:00+08:00");

function simulated(block) {
  let row = { block };
  return {
    async read() { return structuredClone(row); },
    async write({ edit_intent, edit_lease, last_operation_key, ...patch }) {
      if (edit_intent !== undefined) row.intent = edit_intent;
      if (edit_lease !== undefined) row.lease = edit_lease;
      if (last_operation_key) row.block = { ...row.block, ...patch, lastOperationKey: last_operation_key };
    },
  };
}

async function round(mode) {
  const seed = { startMs: start, endMs: start + hour, revision: 1, lastOperationKey: "" };
  const tag = "race:" + randomUUID();
  const fixture = live ? await (await import("./synthetic-base.mjs")).createFixture(seed, tag) : simulated(seed);
  const { block: expected } = await fixture.read();
  if (Object.keys(seed).some((k) => expected[k] !== seed[k])) throw new Error("Fixture read-back failed");
  const clients = [];
  const events = [];
  const patches = { A: { startMs: start + 2 * hour, endMs: start + 3 * hour }, B: { startMs: start + 4 * hour, endMs: start + 5 * hour } };
  let writes = 0;
  const run = (name) => new Promise((resolve, reject) => {
    const client = new Worker(new URL("./writer.mjs", import.meta.url), {
      workerData: { expected, coordinated: mode !== "baseline", operationKey: tag + name, patch: patches[name] },
    });
    clients.push(client);
    client.on("error", reject);
    client.on("exit", () => reject(new Error("Writer exited before receipt")));
    client.on("message", async ({ values, status }) => {
      try {
        if (status) {
          events.push(name + ":" + status);
          resolve(status);
        } else if (!values) {
          const snapshot = await fixture.read();
          events.push(name + ":read@" + snapshot.block.revision);
          client.postMessage(snapshot);
        } else {
          if (values.revision) {
            // B0-01: keep B's final update in flight until A has a receipt.
            if (name === "B" && mode !== "natural") {
              events.push("B:paused");
              receipts.A = await run("A");
            }
            writes++;
          }
          events.push(name + ":" + (values.revision ? "save" : values.edit_intent ? "intent" : "lease"));
          await fixture.write(values);
          client.postMessage(null);
        }
      } catch (error) { reject(error); }
    });
  });
  const receipts = {};
  try {
    if (mode === "natural") [receipts.A, receipts.B] = await Promise.all([run("A"), run("B")]);
    else receipts.B = await run("B");
  } finally {
    await Promise.all(clients.map((client) => client.terminate()));
  }
  const { block } = await fixture.read();
  const winner = Object.keys(patches).find((name) => block.lastOperationKey === tag + name);
  const matched = winner && block.revision === 2 && block.startMs === patches[winner].startMs && block.endMs === patches[winner].endMs;
  const committed = Object.keys(receipts).filter((name) => receipts[name] === "committed");
  const unchanged = Object.keys(seed).every((k) => expected[k] === block[k]);
  const bothStopped = receipts.A === "conflict" && receipts.B === "conflict" && writes === 0 && unchanged;
  const oneWinner = matched && writes === 1 && committed.length === 1 && committed[0] === winner && Object.values(receipts).includes("conflict");
  const pass = mode === "baseline" ? committed.length === 2 && writes === 2 && winner === "B" && matched
    : mode === "forced" ? oneWinner && winner === "B" : oneWinner || bothStopped;
  console.log(JSON.stringify({ source: live ? "synthetic Base" : "offline", mode, receipts, writes, revision: block.revision,
    winner: winner ?? null, unchanged, events, pass: !!pass }));
  if (!pass) process.exitCode = 1;
}

for (const mode of ["baseline", "forced", "natural"]) await round(mode);
