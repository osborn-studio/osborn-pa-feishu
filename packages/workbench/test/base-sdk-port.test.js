import { test } from "node:test";
import assert from "node:assert/strict";
import { createBaseSdkPort, canonicalByOperation, readText, readSelect } from "../src/base-sdk-port.js";
import { scheduleGoal, rescheduleBlock, cancelBlock, completeBlock, reconcile, createGoal, updateGoalPriority, createProject, updateProjectInputs, pinProject, unpinProject, addStakeholder, recordReview } from "../../rules/src/commands.js";
import { createMemoryPort } from "../../rules/src/memory-port.js";
import { generateSeriesWindow } from "../../rules/src/series-run.js";
import { MANIFEST } from "../../schema/manifest.js";
import { applyBaseSetup } from "../src/base-setup.js";
import { emptyBase } from "./fake-base.js";

// Fake of the Base JS SDK subset the port uses, with the SDK's cell shapes:
// text = segments, select = {id,text}, user = [{id,name}], link = {recordIds,tableId}, datetime = ms.
function fakeBase() {
  let n = 0;
  const id = (p) => `${p}${String(++n).padStart(4, "0")}`;
  const tables = new Map();
  const table = (name, fields) => {
    const metas = fields.map(([fname, type, options]) => ({
      id: id("fld"), name: fname, type, property: options ? { options: options.map((o) => ({ id: id("opt"), name: o })) } : {},
    }));
    const t = {
      id: id("tbl"), name, metas, records: new Map(), hooks: {},
      async getFieldMetaList() { return structuredClone(metas); },
      async getRecords({ pageSize = 200, pageToken } = {}) {
        const all = [...t.records.entries()].map(([recordId, f]) => ({ recordId, fields: structuredClone(f) }));
        const start = pageToken ? all.findIndex((r) => r.recordId === pageToken) : 0;
        const page = all.slice(start, start + pageSize);
        const next = all[start + pageSize];
        return { total: all.length, hasMore: Boolean(next), pageToken: next?.recordId, records: page };
      },
      async addRecord({ fields: f }) {
        if (t.hooks.beforeAdd) await t.hooks.beforeAdd();
        const rid = t.hooks.nextId ? t.hooks.nextId() : id("rec");
        t.records.set(rid, structuredClone(f));
        return rid;
      },
      async setRecord(rid, { fields: f }) {
        if (t.hooks.beforeSet) await t.hooks.beforeSet(rid);
        t.records.set(rid, { ...t.records.get(rid), ...structuredClone(f) });
        return rid;
      },
    };
    tables.set(name, t);
    return t;
  };
  const fid = (t, name) => t.metas.find((m) => m.name === name).id;
  const opt = (t, name, text) => ({ id: t.metas.find((m) => m.name === name).property.options.find((o) => o.name === text).id, text });
  const txt = (s) => [{ type: "text", text: s }];

  const members = table("成员", [["display_label", 1], ["business_id", 1], ["account", 11], ["product_role", 3, ["admin", "project_admin", "member", "guest"]], ["active", 7]]);
  const projects = table("项目", [
    ["title", 1], ["business_id", 1], ["owner", 11], ["attention_state", 3, ["active", "watch", "parked", "archived"]], ["revision", 2],
    ["lifecycle", 3, ["not_started", "in_progress", "completed"]], ["outcome_text", 1], ["due_date", 5],
    ["importance_manual", 2], ["urgency_manual", 2], ["importance_reason", 1], ["urgency_reason", 1],
    ["next_review", 5], ["review_cadence_days", 2], ["pinned_tier", 3, ["P0", "P1", "P2", "P3"]],
    ["pinned_quadrant", 3, ["important_urgent", "important_not_urgent", "not_important_urgent", "not_important_not_urgent"]],
    ["pin_reason", 1], ["last_operation_key", 1],
  ]);
  table("相关人", [
    ["label", 1], ["business_id", 1], ["project", 18], ["influence", 2],
    ["sentiment", 3, ["supportive", "neutral", "blocked"]], ["next_touchpoint", 5],
  ]);
  const goals = table("目标任务", [
    ["title", 1], ["business_id", 1], ["project", 18], ["accountable_owner", 11], ["assignees", 11], ["visibility", 3, ["private", "project"]],
    ["status", 3, ["not_started", "in_progress", "done", "stalled"]], ["bucket", 3, ["inbox", "today", "tomorrow", "this_week"]],
    ["last_shift_date", 5], ["due_date", 5], ["archived", 7],
    ["importance_manual", 2], ["urgency_manual", 2], ["last_operation_key", 1], ["revision", 2],
  ]);
  const blocks = table("时间安排", [["title", 1], ["business_id", 1], ["goal", 18], ["owner", 11], ["start_at", 5], ["end_at", 5], ["all_day", 7], ["timezone", 1], ["state", 3, ["planned", "done", "cancelled"]], ["operation_key", 1], ["last_operation_key", 1], ["source", 3, ["workbench_drag", "workbench_form", "import"]], ["revision", 2]]);
  table("数据表", [["文本", 1]]);

  const me = { id: "ou_me", name: "测试用户" };
  members.records.set("recM", { [fid(members, "display_label")]: txt("我"), [fid(members, "account")]: [me], [fid(members, "product_role")]: opt(members, "product_role", "member"), [fid(members, "active")]: true });
  projects.records.set("recP", { [fid(projects, "title")]: txt("合成项目"), [fid(projects, "owner")]: [me], [fid(projects, "attention_state")]: opt(projects, "attention_state", "active"), [fid(projects, "revision")]: 1 });
  goals.records.set("recG", {
    [fid(goals, "title")]: txt("合成目标"), [fid(goals, "project")]: { text: "合成项目", type: "text", recordIds: ["recP"], tableId: projects.id },
    [fid(goals, "accountable_owner")]: [me], [fid(goals, "visibility")]: opt(goals, "visibility", "project"),
    [fid(goals, "bucket")]: opt(goals, "bucket", "today"), [fid(goals, "archived")]: false,
    [fid(goals, "importance_manual")]: 80, [fid(goals, "urgency_manual")]: 40, [fid(goals, "revision")]: 1,
  });
  return {
    me, tables, fid, txt,
    base: {
      async getTableMetaList() { return [...tables.values()].map((t) => ({ id: t.id, name: t.name })); },
      async getTableById(id) { const t = [...tables.values()].find((x) => x.id === id); if (!t) throw new Error(`no table ${id}`); return t; },
    },
  };
}

