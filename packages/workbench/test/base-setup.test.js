import { test } from "node:test";
import assert from "node:assert/strict";
import { planBaseSetup, applyBaseSetup, classifySetupPlan, readStructure, toSdkField } from "../src/base-setup.js";
import { createBaseSdkPort } from "../src/base-sdk-port.js";
import { joinWorkspace } from "../../rules/src/commands.js";
import { MANIFEST } from "../../schema/manifest.js";
import { emptyBase } from "./fake-base.js";

test("empty Base: blocking setup installs all F1 tables and fields", async () => {
  const f = emptyBase();
  const before = await planBaseSetup(f.base, MANIFEST);
  assert.equal(classifySetupPlan(MANIFEST, before).blocking, true);
  assert.ok(before.steps.length > 30);
  const progress = [];
  const after = await applyBaseSetup(f.base, MANIFEST, { onStep: (p) => progress.push(p), newId: () => "inst-1" });
  assert.equal(after.steps.length, 0);
  assert.deepEqual(after.conflicts, []);
  assert.equal(progress.at(-1).done, before.steps.length);
  assert.deepEqual(f.tables.map((t) => t.name), ["数据表", "实例设置", "成员", "项目", "目标任务", "时间安排", "相关人", "复盘", "重复系列", "操作记录"]);
  assert.deepEqual(classifySetupPlan(MANIFEST, after), { blocking: false, upgrade: false, coreSteps: [], extraSteps: [] });
  const blocks = f.tables.find((t) => t.name === "时间安排");
  const goals = f.tables.find((t) => t.name === "目标任务");
  assert.equal(blocks.metas.find((m) => m.name === "goal").property.tableId, goals.id);
  assert.equal(blocks.metas[0].name, "title", "primary field first");
  assert.equal(f.tables.find((t) => t.name === "实例设置").records.size, MANIFEST.tables.find((t) => t.logical === "instance_settings").seed.length);
  // The workbench port can read the new Base right away.
  const port = createBaseSdkPort(f.base);
  await port.loadSchema();
  const actor = await port.resolveActor("ou_new");
  assert.equal(actor.registered, false);
  assert.deepEqual(await port.listGoals(), []);
  assert.deepEqual(await port.listStakeholders(), []);
});

test("F0 opens normally, including after an interrupted F1 upgrade on core tables", async () => {
  const f = emptyBase();
  await applyBaseSetup(f.base, MANIFEST, { profile: "F0" });
  const projects = f.tables.find((t) => t.name === "项目");
  await projects.addRecord({ fields: { [projects.metas[0].id]: [{ text: "保留" }] } });
  const before = structuredClone(projects.records);
  const plan = classifySetupPlan(MANIFEST, await planBaseSetup(f.base, MANIFEST));
  assert.equal(plan.blocking, false);
  assert.equal(plan.upgrade, true);
  assert.ok(plan.extraSteps.some((s) => s.table === "项目" && s.field?.name === "last_operation_key"));
  assert.ok(plan.extraSteps.some((s) => s.table === "时间安排" && s.field?.name === "series"));
  const port = createBaseSdkPort(f.base);
  assert.equal((await port.listProjects())[0].title, "保留");
  assert.deepEqual(await port.listStakeholders(), []);
  await assert.rejects(applyBaseSetup(f.base, MANIFEST, {
    onStep({ done }) { if (done === 6) throw new Error("interrupted"); },
  }), /interrupted/);
  const rest = classifySetupPlan(MANIFEST, await planBaseSetup(f.base, MANIFEST));
  assert.equal(rest.upgrade, true);
  assert.equal(rest.extraSteps.length, plan.extraSteps.length - 6);
  assert.equal((await applyBaseSetup(f.base, MANIFEST)).steps.length, 0);
  assert.deepEqual(projects.records, before);
});

test("a missing F0 field or a conflict even in an extra table blocks setup", async () => {
  const f = emptyBase();
  await applyBaseSetup(f.base, MANIFEST);
  const current = await planBaseSetup(f.base, MANIFEST);
  const missing = { op: "create_field", table: "项目", field: { name: "owner" } };
  const core = classifySetupPlan(MANIFEST, { ...current, steps: [missing] });
  assert.deepEqual(core.coreSteps, [missing]);
  assert.equal(core.blocking, true);
  const conflict = classifySetupPlan(MANIFEST, { ...current, conflicts: [{ table: "相关人", field: "business_id" }] });
  assert.equal(conflict.blocking, true);
  assert.equal(conflict.upgrade, false);
});

test("running setup twice does not duplicate seed rows or fields", async () => {
  const f = emptyBase();
  await applyBaseSetup(f.base, MANIFEST);
  const again = await applyBaseSetup(f.base, MANIFEST);
  assert.equal(again.steps.length, 0);
  assert.equal(f.tables.find((t) => t.name === "实例设置").records.size, 7);
});

test("the SDK uses the seeded instance timezone, or the workbench default if settings cannot be read", async () => {
  const f = emptyBase();
  await applyBaseSetup(f.base, MANIFEST, { timezone: "America/Los_Angeles" });
  const port = createBaseSdkPort(f.base);
  const { project } = await port.createProjectOnce("tz", { ownerId: "a", title: "测试", dueDate: "2026-11-02" });
  const projects = f.tables.find((t) => t.name === "项目");
  const dueId = projects.metas.find((m) => m.name === "due_date").id;
  assert.equal(port.timezone, "America/Los_Angeles");
  assert.equal(projects.records.get(project.id)[dueId], Date.parse("2026-11-02T00:00:00-08:00"));
  const settings = f.tables.find((t) => t.name === "实例设置");
  settings.getRecords = async () => { throw new Error("denied"); };
  const restricted = createBaseSdkPort(f.base);
  await restricted.loadSchema();
  assert.equal(restricted.timezone, "Asia/Shanghai");
});

