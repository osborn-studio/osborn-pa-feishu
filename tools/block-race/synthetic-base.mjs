// Live opt-in only. Never accept a Base, table or record id from the command line.
import { execFile, execFileSync } from "node:child_process";
import { readFile } from "node:fs/promises";
import { resolve } from "node:path";
import { promisify } from "node:util";
import { wallParts } from "../../packages/rules/src/time.js";

const execute = promisify(execFile);
const tableName = "时间安排";
const baseName = "Osborn PA F0 测试（合成数据）";
const tz = "Asia/Shanghai";

function wall(ms) {
  const time = wallParts(ms, tz);
  return time.date + " " + [time.hour, time.minute, 0].map((n) => String(n).padStart(2, "0")).join(":");
}

function encode({ startMs, endMs, ...values }) {
  if (startMs !== undefined) values.start_at = wall(startMs);
  if (endMs !== undefined) values.end_at = wall(endMs);
  return values;
}

function decode(record, tag) {
  const row = Array.isArray(record?.data?.[0]) ? record.data[0] : record?.data;
  const cells = Array.isArray(record?.fields) && Array.isArray(row)
    ? Object.fromEntries(record.fields.map((key, i) => [key, row[i]]))
    : record?.fields ?? record;
  const value = (key) => Array.isArray(cells?.[key]) ? cells[key][0] : cells?.[key];
  if (value("operation_key") !== tag || value("state") !== "cancelled") throw new Error("Unexpected synthetic row");
  const instant = (key) => typeof value(key) === "number" ? value(key) : Date.parse(value(key));
  return {
    block: {
      startMs: instant("start_at"), endMs: instant("end_at"),
      revision: Number(value("revision")), lastOperationKey: value("last_operation_key") ?? "",
    },
    intent: value("edit_intent"), lease: value("edit_lease"),
  };
}

export async function createFixture(seed, tag) {
  const git = execFileSync("git", ["rev-parse", "--path-format=absolute", "--git-common-dir"], { encoding: "utf8" }).trim();
  let instance;
  try {
    instance = JSON.parse(await readFile(resolve(git, "../local/instances/f0-test-a.json"), "utf8"));
  } catch { throw new Error("Missing synthetic installation record"); }
  const tableId = instance.tables?.time_blocks?.tableId;
  if (!instance.baseToken || !tableId || instance.timezone !== tz || instance.createdAs !== "user") {
    throw new Error("Invalid synthetic installation record");
  }
  async function cli(command, ...args) {
    try {
      const { stdout } = await execute("lark-cli", [
        "base", command, "--profile", "ostag-original", "--as", "user", "--base-token", instance.baseToken, ...args,
      ], { timeout: 15000 });
      const result = JSON.parse(stdout);
      if (result.ok) return result.data;
    } catch { /* Never log CLI arguments, raw responses or credentials. */ }
    throw new Error("Synthetic Base request failed at " + command);
  }

  return prepareSyntheticRow(cli, tableId, seed, tag);
}

export async function prepareSyntheticRow(cli, tableId, seed, tag) {
  const meta = await cli("+base-get");
  if ((meta.base ?? meta).name !== baseName) throw new Error("Synthetic Base name mismatch");
  const list = await cli("+table-list", "--limit", "100");
  if (!(list.tables ?? list.items).some((t) => (t.id ?? t.table_id) === tableId && (t.name ?? t.table_name) === tableName)) {
    throw new Error("Synthetic table mismatch");
  }
  const table = (command, ...args) => cli(command, "--table-id", tableId, ...args);
  const schema = await table("+field-list");
  const fields = new Map((schema.fields ?? schema.items).map((f) => [f.name ?? f.field_name, f.type]));
  const required = {
    title: "text", business_id: "text", operation_key: "text", last_operation_key: "text",
    start_at: "datetime", end_at: "datetime", state: "select", revision: "number", edit_intent: "text", edit_lease: "text",
  };
  for (const [name, type] of Object.entries(required)) {
    if (fields.get(name) !== type) throw new Error("Missing or incompatible test field: " + name);
  }
  const created = await table("+record-upsert", "--json", JSON.stringify(encode({
    title: "FEI-P4-006 合成并发验证", operation_key: tag, business_id: "tb:" + tag,
    startMs: seed.startMs, endMs: seed.endMs, revision: seed.revision, state: "cancelled",
  })));
  const id = created.record?.record_id ?? created.record?.id ?? created.record?.record_id_list?.[0] ?? created.record_id;
  if (!id || typeof id !== "string") throw new Error("Synthetic row id missing");
  let verified = false;
  return {
    async read() {
      const result = await table("+record-get", "--record-id", id, "--format", "json");
      const snapshot = decode(result.record ?? result, tag);
      verified = true;
      return snapshot;
    },
    async write(values) {
      if (!verified) throw new Error("Unverified synthetic row");
      await table("+record-upsert", "--record-id", id, "--json", JSON.stringify(encode(values)));
    },
  };
}