const T = (s) => Date.parse(`2026-11-04T${s}:00+08:00`);
const setup = async () => {
  const f = fakeBase();
  const port = createBaseSdkPort(f.base);
  const actor = { ...(await port.resolveActor(f.me.id)), source: "workbench_drag" };
  return { f, port, actor, blocks: f.tables.get("时间安排") };
};

test("codec reads SDK cell shapes", () => {
  assert.equal(readText([{ type: "text", text: "甲" }, { type: "url", text: "乙", link: "x" }]), "甲乙");
  assert.equal(readText(null), "");
  assert.equal(readSelect({ id: "o1", text: "today" }), "today");
  assert.equal(readSelect(null), null);
});

test("resolves the viewing user from the members table; unknown users are read-only", async () => {
  const { f, port, actor } = await setup();
  assert.equal(actor.role, "member");
  assert.deepEqual(actor.projectIds, ["recP"]);
  assert.equal(actor.registered, true);
  const stranger = await port.resolveActor("ou_other");
  assert.equal(stranger.role, "guest");
  assert.equal(stranger.registered, false);
  assert.ok(f);
});

test("reads goals with links, owners, selects and numbers", async () => {
  const { port } = await setup();
  const [g] = await port.listGoals();
  assert.deepEqual(
    { id: g.id, title: g.title, ownerId: g.ownerId, projectId: g.projectId, visibility: g.visibility, bucket: g.bucket, importanceManual: g.importanceManual, archived: g.archived },
    { id: "recG", title: "合成目标", ownerId: "ou_me", projectId: "recP", visibility: "project", bucket: "today", importanceManual: 80, archived: false },
  );
});

for (const tokens of [[undefined], ["a", "a"], ["a", "b", "a"]]) {
  test(`SDK scan rejects incomplete pages with ${tokens.length === 1 ? "no token" : "repeated token " + tokens.join(",")}`, async () => {
    const { port, blocks } = await setup();
    let page = 0;
    blocks.getRecords = async () => {
      assert.ok(page < tokens.length, "scan continued past the invalid page");
      return { records: [], hasMore: true, pageToken: tokens[page++] };
    };
    await assert.rejects(port.listTimeBlocks(), /时间安排.*未读完/);
  });
}

test("SDK creates and shifts goals at instance midnight across a timezone offset change", async (t) => {
  const f = fakeBase();
  const tz = "America/Los_Angeles";
  t.mock.method(Date, "now", () => Date.parse("2026-11-02T03:00:00Z")); // Nov 1 locally
  const port = createBaseSdkPort(f.base, { tz });
  const actor = await port.resolveActor(f.me.id);
  const goals = f.tables.get("目标任务");
  const date = f.fid(goals, "last_shift_date");
  assert.equal((await port.getGoal("recG")).lastShiftDate, null);
  const { goal } = await createGoal(port, actor, { title: "写周报", bucket: "tomorrow", operationKey: "new" });
  assert.equal(goal.lastShiftDate, "2026-11-01");
  assert.equal(goals.records.get(goal.id)[date], Date.parse("2026-11-01T00:00:00-07:00"));

  const patch = { bucket: "today", lastShiftDate: "2026-11-02" };
  const key = `shift:${goal.id}:2026-11-02`;
  const updated = { ...goal, ...patch, revision: 2 };
  assert.deepEqual(await port.updateGoalIfRevision(key, goal.id, 1, patch), { duplicate: false, goal: updated });
  const cells = goals.records.get(goal.id);
  assert.equal(cells[date], Date.parse("2026-11-02T00:00:00-08:00"));
  assert.equal(cells[f.fid(goals, "bucket")].text, "today");
  assert.equal(readText(cells[f.fid(goals, "last_operation_key")]), key);
  const reopened = createBaseSdkPort(f.base, { tz });
  assert.deepEqual(await reopened.updateGoalIfRevision(key, goal.id, 1, patch), { duplicate: true, goal: updated });
  assert.deepEqual((await reopened.listGoals()).find((g) => g.id === goal.id), updated);
});

