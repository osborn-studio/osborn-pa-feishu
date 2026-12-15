import { test } from "node:test";
import assert from "node:assert/strict";
import { classifyInstall, planInstall } from "../src/plan.js";
import { loadManifest } from "../../schema/manifest-hash.mjs";

const manifest = loadManifest();

// Simulate applying a plan to an in-memory Base, the way the CLI would.
function apply(current, steps) {
  const tables = structuredClone(current.tables);
  for (const s of steps) {
    if (s.op === "create_table") tables.push({ name: s.table, fields: [{ name: s.primary.name, type: s.primary.type }] });
    if (s.op === "create_field") tables.find((t) => t.name === s.table).fields.push(structuredClone(s.field));
  }
  return { tables };
}

const installed = (profile = "F1") => apply({ tables: [] }, planInstall(manifest, profile).steps);
const field = (current, table, name) => current.tables.find((t) => t.name === table).fields.find((f) => f.name === name);

test("new ignores unrelated tables, schema_partial requires a missing core table or field", () => {
  const other = { tables: [{ name: "数据表", fields: [] }] };
  const fresh = classifyInstall(manifest, "F1", other);
  assert.equal(fresh.state, "new");
  assert.equal(fresh.core.length, planInstall(manifest, "F0").steps.length);
  assert.equal(classifyInstall(manifest, "F1", apply(other, fresh.core.slice(0, 1))).state, "schema_partial");
  const current = installed();
  const goals = current.tables.find((t) => t.name === "目标任务");
  goals.fields = goals.fields.filter((f) => f.name !== "status");
  const partial = classifyInstall(manifest, "F1", current);
  assert.equal(partial.state, "schema_partial");
  assert.deepEqual(partial.core.map((s) => s.field.name), ["status"]);
});

test("complete core structure stays usable after an interrupted upgrade or a missing seed row", () => {
  const current = installed();
  const seed = manifest.tables.find((t) => t.logical === "instance_settings").seed;
  const ready = Object.fromEntries(seed.map(({ key, value }) => [key, value]));
  ready.install_state = "schema_ready";
  const classify = (settings) => classifyInstall(manifest, "F1", { ...current, settings }).state;
  assert.equal(classify(ready), "ready");
  assert.equal(classify({ ...ready, install_state: "schema_partial" }), "upgrade_available");
  assert.equal(classify({}), "upgrade_available");
  for (const { key } of seed) {
    const settings = { ...ready };
    delete settings[key];
    assert.equal(classify(settings), "upgrade_available", key);
  }
});

test("F0 stays usable with F1 additions outstanding, including on shared tables", () => {
  const current = installed("F0");
  assert.equal(classifyInstall(manifest, "F0", current).state, "ready");
  const next = classifyInstall(manifest, "F1", current);
  assert.equal(next.state, "upgrade_available");
  assert.deepEqual(next.core, []);
  assert.ok(next.extra.some((s) => s.table === "时间安排" && s.field?.name === "series"));
  current.settings = { instance_id: "existing", install_state: "schema_partial" };
  assert.equal(classifyInstall(manifest, "F1", current).state, "upgrade_available");
});

test("ready tolerates extra fields and options, reordered options and self links", () => {
  const current = installed();
  current.tables[0].fields.push({ name: "自定义", type: "unknown" });
  field(current, "目标任务", "status").options.reverse().push({ name: "自定义" });
  const before = structuredClone(current);
  assert.deepEqual(classifyInstall(manifest, "F1", current), {
    state: "ready", core: [], extra: [], conflicts: [], reasons: [],
  });
  assert.deepEqual(current, before);
});

test("blocked_upgrade reports each managed type, option and link conflict before any additions", () => {
  const current = installed();
  field(current, "目标任务", "status").type = "text";
  field(current, "复盘", "project").link_table = "目标任务";
  field(current, "相关人", "sentiment").options = ["neutral", "extra", "neutral"];
  current.tables = current.tables.filter((t) => t.name !== "操作记录");
  const { state, extra, conflicts, reasons } = classifyInstall(manifest, "F1", current);
  assert.equal(state, "blocked_upgrade");
  assert.ok(extra.length);
  assert.equal(conflicts.length, 3);
  assert.equal(reasons.length, 3);
  assert.match(reasons[0], /「目标任务」表的字段 status.*文本.*单选.*改名.*刷新/);
  assert.match(reasons[1], /「相关人」.*sentiment.*缺少.*supportive.*blocked.*刷新/);
  assert.match(reasons[2], /「复盘」.*project.*「目标任务」.*「项目」.*刷新/);
});

