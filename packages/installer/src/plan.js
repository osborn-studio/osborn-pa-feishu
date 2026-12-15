// Pure install planner: logical manifest + what already exists in a Base →
// the ordered, minimal list of writes. Running the plan and planning again
// must yield no steps (the installer is re-runnable). Never deletes or
// retypes anything; mismatches are reported as conflicts for a human.

const DATE_ONLY = "yyyy-MM-dd";
const DATE_TIME = "yyyy-MM-dd HH:mm";

export function tablesForProfile(manifest, profile) {
  const names = manifest.profiles[profile];
  if (!names) throw new Error(`unknown profile ${profile}`);
  return names.map((logical) => {
    const t = manifest.tables.find((x) => x.logical === logical);
    if (!t) throw new Error(`profile ${profile} names missing table ${logical}`);
    return t;
  });
}

export function fieldInProfile(field, profile) {
  return !field.profile || field.profile === profile;
}

// Logical field → lark-cli `+field-create` JSON. Returns null for fields the
// installer deliberately does not create yet (see `deferredReason`).
export function toFeishuField(field, tablesByLogical) {
  const base = { name: field.logical };
  switch (field.type) {
    case "text":
      return { ...base, type: "text" };
    case "number":
      return { ...base, type: "number", style: { type: "plain", precision: 0 } };
    case "checkbox":
      return { ...base, type: "checkbox" };
    case "user":
      return { ...base, type: "user", multiple: field.multiple === true };
    case "datetime":
      return { ...base, type: "datetime", style: { format: field.date_only ? DATE_ONLY : DATE_TIME } };
    case "select":
      return { ...base, type: "select", multiple: false, options: field.options.map((name) => ({ name })) };
    case "link": {
      const target = tablesByLogical.get(field.target);
      if (!target) return null;
      return { ...base, type: "link", link_table: target.label, bidirectional: false };
    }
    default:
      return null;
  }
}

export function deferredReason(field, tablesByLogical) {
  if (field.type === "formula") return `formula ${field.rule} not ported to Base yet`;
  if (field.type === "link" && !tablesByLogical.has(field.target)) return `link target ${field.target} not in profile`;
  return null;
}

// Compare by option name and target table, never by generated option IDs,
// colors or order. Older CLI snapshots only contain field names and types.
function fingerprint(field, namesById) {
  const result = { type: field.type };
  if (field.type === "select" && field.options) {
    result.options = new Set(field.options.map((o) => typeof o === "string" ? o : o.name));
  }
  if (field.type === "link") {
    result.target = "tableId" in field ? namesById.get(field.tableId) ?? null : field.link_table;
  }
  return result;
}

function fieldConflict(spec, found, namesById) {
  const expected = fingerprint(spec, namesById);
  const actual = fingerprint(found, namesById);
  if (actual.type !== expected.type) return { expected: expected.type, actual: actual.type };
  if (actual.options) {
    const missing = [...expected.options].filter((option) => !actual.options.has(option));
    if (missing.length) return { kind: "options", missing };
  }
  if (actual.target !== undefined && actual.target !== expected.target) {
    return { kind: "target", expected: expected.target, actual: actual.target };
  }
  return null;
}

const TYPE_LABELS = {
  text: "文本", number: "数字", checkbox: "复选框", user: "人员", datetime: "日期",
  select: "单选", multi_select: "多选", link: "关联", formula: "公式",
};

export function conflictReason(conflict) {
  const { table, field, kind, expected, actual } = conflict;
  const prefix = `「${table}」表的字段 ${field}`;
  if (kind === "options") return `${prefix} 缺少单选选项 ${conflict.missing.join("、")}。请补齐后刷新。`;
  if (kind === "target") {
    const target = actual ? `关联到了「${actual}」` : "的关联目标无法识别";
    return `${prefix} ${target}，应关联到「${expected}」。请改回或改名后刷新。`;
  }
  if (actual === "missing_primary") {
    return `「${table}」表缺少文本主字段 ${field}。请管理员给这张表改名后刷新，让工作台新建自己的表。`;
  }
  return `${prefix} 类型被改成了 ${TYPE_LABELS[actual] || "其他类型"}，应为 ${TYPE_LABELS[expected]}。请改回或改名后刷新。`;
}

