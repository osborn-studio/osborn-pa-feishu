import { test } from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import { prepareSyntheticRow } from "../block-race/synthetic-base.mjs";
import { MANIFEST } from "../../packages/schema/manifest.js";

test("isolated block writers reproduce both commits and reject the late write offline", () => {
  const script = fileURLToPath(new URL("../block-race/run.mjs", import.meta.url));
  const output = execFileSync(process.execPath, [script], { encoding: "utf8", timeout: 10000 });
  const rows = output.trim().split("\n").map((line) => JSON.parse(line));
  assert.deepEqual(rows.map((r) => r.mode), ["baseline", "forced", "natural"]);
  assert.ok(rows.every((r) => r.source === "offline" && r.pass));
  assert.deepEqual(rows.slice(0, 2).map((r) => r.writes), [2, 1]);
  assert.ok(rows[2].writes === 1 || (rows[2].writes === 0 && rows[2].unchanged));
});

const seed = { startMs: Date.parse("2026-12-15T09:00+08:00"), endMs: Date.parse("2026-12-15T10:00+08:00"), revision: 1 };
function fakeCli({ name = "Osborn PA F0 测试（合成数据）", id = "table", missing, wrongRow } = {}) {
  const writes = [];
  let row;
  const cli = async (command, ...args) => {
    if (command === "+base-get") return { base: { name } };
    if (command === "+table-list") return { tables: [{ id, name: "时间安排" }] };
    if (command === "+field-list") {
      const { fields } = MANIFEST.tables.find((t) => t.logical === "time_blocks");
      return { fields: fields.filter((f) => f.logical !== missing).map((f) => ({ name: f.logical, type: f.type })) };
    }
    if (command === "+record-upsert") {
      writes.push(args);
      row = { ...row, ...JSON.parse(args[args.indexOf("--json") + 1]) };
      return { record: { id: "new" } };
    }
    assert.equal(command, "+record-get");
    assert.equal(args[args.indexOf("--format") + 1], "json");
    const fields = { ...row, start_at: seed.startMs, end_at: seed.endMs };
    if (wrongRow) fields.operation_key = "other";
    return { fields: Object.keys(fields), data: [Object.values(fields)], record_id_list: ["new"] };
  };
  return { cli, writes };
}

test("a mismatched Base, table or schema stops before even creating a test record", async () => {
  for (const options of [{ name: "other" }, { id: "other" }, { missing: "edit_lease" }]) {
    const { cli, writes } = fakeCli(options);
    await assert.rejects(prepareSyntheticRow(cli, "table", seed, "tag"));
    assert.equal(writes.length, 0);
  }
});

test("the CLI adapter updates only the cancelled row it created and verified", async () => {
  for (const wrongRow of [true, false]) {
    const { cli, writes } = fakeCli({ wrongRow });
    const store = await prepareSyntheticRow(cli, "table", seed, "tag");
    await assert.rejects(store.write({ edit_intent: "A" }));
    if (wrongRow) {
      await assert.rejects(store.read());
      await assert.rejects(store.write({ edit_intent: "A" }));
      assert.equal(writes.length, 1);
    } else {
      assert.deepEqual((await store.read()).block, { ...seed, lastOperationKey: "" });
      await store.write({ edit_intent: "A" });
      assert.equal((await store.read()).intent, "A");
      assert.deepEqual(writes[1].slice(0, 4), ["--table-id", "table", "--record-id", "new"]);
    }
  }
});