test("a matching table name without the expected text primary blocks adoption and explains how to rename", () => {
  for (const [name, primary] of [["复盘", "conclusion"], ["相关人", "label"], ["重复系列", "title"], ["项目", "title"]]) {
    for (const field of [{ name: "自定义", type: "text" }, { name: primary, type: "number" }]) {
      const current = { tables: [{ name, fields: [field] }] };
      const { state, core, extra, conflicts, reasons } = classifyInstall(manifest, "F1", current);
      assert.equal(state, "blocked_upgrade", name);
      assert.deepEqual(conflicts, [{ table: name, field: primary, expected: "text", actual: "missing_primary" }]);
      assert.ok([...core, ...extra].every((step) => step.table !== name));
      assert.match(reasons[0], new RegExp(`「${name}」.*${primary}.*管理员.*改名.*工作台.*新建`));
    }
  }
});

test("F0 fresh install creates the five F0 tables, then fields, links last", () => {
  const { steps, conflicts } = planInstall(manifest, "F0");
  const tables = steps.filter((s) => s.op === "create_table").map((s) => s.table);
  assert.deepEqual(tables, ["实例设置", "成员", "项目", "目标任务", "时间安排"]);
  assert.deepEqual(conflicts, []);
  const firstLink = steps.findIndex((s) => s.field?.type === "link");
  assert.ok(firstLink > 0);
  assert.ok(steps.slice(firstLink).every((s) => s.field?.type === "link"), "all links after plain fields");
});

test("F0 skips F1-only fields and defers formulas and out-of-profile links", () => {
  const { steps, deferred } = planInstall(manifest, "F0");
  const names = steps.filter((s) => s.table === "时间安排" && s.field).map((s) => s.field.name);
  assert.ok(names.includes("operation_key"));
  assert.ok(!names.includes("occurrence_key"), "F1 field");
  assert.ok(!names.includes("series"), "F1 link");
  const goalNames = steps.filter((s) => s.table === "目标任务" && s.field).map((s) => s.field.name);
  assert.ok(!goalNames.includes("kr_target"), "F1-O field");
  assert.deepEqual(deferred.map((d) => d.field).sort(), ["priority_score", "quadrant", "tier"]);
});

test("planning again after applying is empty (re-runnable)", () => {
  const first = planInstall(manifest, "F0");
  const after = apply({ tables: [] }, first.steps);
  assert.deepEqual(planInstall(manifest, "F0", after).steps, []);
});

test("interrupted install resumes with only the missing writes", () => {
  const first = planInstall(manifest, "F0");
  const half = apply({ tables: [] }, first.steps.slice(0, 20));
  const rest = planInstall(manifest, "F0", half).steps;
  assert.equal(rest.length, first.steps.length - 20);
  assert.deepEqual(planInstall(manifest, "F0", apply(half, rest)).steps, []);
});

test("a same-named field of another type is a conflict, never retyped", () => {
  const first = planInstall(manifest, "F0");
  const base = apply({ tables: [] }, first.steps);
  base.tables.find((t) => t.name === "时间安排").fields.find((f) => f.name === "revision").type = "text";
  const { steps, conflicts } = planInstall(manifest, "F0", base);
  assert.deepEqual(steps, []);
  assert.deepEqual(conflicts, [{ table: "时间安排", field: "revision", expected: "number", actual: "text" }]);
});

test("unrelated tables already in the Base are left alone", () => {
  const { steps } = planInstall(manifest, "F0", { tables: [{ name: "数据表", fields: [{ name: "文本", type: "text" }] }] });
  assert.ok(steps.every((s) => s.table !== "数据表"));
});

test("field specs use date-only format for date fields and single-select", () => {
  const { steps } = planInstall(manifest, "F0");
  const f = (table, name) => steps.find((s) => s.table === table && s.field?.name === name).field;
  assert.equal(f("目标任务", "due_date").style.format, "yyyy-MM-dd");
  assert.equal(f("时间安排", "start_at").style.format, "yyyy-MM-dd HH:mm");
  assert.equal(f("目标任务", "status").multiple, false);
  assert.equal(f("目标任务", "assignees").multiple, true);
  assert.equal(f("目标任务", "parent_goal").link_table, "目标任务");
});
