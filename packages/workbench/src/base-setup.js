// First-run setup inside a Base extension: create the tables and fields the
// workbench needs, from the same manifest and planner the CLI installer uses.
// Re-runnable: planning again after applying yields no steps. Never deletes
// or retypes anything; a field with the wrong type stops setup as a conflict.

import { conflictReason, planInstall, splitInstallSteps, tablesForProfile } from "../../installer/src/plan.js";
import { readText, writeText } from "./base-sdk-port.js";

// Base JS SDK FieldType → planner type names.
const SDK_TYPES = { 1: "text", 2: "number", 3: "select", 4: "multi_select", 5: "datetime", 7: "checkbox", 11: "user", 18: "link", 21: "link", 20: "formula" };
export const PROFILE = "F1";

export function classifySetupPlan(manifest, { steps, conflicts }) {
  const { core: coreSteps, extra: extraSteps } = splitInstallSteps(manifest, steps);
  const blocking = conflicts.length > 0 || coreSteps.length > 0;
  return { blocking, upgrade: !blocking && extraSteps.length > 0, coreSteps, extraSteps };
}

// Pre-upgrade rows without business_id can still contribute to scoring.
export function projectFeaturesForPlan(extraSteps, conflicts = []) {
  const missing = extraSteps.filter((s) => s.table === "相关人");
  const reviews = extraSteps.filter((s) => s.table === "复盘");
  const updatesAvailable = !extraSteps.some((s) => s.table === "项目" && s.field?.name === "last_operation_key");
  return {
    stakeholdersAvailable: !conflicts.some((c) => c.table === "相关人") && missing.every((s) => s.field?.name === "business_id"),
    canAddStakeholders: !conflicts.length && !missing.length,
    reviewsAvailable: !conflicts.some((c) => c.table === "复盘") && reviews.every((s) => s.field?.name === "business_id"),
    canRecordReviews: !conflicts.length && !reviews.length && updatesAvailable,
    updatesAvailable: !conflicts.length && updatesAvailable,
  };
}

function sdkFieldMeta(meta) {
  const type = SDK_TYPES[meta.type] || `sdk_${meta.type}`;
  const field = { name: meta.name, type };
  if (type === "select") field.options = (meta.property?.options ?? []).map((o) => o.name);
  if (type === "link") field.tableId = meta.property?.tableId ?? null;
  return field;
}

export async function readStructure(base) {
  const tables = [];
  for (const meta of await base.getTableMetaList()) {
    const table = await base.getTableById(meta.id);
    const fields = (await table.getFieldMetaList()).map(sdkFieldMeta);
    tables.push({ id: meta.id, name: meta.name, fields });
  }
  return { tables };
}

/** Planner field spec (lark-cli shape) → Base JS SDK field config. */
export function toSdkField(spec, tableIds) {
  const name = spec.name;
  switch (spec.type) {
    case "text": return { type: 1, name };
    case "number": return { type: 2, name, property: { formatter: "0" } };
    case "checkbox": return { type: 7, name };
    case "user": return { type: 11, name, property: { multiple: spec.multiple === true } };
    case "datetime": return { type: 5, name, property: { dateFormat: spec.style?.format === "yyyy-MM-dd" ? "yyyy-MM-dd" : "yyyy-MM-dd HH:mm", displayTimeZone: false, autoFill: false } };
    case "select": return { type: 3, name, property: { options: spec.options.map((o) => ({ name: o.name })) } };
    case "link": {
      const tableId = tableIds.get(spec.link_table);
      if (!tableId) throw new Error(`link target table not found: ${spec.link_table}`);
      return { type: 18, name, property: { tableId, multiple: false } };
    }
    default: throw new Error(`unsupported field type: ${spec.type}`);
  }
}

export async function planBaseSetup(base, manifest, profile = PROFILE) {
  const current = await readStructure(base);
  return { current, ...planInstall(manifest, profile, current) };
}

// Read every page before deciding that a key is absent. Never write through a
// partial read, or through a key/value column that was changed to another type.
async function readSettings(base, tableId) {
  const table = await base.getTableById(tableId);
  const fields = await table.getFieldMetaList();
  const textId = (name) => fields.find((f) => f.name === name && f.type === 1)?.id;
  const keyId = textId("key");
  const valueId = textId("value");
  if (!keyId || !valueId) throw new Error("请检查「实例设置」表的 key 和 value 文本字段。");
  const rows = new Map();
  let pageToken;
  do {
    const page = await table.getRecords({ pageSize: 200, pageToken });
    for (const row of page.records) {
      const key = readText(row.fields?.[keyId]);
      if (key && !rows.has(key)) rows.set(key, { id: row.recordId, value: readText(row.fields?.[valueId]) });
    }
    if (page.hasMore && (!page.pageToken || page.pageToken === pageToken)) throw new Error("实例设置未读完，请重试。");
    pageToken = page.hasMore ? page.pageToken : undefined;
  } while (pageToken);
  return { table, keyId, valueId, rows };
}

async function writeSetting({ table, keyId, valueId, rows }, key, value) {
  const row = rows.get(key);
  if (row?.value === value) return;
  const fields = { [valueId]: writeText(value) };
  if (row) {
    await table.setRecord(row.id, { fields });
    row.value = value;
  } else {
    const id = await table.addRecord({ fields: { ...fields, [keyId]: writeText(key) } });
    rows.set(key, { id, value });
  }
}