test("SDK goal updates map both scores, preserve other cells and check the key before the revision", async () => {
  const { port, f } = await setup();
  const goals = f.tables.get("目标任务");
  const before = goals.records.get("recG");
  const patch = { importanceManual: 100, urgencyManual: 0 };
  const goal = { ...await port.getGoal("recG"), ...patch, revision: 2 };
  let writes = 0;
  goals.hooks.beforeSet = () => { writes++; };
  assert.deepEqual(await port.updateGoalIfRevision("edit", "recG", 1, patch), { duplicate: false, goal });
  assert.deepEqual(goals.records.get("recG"), {
    ...before, [f.fid(goals, "importance_manual")]: 100, [f.fid(goals, "urgency_manual")]: 0,
    [f.fid(goals, "revision")]: 2, [f.fid(goals, "last_operation_key")]: f.txt("edit"),
  });
  const reopened = createBaseSdkPort(f.base);
  assert.deepEqual(await reopened.updateGoalIfRevision("edit", "recG", 1, patch), { duplicate: true, goal });
  assert.deepEqual(await reopened.updateGoalIfRevision("stale", "recG", 1, { urgencyManual: 99 }), { conflict: true, goal });
  assert.deepEqual(await reopened.listGoals(), [goal]);
  assert.equal(writes, 1);
});

test("both ports reconcile failed and lost goal updates, then retry exactly once", async () => {
  const { port: sdk, actor } = await setup();
  const memory = createMemoryPort({ goals: await sdk.listGoals() });
  const args = { goalId: "recG", operationKey: "adjust", expectedRevision: 1, importanceManual: 0, urgencyManual: 50 };
  for (const port of [memory, sdk]) {
    port.faults.failNextBeforeCommit = true;
    assert.equal((await updateGoalPriority(port, actor, args)).status, "unknown");
    assert.equal((await reconcile(port, "adjust")).status, "not_committed");
    port.faults.loseNextResponse = true;
    assert.equal((await updateGoalPriority(port, actor, args)).status, "unknown");
    const rec = await reconcile(port, "adjust");
    assert.equal(rec.status, "duplicate");
    assert.equal(rec.goal.revision, 2);
    assert.deepEqual(await updateGoalPriority(port, actor, args), rec);
    assert.deepEqual(await port.getGoal("recG"), rec.goal);
  }
});

test("SDK goal update reports a conflicting writer seen on read-back", async () => {
  const { port, f } = await setup();
  const goals = f.tables.get("目标任务");
  const set = goals.setRecord;
  goals.setRecord = async (id, data) => {
    await set(id, data);
    await set(id, { fields: { [f.fid(goals, "last_operation_key")]: f.txt("other"), [f.fid(goals, "urgency_manual")]: 90 } });
  };
  const r = await port.updateGoalIfRevision("mine", "recG", 1, { urgencyManual: 0 });
  assert.equal(r.conflict, true);
  assert.equal(r.goal.urgencyManual, 90);
});

test("drag a goal: one block written in SDK shapes, read back, goal untouched", async () => {
  const { f, port, actor, blocks } = await setup();
  const r = await scheduleGoal(port, actor, { goalId: "recG", startMs: T("09:00"), endMs: T("10:00"), operationKey: "drag:1" });
  assert.equal(r.status, "committed");
  assert.equal(blocks.records.size, 1);
  const [cells] = [...blocks.records.values()];
  assert.deepEqual(cells[f.fid(blocks, "title")], f.txt("合成目标"));
  assert.deepEqual(cells[f.fid(blocks, "owner")], [{ id: "ou_me" }]);
  assert.deepEqual(cells[f.fid(blocks, "goal")].recordIds, ["recG"]);
  assert.equal(cells[f.fid(blocks, "start_at")], T("09:00"));
  assert.equal(cells[f.fid(blocks, "state")].text, "planned");
  assert.equal(cells[f.fid(blocks, "source")].text, "workbench_drag");
  assert.equal(r.block.revision, 1);
  assert.equal((await port.getGoal("recG")).revision, 1);
});

test("same operation key again → duplicate, still one row", async () => {
  const { port, actor, blocks } = await setup();
  const args = { goalId: "recG", startMs: T("09:00"), endMs: T("10:00"), operationKey: "form:1" };
  await scheduleGoal(port, actor, args);
  assert.equal((await scheduleGoal(port, actor, args)).status, "duplicate");
  assert.equal(blocks.records.size, 1);
});