test("an existing field with the wrong type stops setup before any write", async () => {
  const f = emptyBase();
  await f.base.addTable({ name: "成员", fields: [{ type: 1, name: "display_label" }, { type: 2, name: "account" }] });
  const tablesBefore = f.tables.length;
  await assert.rejects(applyBaseSetup(f.base, MANIFEST), /成员\.account/);
  assert.equal(f.tables.length, tablesBefore);
});

test("SDK select names and link targets reach the planner, drift prevents structural and seed writes", async () => {
  const f = emptyBase();
  await applyBaseSetup(f.base, MANIFEST);
  const goals = f.tables.find((t) => t.name === "目标任务");
  const status = goals.metas.find((m) => m.name === "status");
  const project = goals.metas.find((m) => m.name === "project");
  const { tables } = await readStructure(f.base);
  const fields = tables.find((t) => t.name === goals.name).fields;
  assert.deepEqual(fields.find((m) => m.name === "status").options, ["not_started", "in_progress", "done", "stalled"]);
  assert.equal(fields.find((m) => m.name === "project").tableId, project.property.tableId);
  status.property.options = status.property.options.filter((o) => o.name !== "done");
  project.property.tableId = goals.id;
  const writes = f.writes;
  const plan = await planBaseSetup(f.base, MANIFEST);
  assert.deepEqual(plan.conflicts.map((c) => c.field), ["project", "status"]);
  await assert.rejects(applyBaseSetup(f.base, MANIFEST), /done/);
  assert.equal(f.writes, writes);
});

test("an unreadable settings page never counts as an empty settings table on retry", async () => {
  const f = emptyBase({ pageLimit: 2 });
  await applyBaseSetup(f.base, MANIFEST, { profile: "F0" });
  const settings = f.tables.find((t) => t.name === "实例设置");
  const read = settings.getRecords;
  settings.getRecords = async (args) => {
    if (args.pageToken) throw new Error("denied");
    return read(args);
  };
  const writes = f.writes;
  await assert.rejects(applyBaseSetup(f.base, MANIFEST));
  assert.equal(f.writes, writes);
});

test("toSdkField maps planner specs to SDK field configs", () => {
  const ids = new Map([["目标任务", "tblG"]]);
  assert.deepEqual(toSdkField({ name: "goal", type: "link", link_table: "目标任务" }, ids), { type: 18, name: "goal", property: { tableId: "tblG", multiple: false } });
  assert.equal(toSdkField({ name: "d", type: "datetime", style: { format: "yyyy-MM-dd" } }, ids).property.dateFormat, "yyyy-MM-dd");
  assert.deepEqual(toSdkField({ name: "s", type: "select", options: [{ name: "a" }] }, ids).property, { options: [{ name: "a" }] });
});

test("join: first person becomes admin, the next joins as member, joining twice is a duplicate", async () => {
  const f = emptyBase();
  await applyBaseSetup(f.base, MANIFEST);
  const port = createBaseSdkPort(f.base);
  const a = await port.resolveActor("ou_a");
  assert.equal(a.canJoin, true);
  const ja = await joinWorkspace(port, a);
  assert.equal(ja.status, "committed");
  assert.equal(ja.role, "admin");
  const a2 = await port.resolveActor("ou_a");
  assert.equal(a2.registered, true);
  assert.equal(a2.role, "admin");
  assert.equal((await joinWorkspace(port, a2)).status, "duplicate");
  const jb = await joinWorkspace(port, await port.resolveActor("ou_b"));
  assert.equal(jb.role, "member");
  assert.equal((await port.resolveActor("ou_b")).role, "member");
  assert.equal(f.tables.find((t) => t.name === "成员").records.size, 2);
});

test("join: a deactivated member cannot rejoin", async () => {
  const f = emptyBase();
  await applyBaseSetup(f.base, MANIFEST);
  const port = createBaseSdkPort(f.base);
  await joinWorkspace(port, await port.resolveActor("ou_a"));
  const members = f.tables.find((t) => t.name === "成员");
  const activeId = members.metas.find((m) => m.name === "active").id;
  for (const [rid, rec] of members.records) members.records.set(rid, { ...rec, [activeId]: false });
  const again = await port.resolveActor("ou_a");
  assert.equal(again.canJoin, false);
  assert.equal((await joinWorkspace(port, again)).reason, "member_inactive");
});

test("F1 review upgrade adds only the business key and preserves every legacy row", async () => {
  const old = structuredClone(MANIFEST);
  const reviews = old.tables.find((t) => t.logical === "reviews");
  reviews.fields = reviews.fields.filter((f) => f.logical !== "business_id");
  const { base, tables } = emptyBase();
  await applyBaseSetup(base, old);
  const table = tables.find((t) => t.name === "复盘");
  for (const text of ["上次", "这次"]) await table.addRecord({ fields: { [table.metas[0].id]: [{ text }] } });
  const before = structuredClone(table.records);
  const plan = classifySetupPlan(MANIFEST, await planBaseSetup(base, MANIFEST));
  assert.equal(plan.upgrade, true);
  assert.deepEqual(plan.extraSteps, [{ op: "create_field", table: "复盘", field: { name: "business_id", type: "text" } }]);
  assert.equal((await createBaseSdkPort(base).listReviews()).length, 2);
  assert.equal((await applyBaseSetup(base, MANIFEST)).steps.length, 0);
  assert.deepEqual(table.records, before);
  assert.deepEqual((await createBaseSdkPort(base).listReviews()).map((r) => r.conclusion), ["上次", "这次"]);
});