// current: { tables: [{ id, name, fields: [{ name, type, options?, tableId? }] }] }
export function planInstall(manifest, profile, current = { tables: [] }) {
  const tables = tablesForProfile(manifest, profile);
  const tablesByLogical = new Map(tables.map((t) => [t.logical, t]));
  const namesById = new Map(current.tables.filter((t) => t.id).map((t) => [t.id, t.name]));
  const existing = new Map(current.tables.map((t) => [t.name, new Map(t.fields.map((f) => [f.name, f]))]));
  const createTables = [];
  const plainFields = [];
  const linkFields = [];
  const deferred = [];
  const conflicts = [];

  for (const table of tables) {
    const fields = table.fields.filter((f) => fieldInProfile(f, profile));
    const primary = fields.find((f) => f.primary);
    if (!primary || primary.type !== "text") throw new Error(`${table.logical}: primary field must be text`);
    const have = existing.get(table.label);
    // A label alone doesn't identify a workbench table.
    if (have && have.get(primary.logical)?.type !== primary.type) {
      conflicts.push({ table: table.label, field: primary.logical, expected: primary.type, actual: "missing_primary" });
      continue;
    }
    if (!have) createTables.push({ op: "create_table", table: table.label, logical: table.logical, primary: toFeishuField(primary, tablesByLogical) });

    for (const field of fields) {
      if (field.primary) continue;
      const reason = deferredReason(field, tablesByLogical);
      if (reason) { deferred.push({ table: table.label, field: field.logical, reason }); continue; }
      const spec = toFeishuField(field, tablesByLogical);
      const found = have?.get(field.logical);
      if (found) {
        const conflict = fieldConflict(spec, found, namesById);
        if (conflict) conflicts.push({ table: table.label, field: field.logical, ...conflict });
        continue;
      }
      (spec.type === "link" ? linkFields : plainFields).push({ op: "create_field", table: table.label, field: spec });
    }
  }
  // Link fields go last so every link target table already exists.
  return { steps: [...createTables, ...plainFields, ...linkFields], deferred, conflicts };
}

// An F1-only field can live on an F0 table (e.g. 时间安排.series).
export function isCoreField(manifest, label, name) {
  const table = manifest.tables.find((t) => t.label === label);
  return Boolean(table && manifest.profiles.F0.includes(table.logical) &&
    (!name || table.fields.some((f) => f.logical === name && fieldInProfile(f, "F0"))));
}

export function splitInstallSteps(manifest, steps) {
  const core = [];
  const extra = [];
  for (const step of steps) {
    (isCoreField(manifest, step.table, step.field?.name) ? core : extra).push(step);
  }
  return { core, extra };
}

// settings, when readable, is a key → value snapshot. An unreadable table
// must not be mistaken for an empty one, especially for ordinary members.
export function classifyInstall(manifest, profile, current = { tables: [] }) {
  const { steps, conflicts } = planInstall(manifest, profile, current);
  const { core, extra } = splitInstallSteps(manifest, steps);
  const tables = tablesForProfile(manifest, profile);
  const settings = current.settings;
  const seed = tables.find((t) => t.logical === "instance_settings")?.seed ?? [];
  const needsSettings = settings && (settings.install_state !== "schema_ready" ||
    settings.schema_version !== manifest.schemaVersion || seed.some(({ key }) => !Object.hasOwn(settings, key)));
  let state = "ready";
  if (conflicts.length) state = "blocked_upgrade";
  else if (!tables.some((t) => current.tables.some((c) => c.name === t.label))) state = "new";
  else if (core.length) state = "schema_partial";
  else if (extra.length || needsSettings) state = "upgrade_available";
  return { state, core, extra, conflicts, reasons: conflicts.map(conflictReason) };
}