test("two clients race on one key: the loser cancels its own row and returns the planned winner", async () => {
  const { port, actor, blocks, f } = await setup();
  const fieldOp = f.fid(blocks, "operation_key");
  const ids = ["rec0001", "rec9999"]; // the other client gets the lower id
  blocks.hooks.nextId = () => ids.shift();
  // The other client inserts the same key between our pre-check and our insert.
  blocks.hooks.beforeAdd = async () => {
    blocks.hooks.beforeAdd = null;
    blocks.records.set(ids.shift(), { [fieldOp]: f.txt("drag:race"), [f.fid(blocks, "start_at")]: T("09:00"), [f.fid(blocks, "end_at")]: T("10:00") });
  };
  const r = await scheduleGoal(port, actor, { goalId: "recG", startMs: T("09:00"), endMs: T("10:00"), operationKey: "drag:race" });
  assert.equal(r.status, "duplicate");
  assert.equal(r.block.id, "rec0001");
  assert.equal(blocks.records.size, 2, "atomicCreate=false: the platform allowed a second row");
  assert.equal(readSelect(blocks.records.get("rec9999")[f.fid(blocks, "state")]), "cancelled");
  assert.equal(r.block.state, "planned");
  assert.deepEqual(await port.listTimeBlocks(), [r.block], "reads converge to the canonical row");
});

test("reschedule with current revision commits and records last_operation_key", async () => {
  const { port, actor } = await setup();
  const { block } = await scheduleGoal(port, actor, { goalId: "recG", startMs: T("09:00"), endMs: T("10:00"), operationKey: "drag:2" });
  const r = await rescheduleBlock(port, actor, { blockId: block.id, startMs: T("11:00"), endMs: T("12:00"), expectedRevision: 1, operationKey: "move:1" });
  assert.equal(r.status, "committed");
  assert.equal(r.block.revision, 2);
  assert.equal(r.block.startMs, T("11:00"));
  const again = await rescheduleBlock(port, actor, { blockId: block.id, startMs: T("11:00"), endMs: T("12:00"), expectedRevision: 1, operationKey: "move:1" });
  assert.equal(again.status, "duplicate", "retrying the same update is recognised");
});

test("stale revision → conflict before writing; newer value kept", async () => {
  const { port, actor } = await setup();
  const { block } = await scheduleGoal(port, actor, { goalId: "recG", startMs: T("09:00"), endMs: T("10:00"), operationKey: "drag:3" });
  await rescheduleBlock(port, actor, { blockId: block.id, startMs: T("11:00"), endMs: T("12:00"), expectedRevision: 1, operationKey: "move:other" });
  const r = await cancelBlock(port, actor, { blockId: block.id, expectedRevision: 1, operationKey: "cancel:stale" });
  assert.equal(r.status, "conflict");
  const now = await port.getTimeBlock(block.id);
  assert.equal(now.state, "planned");
  assert.equal(now.startMs, T("11:00"));
});

test("concurrent writer detected on read-back → conflict", async () => {
  const { port, actor, blocks, f } = await setup();
  const { block } = await scheduleGoal(port, actor, { goalId: "recG", startMs: T("09:00"), endMs: T("10:00"), operationKey: "drag:4" });
  const orig = blocks.setRecord;
  blocks.setRecord = async (rid, v) => {
    await orig(rid, v);
    await orig(rid, { fields: { [f.fid(blocks, "last_operation_key")]: f.txt("move:theirs"), [f.fid(blocks, "revision")]: 2 } });
    return rid;
  };
  const r = await cancelBlock(port, actor, { blockId: block.id, expectedRevision: 1, operationKey: "cancel:mine" });
  assert.equal(r.status, "conflict");
});

test("faults: lost response reconciles to duplicate; failure before commit reconciles to not_committed", async () => {
  const { port, actor, blocks } = await setup();
  port.faults.loseNextResponse = true;
  const lost = await scheduleGoal(port, actor, { goalId: "recG", startMs: T("09:00"), endMs: T("10:00"), operationKey: "drag:lost" });
  assert.equal(lost.status, "unknown");
  assert.equal((await reconcile(port, "drag:lost")).status, "duplicate");
  port.faults.failNextBeforeCommit = true;
  const failed = await scheduleGoal(port, actor, { goalId: "recG", startMs: T("13:00"), endMs: T("14:00"), operationKey: "drag:fail" });
  assert.equal(failed.status, "unknown");
  assert.equal((await reconcile(port, "drag:fail")).status, "not_committed");
  assert.equal(blocks.records.size, 1);
});

test("an SDK error during a write is reported as unknown, not as failure", async () => {
  const { port, actor, blocks } = await setup();
  blocks.addRecord = async () => { throw new Error("network"); };
  const r = await scheduleGoal(port, actor, { goalId: "recG", startMs: T("09:00"), endMs: T("10:00"), operationKey: "drag:net" });
  assert.equal(r.status, "unknown");
  assert.match(r.reason, /network/);
});

test("canonical row is the lowest record id", () => {
  const m = canonicalByOperation([{ id: "rec5", operationKey: "k" }, { id: "rec2", operationKey: "k" }, { id: "rec9", operationKey: "j" }]);
  assert.equal(m.get("k").id, "rec2");
  assert.equal(m.get("j").id, "rec9");
});