// Opening the workbench is allowed without access to admin-only settings.
export async function readInstallSnapshot(base, manifest) {
  const current = await readStructure(base);
  const settings = manifest.tables.find((t) => t.logical === "instance_settings");
  const id = current.tables.find((t) => t.name === settings?.label)?.id;
  if (id) {
    try {
      const { rows, valueId } = await readSettings(base, id);
      current.settings = Object.fromEntries([...rows].map(([key, row]) => [key, row.value]));
      current.settingsMeta = { tableId: id, valueId, rows };
    } catch { /* Unknown settings are different from a successful empty read. */ }
  }
  return current;
}

function settingPermission(tableId, fieldId, recordId) {
  return recordId
    ? { entity: "Cell", type: "editable", param: { tableId, fieldId, recordId } }
    : { entity: "Record", type: "addable", param: { tableId } };
}

// Setup always writes progress, changes the version only when needed, and
// inserts missing seed rows. Check the actual cells, without a probe write.
export async function canResumeSetup(base, manifest, current) {
  if (!current.settingsMeta || !base.getPermission) return false;
  const { tableId, valueId, rows } = current.settingsMeta;
  const { seed } = manifest.tables.find((t) => t.logical === "instance_settings");
  const keys = ["install_state"];
  if (current.settings.schema_version !== manifest.schemaVersion) keys.push("schema_version");
  const checks = keys.filter((key) => rows.has(key)).map((key) => settingPermission(tableId, valueId, rows.get(key).id));
  if (seed.some(({ key }) => !rows.has(key))) checks.push(settingPermission(tableId, valueId));
  const results = await Promise.all(checks.map((permission) => base.getPermission(permission)));
  return results.every((allowed) => allowed === true);
}

// Settings are admin-only. The product role alone cannot authorize a Base
// write. If SDK permissions are unavailable, the banner is sufficient.
export async function persistBlockedUpgrade(base, manifest, current, actor) {
  if (!actor?.registered || actor.role !== "admin" || !current.settings || !base.getPermission) return;
  const settings = manifest.tables.find((t) => t.logical === "instance_settings");
  const tableId = current.tables.find((t) => t.name === settings?.label)?.id;
  if (!tableId || current.settings.install_state === "blocked_upgrade") return;
  try {
    const store = await readSettings(base, tableId);
    const permission = settingPermission(tableId, store.valueId, store.rows.get("install_state")?.id);
    if (await base.getPermission(permission) === true) await writeSetting(store, "install_state", "blocked_upgrade");
  } catch { /* A denied or unconfirmed settings write must not hide the repair instructions. */ }
}

function checkConflicts({ conflicts }) {
  if (!conflicts.length) return;
  const message = conflicts.map((c) => `${c.table}.${c.field} ${conflictReason(c)}`).join("\n");
  throw Object.assign(new Error(message), { conflicts });
}

/**
 * Apply the plan. onStep({ done, total, label }) reports progress.
 * Returns the re-check plan (steps should be empty).
 */
export async function applyBaseSetup(base, manifest, { profile = PROFILE, onStep, newId = () => crypto.randomUUID(), timezone = "Asia/Shanghai" } = {}) {
  const plan = await planBaseSetup(base, manifest, profile);
  checkConflicts(plan);
  const { current, steps } = plan;
  const ids = new Map(current.tables.map((t) => [t.name, t.id]));
  let done = 0;
  async function runStep(s) {
    if (s.op === "create_table") {
      const r = await base.addTable({ name: s.table, fields: [toSdkField(s.primary, ids)] });
      ids.set(s.table, r.tableId);
    } else {
      const table = await base.getTableById(ids.get(s.table));
      await table.addField(toSdkField(s.field, ids));
    }
    done += 1;
    onStep?.({ done, total: steps.length, label: s.op === "create_table" ? `新建数据表「${s.table}」` : `新建字段 ${s.table}.${s.field.name}` });
  }

  // Establish the progress row as soon as its two columns are available.
  const settings = tablesForProfile(manifest, profile).find((t) => t.logical === "instance_settings");
  const bootstrap = (s) => s.table === settings?.label && (s.op === "create_table" || ["key", "value"].includes(s.field.name));
  for (const step of steps.filter(bootstrap)) await runStep(step);
  if (settings) {
    const store = await readSettings(base, ids.get(settings.label));
    const complete = settings.seed.every(({ key }) => store.rows.has(key))
      && store.rows.get("schema_version")?.value === manifest.schemaVersion
      && store.rows.get("install_state")?.value === "schema_ready";
    if (!steps.length && complete) return plan;
    await writeSetting(store, "install_state", "schema_partial");
  }
  for (const step of steps) if (!bootstrap(step)) await runStep(step);

  // Verify links and all other fields before advancing the version. Re-read
  // settings after potentially lengthy schema work, even on a resumed run.
  const after = await planBaseSetup(base, manifest, profile);
  checkConflicts(after);
  if (after.steps.length || !settings) return after;
  const store = await readSettings(base, ids.get(settings.label));
  for (const { key, value } of settings.seed) {
    if (store.rows.has(key) || key === "schema_version" || key === "install_state") continue;
    await writeSetting(store, key, key === "instance_id" ? newId() : key === "timezone" ? timezone : value);
  }
  await writeSetting(store, "schema_version", manifest.schemaVersion);
  await writeSetting(store, "install_state", "schema_ready");
  return after;
}