test("loadSchema names the SDK call that hangs and reports each step", async () => {
  const f = fakeBase();
  f.tables.get("目标任务").getFieldMetaList = () => new Promise(() => {});
  const steps = [];
  const port = createBaseSdkPort(f.base, { callTimeoutMs: 30, onStep: (s) => steps.push(s) });
  await assert.rejects(port.loadSchema(), /读取字段 目标任务 getFieldMetaList 超时/);
  assert.deepEqual(steps.map((s) => `${s.ok ? "ok" : "fail"} ${s.what}`), [
    "ok 读取表列表 getTableMetaList",
    "ok 打开表 成员 getTableById", "ok 读取字段 成员 getFieldMetaList",
    "ok 打开表 项目 getTableById", "ok 读取字段 项目 getFieldMetaList",
    "ok 打开表 目标任务 getTableById", "fail 读取字段 目标任务 getFieldMetaList",
  ]);
});

test("loadSchema names a missing table and lists the ones present", async () => {
  const f = fakeBase();
  f.tables.delete("时间安排");
  await assert.rejects(createBaseSdkPort(f.base).loadSchema(), /缺少数据表：时间安排（现有：成员、项目、相关人、目标任务、数据表）/);
});

test("an edit made directly in the table (revision unchanged) → conflict when the caller passes its snapshot", async () => {
  const { port, actor, blocks, f } = await setup();
  const { block } = await scheduleGoal(port, actor, { goalId: "recG", startMs: T("09:00"), endMs: T("10:00"), operationKey: "drag:5" });
  const seen = { startMs: block.startMs, endMs: block.endMs, state: block.state };
  // Hand edit in the Base grid: only the times change, revision stays 1.
  await blocks.setRecord(block.id, { fields: { [f.fid(blocks, "start_at")]: T("14:00"), [f.fid(blocks, "end_at")]: T("15:00") } });
  const r = await cancelBlock(port, actor, { blockId: block.id, expectedRevision: 1, expected: seen, operationKey: "cancel:after-hand-edit" });
  assert.equal(r.status, "conflict");
  const now = await port.getTimeBlock(block.id);
  assert.equal(now.state, "planned");
  assert.equal(now.startMs, T("14:00"), "the hand edit is kept");
  const fresh = { startMs: now.startMs, endMs: now.endMs, state: now.state };
  const ok = await cancelBlock(port, actor, { blockId: block.id, expectedRevision: 1, expected: fresh, operationKey: "cancel:fresh" });
  assert.equal(ok.status, "committed", "a caller that saw the current values may write");
});

test("createGoal writes one goal in SDK shapes owned by the viewer; same key → duplicate", async () => {
  const { f, port, actor } = await setup();
  const goalsT = f.tables.get("目标任务");
  const a = await createGoal(port, actor, { title: "试用目标", bucket: "today", visibility: "private", operationKey: "goal-op-1" });
  assert.equal(a.status, "committed");
  assert.equal(a.goal.title, "试用目标");
  assert.equal(a.goal.ownerId, f.me.id);
  assert.equal(a.goal.bucket, "today");
  assert.equal(a.goal.visibility, "private");
  const raw = goalsT.records.get(a.goal.id);
  assert.deepEqual(raw[f.fid(goalsT, "accountable_owner")], [{ id: f.me.id }]);
  assert.equal(readText(raw[f.fid(goalsT, "business_id")]), "g:goal-op-1");
  const again = await createGoal(port, actor, { title: "试用目标", bucket: "today", operationKey: "goal-op-1" });
  assert.equal(again.status, "duplicate");
  assert.equal(goalsT.records.size, 2);
});

test("project and stakeholder rows round-trip through both ports in the instance timezone", async () => {
  const f = fakeBase();
  const tz = "America/Los_Angeles";
  const sdk = createBaseSdkPort(f.base, { tz });
  const memory = createMemoryPort({}, { tz });
  const row = {
    title: "试点", ownerId: f.me.id, lifecycle: "in_progress", attentionState: "watch", outcomeText: "上线",
    dueDate: "2026-11-01", importanceManual: 0, urgencyManual: 100, importanceReason: "原因一", urgencyReason: "原因二",
    nextReview: "2026-11-04", reviewCadenceDays: 7, pinnedTier: "P2", pinnedQuadrant: "important_urgent", pinReason: "试验",
  };
  for (const port of [memory, sdk]) {
    const { created, project } = await port.createProjectOnce("new", row);
    assert.equal(created, true);
    assert.deepEqual(project, { ...row, id: project.id, businessId: "p:new", revision: 1 });
    assert.deepEqual(await port.createProjectOnce("new", { ...row, title: "忽略" }), { created: false, project });
    assert.deepEqual((await port.listProjects()).filter((p) => p.businessId), [project]);
    const person = { label: "渠道代表", projectId: project.id, sentiment: "blocked", influence: 90, nextTouchpoint: "2026-10-31" };
    const { stakeholder } = await port.createStakeholderOnce("add", person);
    assert.deepEqual(stakeholder, { ...person, id: stakeholder.id, businessId: "s:add" });
    assert.deepEqual(await port.createStakeholderOnce("add", person), { created: false, stakeholder });
    assert.deepEqual(await port.listStakeholders(), [stakeholder]);
    const patch = { dueDate: null, nextReview: "2026-12-01", urgencyManual: 0, pinnedTier: null, pinnedQuadrant: null, pinReason: "" };
    const result = { ...project, ...patch, revision: 2 };
    assert.deepEqual(await port.updateProjectIfRevision("edit", project.id, 1, patch), { duplicate: false, project: result });
    assert.deepEqual(await port.updateProjectIfRevision("edit", project.id, 1, patch), { duplicate: true, project: result });
    assert.deepEqual(await port.updateProjectIfRevision("other", project.id, 1, patch), { conflict: true, project: result });
    assert.deepEqual(await port.getProject(project.id), result);
  }
  const projects = f.tables.get("项目");
  const people = f.tables.get("相关人");
  const [person] = await sdk.listStakeholders();
  const cells = projects.records.get(person.projectId);
  assert.equal(cells[f.fid(projects, "due_date")], null);
  assert.equal(cells[f.fid(projects, "next_review")], Date.parse("2026-12-01T00:00:00-08:00"));
  assert.equal(readText(cells[f.fid(projects, "last_operation_key")]), "edit");
  const contact = people.records.get(person.id);
  assert.equal(contact[f.fid(people, "next_touchpoint")], Date.parse("2026-10-31T00:00:00-07:00"));
  assert.deepEqual(contact[f.fid(people, "project")].recordIds, [person.projectId]);
  assert.equal(contact[f.fid(people, "project")].tableId, projects.id);
  assert.ok((await sdk.resolveActor(f.me.id)).projectIds.includes(person.projectId));
});

test("SDK project commands reconcile lost responses, retry with the same key and clear pins", async () => {
  const { port, actor, f } = await setup();
  const edit = { projectId: "recP", expectedRevision: 1 };
  for (const [command, args, kind] of [
    [createProject, { operationKey: "new", title: "新建", dueDate: "2026-11-04" }, "project"],
    [updateProjectInputs, { ...edit, operationKey: "edit", importanceManual: 90, nextReview: "2026-11-04" }, "project"],
    [pinProject, { ...edit, operationKey: "pin", expectedRevision: 2, tier: "P0", reason: "关键" }, "project"],
    [unpinProject, { ...edit, operationKey: "clear", expectedRevision: 3 }, "project"],
    [addStakeholder, { ...edit, operationKey: "add", label: "客户代表" }, "stakeholder"],
  ]) {
    port.faults.loseNextResponse = true;
    assert.equal((await command(port, actor, args)).status, "unknown");
    const rec = await reconcile(port, args.operationKey);
    assert.equal(rec.status, "duplicate");
    const retry = await command(port, actor, args);
    assert.equal(retry.status, "duplicate");
    assert.deepEqual(rec[kind], retry[kind]);
  }
  const current = await port.getProject(edit.projectId);
  assert.equal(current.revision, 4);
  assert.equal(current.pinnedTier, null);
  assert.equal(current.pinReason, "");
  assert.equal(current.importanceManual, 90);
  assert.equal(f.tables.get("项目").records.size, 2);
  assert.equal(f.tables.get("相关人").records.size, 1);
  assert.equal(f.tables.get("项目").records.get(edit.projectId)[f.fid(f.tables.get("项目"), "next_review")], T("00:00"));
});

test("SDK detects project write races and counts concurrent duplicate stakeholders only once", async () => {
  const { port, f } = await setup();
  const projects = f.tables.get("项目");
  const set = projects.setRecord;
  projects.setRecord = async (id, data) => {
    await set(id, data);
    await set(id, { fields: { [f.fid(projects, "last_operation_key")]: f.txt("other") } });
  };
  assert.ok((await port.updateProjectIfRevision("mine", "recP", 1, { importanceManual: 30 })).conflict);
  const people = f.tables.get("相关人");
  people.hooks.beforeAdd = async () => {
    people.records.set("rec0000", { [f.fid(people, "business_id")]: f.txt("s:add") });
  };
  const r = await port.createStakeholderOnce("add", { label: "测试", projectId: "recP" });
  assert.equal(r.created, false);
  assert.equal(r.stakeholder.id, "rec0000");
  assert.equal(r.stakeholder.sentiment, null, "a blank attitude must not add neutral heat");
  assert.equal(people.records.size, 2);
  assert.deepEqual(await port.listStakeholders(), [r.stakeholder]);
});

test("series are optional in an older Base", async () => {
  const { port, actor, blocks } = await setup();
  assert.deepEqual(await port.listSeries(), []);
  assert.deepEqual(await generateSeriesWindow(port, actor, "2026-11-01"), { created: 0, failed: 0 });
  assert.equal(blocks.records.size, 0);
});

test("series and occurrence fields survive reloads in both ports, including revision and operation checks", async () => {
  const { base } = emptyBase();
  await applyBaseSetup(base, MANIFEST, { timezone: "America/Los_Angeles" });
  const sdk = createBaseSdkPort(base);
  let saved;
  const memory = () => createMemoryPort({}, { store: { load: () => saved, save: (s) => { saved = s; } } });
  const row = {
    seriesId: "review", generation: 2, title: "复盘", goalId: "goal", ownerId: "owner",
    frequency: "weekly", timezone: "America/Los_Angeles", startLocal: "2026-11-01T09:00", allDay: false,
    durationMinutes: 30, allDaySpanDays: null, endMode: "date", until: "2026-12-01",
    retiredFrom: null, supersedes: "review#g1@2026-11-01", generatedUntil: null,
  };
  for (const port of [memory(), sdk]) {
    const { created, series } = await port.createSeriesOnce("split:review:2", row);
    assert.equal(created, true);
    for (const [k, v] of Object.entries(row)) assert.equal(series[k], v, k);
    assert.equal(series.revision, 1);
    assert.deepEqual(await port.createSeriesOnce("split:review:2", { ...row, title: "忽略" }), { created: false, series });
    assert.deepEqual(await port.createSeriesOnce("other", row), { created: false, series });
    const patch = { generatedUntil: "2026-11-01", retiredFrom: "2026-11-02" };
    const updated = await port.updateSeriesIfRevision("retire", series.id, 1, patch);
    assert.equal(updated.duplicate, false);
    assert.equal(updated.series.revision, 2);
    assert.equal(updated.series.generatedUntil, patch.generatedUntil);
    assert.equal(updated.series.retiredFrom, patch.retiredFrom);
    const again = port === sdk ? createBaseSdkPort(base) : memory();
    assert.deepEqual(await again.listSeries(), [updated.series]);
    assert.equal((await again.updateSeriesIfRevision("retire", series.id, 1, patch)).duplicate, true);
    assert.equal((await again.updateSeriesIfRevision("stale", series.id, 1, patch)).conflict, true);
    for (const key of ["split:review:2", "retire"]) assert.deepEqual((await reconcile(again, key)).series, updated.series);

    const occurrenceKey = "review#g2@2026-11-01";
    const { block } = await again.createTimeBlockOnce(`occ:${occurrenceKey}`, {
      title: row.title, ownerId: row.ownerId, goalId: row.goalId, startMs: T("09:00"), endMs: T("09:30"),
      seriesId: series.id, occurrenceKey, recurrenceException: "moved", source: "generator",
    });
    assert.equal(block.seriesId, series.id);
    assert.equal(block.occurrenceKey, occurrenceKey);
    assert.equal(block.recurrenceException, "moved");
    assert.equal(block.source, "generator");
    const changed = { seriesId: series.id, occurrenceKey, state: "cancelled", recurrenceException: "cancelled" };
    await again.updateTimeBlockIfRevision("cancel", block.id, 1, changed);
    const read = await port.getTimeBlock(block.id);
    for (const [k, v] of Object.entries(changed)) assert.equal(read[k], v, k);
  }
  const { series, goals, timeBlocks } = await sdk.loadSchema();
  const [cells] = series.table.records.values();
  const cell = (name) => cells[series.fields.get(name).id];
  assert.equal(cell("goal").tableId, goals.id);
  assert.deepEqual(cell("owner"), [{ id: "owner" }]);
  assert.equal(cell("generated_until"), Date.parse("2026-11-01T00:00:00-07:00"));
  assert.equal(cell("retired_from"), Date.parse("2026-11-02T00:00:00-08:00"));
  const [block] = timeBlocks.table.records.values();
  assert.equal(block[timeBlocks.fields.get("series").id].tableId, series.id);
  assert.equal(block[timeBlocks.fields.get("recurrence_exception").id].text, "cancelled");
});

test("both ports round-trip reviews, preserve undated rows, deduplicate by key and reconcile on reload", async () => {
  const { base } = emptyBase();
  const tz = "America/Los_Angeles";
  await applyBaseSetup(base, MANIFEST, { timezone: tz });
  const sdk = createBaseSdkPort(base);
  let saved;
  const memory = () => createMemoryPort({}, {
    store: { load: () => saved, save: (s) => { saved = s; } }, tz, reviewerLabels: new Map([["a", "甲"]]),
  });
  const row = {
    projectId: "p", conclusion: "试点继续\n下周回访", reviewedAt: Date.parse("2026-11-01T06:59:00Z"),
    reviewerId: "a", nextReview: "2026-11-02",
  };
  for (const port of [memory(), sdk]) {
    const { created, review } = await port.createReviewOnce("one", row);
    assert.equal(created, true);
    assert.deepEqual(review, { ...row, id: review.id, businessId: "r:one" });
    assert.deepEqual(await port.createReviewOnce("one", { ...row, conclusion: "忽略" }), { created: false, review });
    const { review: second } = await port.createReviewOnce("two", { ...row, nextReview: null, reviewerId: null });
    const again = port === sdk ? createBaseSdkPort(base) : memory();
    assert.deepEqual(await again.listReviews(), [review, { ...second, nextReview: null, reviewerId: null }]);
    assert.deepEqual((await reconcile(again, "one")).review, review);
    if (port !== sdk) assert.equal(again.reviewerLabel("a"), "甲");
    assert.equal(again.reviewerLabel("missing"), undefined);
  }
  const { reviews, projects } = await sdk.loadSchema();
  const [cells] = reviews.table.records.values();
  const field = (name) => reviews.fields.get(name).id;
  assert.equal(readText(cells[field("business_id")]), "r:one");
  assert.deepEqual(cells[field("project")].recordIds, ["p"]);
  assert.equal(cells[field("project")].tableId, projects.id);
  assert.deepEqual(cells[field("reviewer")], [{ id: "a" }]);
  assert.equal(cells[field("reviewed_at")], row.reviewedAt);
  assert.equal(cells[field("next_review")], Date.parse("2026-11-02T00:00:00-08:00"));
  cells[field("reviewer")][0].name = "甲";
  reviews.table.records.set("rec000", { ...cells, [field("conclusion")]: [{ text: "首" }, { text: "选" }] });
  const canonical = await sdk.listReviews();
  assert.equal(canonical.length, 2);
  assert.equal(canonical.find((r) => r.businessId === "r:one").conclusion, "首选");
  assert.equal(sdk.reviewerLabel("a"), "甲");
  assert.equal((await sdk.createReviewOnce("one", row)).review.id, "rec000");
});

test("F0 keeps the SDK usable without a reviews table", async () => {
  const { port } = await setup();
  assert.deepEqual(await port.listReviews(), []);
  assert.equal((await reconcile(port, "not-saved")).status, "not_committed");
});

test("lost review responses reconcile by business id after reload in both ports", async () => {
  const { base } = emptyBase();
  await applyBaseSetup(base, MANIFEST);
  for (const port of [createMemoryPort(), createBaseSdkPort(base)]) {
    const actor = { role: "member", userId: "user" };
    const { project } = await port.createProjectOnce("p", { title: "项目", ownerId: "user", reviewCadenceDays: 7 });
    const input = { projectId: project.id, now: T("09:00"), operationKey: "lost", conclusion: "已回访" };
    port.faults.failNextBeforeCommit = true;
    assert.equal((await recordReview(port, actor, input)).status, "unknown");
    assert.equal((await reconcile(port, "lost")).status, "not_committed");
    port.faults.loseNextResponse = true;
    assert.equal((await recordReview(port, actor, input)).status, "unknown");
    const again = port.kind === "base-sdk" ? createBaseSdkPort(base) : createMemoryPort(port.snapshot());
    const rec = await reconcile(again, "lost");
    assert.equal(rec.status, "duplicate");
    assert.equal(rec.review.nextReview, "2026-11-11");
    const retry = await recordReview(again, actor, input);
    assert.equal(retry.status, "duplicate");
    assert.deepEqual(await again.listReviews(), [rec.review]);
  }
});

test("both ports include date-only rows in range reads and preserve their dates when completing them", async () => {
  const { base } = emptyBase();
  const tz = "America/Los_Angeles";
  await applyBaseSetup(base, MANIFEST, { timezone: tz });
  const sdk = createBaseSdkPort(base);
  const { timeBlocks } = await sdk.loadSchema();
  const field = (name) => timeBlocks.fields.get(name).id;
  const startMs = Date.parse("2026-11-01T00:00:00-07:00");
  const secondDay = Date.parse("2026-11-02T00:00:00-08:00");
  const endMs = Date.parse("2026-11-03T00:00:00-08:00");
  const memory = createMemoryPort({}, { tz });
  const input = {
    title: "全天安排", ownerId: "viewer", state: "planned", allDay: true,
    allDayStart: "2026-11-01", allDayEnd: "2026-11-02",
  };
  for (const port of [sdk, memory]) {
    const { block: { id } } = await port.createTimeBlockOnce("two-days", input);
    const [row] = await port.listTimeBlocks({ fromMs: secondDay, toMs: endMs });
    assert.deepEqual([row.id, row.allDay, row.startMs, row.endMs], [id, true, startMs, endMs]);
    assert.deepEqual(await port.listTimeBlocks({ fromMs: endMs }), []);
    assert.deepEqual(await port.listTimeBlocks({ toMs: startMs }), []);
    const receipt = await completeBlock(port, { userId: "viewer", role: "member" }, {
      blockId: id, operationKey: "finish-day", expectedRevision: row.revision, expected: row,
    });
    assert.equal(receipt.status, "committed");
    const after = await port.getTimeBlock(id);
    assert.deepEqual([after.startMs, after.endMs, after.state], [startMs, endMs, "done"]);
  }
  const [stored] = timeBlocks.table.records.values();
  assert.equal(stored[field("start_at")], undefined);
  assert.equal(stored[field("end_at")], undefined);
  assert.equal(stored[field("all_day_start")], startMs);
  assert.equal(stored[field("all_day_end")], secondDay);
});
