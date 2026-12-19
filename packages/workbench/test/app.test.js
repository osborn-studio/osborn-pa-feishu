import { afterEach, test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { emptyBase } from "./fake-base.js";
import { applyBaseSetup, readInstallSnapshot } from "../src/base-setup.js";
import { createBaseSdkPort } from "../src/base-sdk-port.js";
import { MANIFEST } from "../../schema/manifest.js";

const html = readFileSync(new URL("../index.html", import.meta.url), "utf8");
const settled = () => new Promise((resolve) => setImmediate(resolve));

// Only the DOM surface used on startup, switching views and submitting forms.
function element(tag) {
  const children = [];
  let text = "";
  return {
    tagName: tag.toUpperCase(), dataset: {}, style: {}, classList: { add() {}, toggle() {}, remove() {} }, children, hidden: false,
    get textContent() { return text + children.map((el) => typeof el === "string" ? el : el.textContent).join(""); },
    set textContent(value) { children.length = 0; text = String(value); },
    get childElementCount() { return children.length; },
    get valueAsNumber() { return this.value === "" ? NaN : Number(this.value); },
    get validity() { return { valid: Number.isInteger(this.valueAsNumber) && this.valueAsNumber >= this.min && this.valueAsNumber <= this.max }; },
    append(...nodes) {
      for (const node of nodes) if (typeof node !== "string") node.parentElement = this;
      children.push(...nodes);
    },
    remove() { const siblings = this.parentElement.children; siblings.splice(siblings.indexOf(this), 1); },
    focus() { document.activeElement = this; },
    click() { if (!this.disabled) this.onclick(); },
    showModal() { this.open = true; },
    close() { this.open = false; },
    prepend(node) { children.unshift(node); },
    replaceChildren(...nodes) { this.textContent = ""; this.append(...nodes); },
    setAttribute(key, value) { this[key] = value; },
    getAttribute(key) { return this[key]; },
    addEventListener(name, handler) { this["on" + name] = handler; },
    querySelectorAll(selector) {
      const match = (el) => selector === "." + el.className || selector.toUpperCase() === el.tagName;
      return children.flatMap((el) => typeof el === "string" ? [] : [...(match(el) ? [el] : []), ...el.querySelectorAll(selector)]);
    },
    querySelector(selector) { return this.querySelectorAll(selector)[0]; },
  };
}

async function openPage(base, name, width = 1024) {
  const nodes = {};
  for (const [markup, tag, id] of html.matchAll(/<(\w+)[^>]* id="(\w+)"[^>]*>/g)) {
    nodes["#" + id] = Object.assign(element(tag), { hidden: markup.includes(" hidden") });
  }
  const buttons = Object.fromEntries([...html.matchAll(/<button [^>]*aria-controls="(\w+)" aria-pressed="(\w+)"/g)]
    .map(([, id, pressed]) => [id, Object.assign(element("button"), { "aria-controls": id, "aria-pressed": pressed })]));
  const tabs = [...html.matchAll(/<button role="tab" data-view="(\w+)"/g)]
    .map(([, view]) => Object.assign(element("button"), { dataset: { view } }));
  nodes[".layout"] = nodes["#workbench"];
  for (const key of [".log", ".faults", ".weekControls"]) nodes[key] = element("div");
  nodes["#newGoal"].bucket = element("select");
  nodes["#newGoal"].title = element("input");
  nodes["#newGoal"].reset = () => { nodes["#newGoal"].title.value = ""; };
  for (const name of ["date", "start", "end"]) nodes["#scheduleForm"][name] = element("input");
  const form = nodes["#newProject"];
  form.append(element("button"));
  form.elements = { title: element("input"), dueDate: element("input") };
  form.reset = () => { form.elements.title.value = form.elements.dueDate.value = ""; };
  const doc = {
    body: element("body"), createElement: element, querySelector: (selector) => nodes[selector] || doc.body.querySelector(selector),
    querySelectorAll: (selector) => selector === ".views button" ? Object.values(buttons) : selector === ".tabs [role=tab]" ? tabs : [],
  };
  let reloads = 0;
  const timers = [];
  Object.assign(globalThis, {
    document: doc, window: { innerWidth: width, addEventListener() {}, setTimeout(fn, delay) { timers.push({ fn, delay }); } },
    location: { reload() { reloads++; } },
    Option: class { constructor(text, value) { this.textContent = text; this.value = value; } },
    __osbornBitable: base && { base, bridge: { async getUserId() { return "viewer"; } } },
  });
  await import(`../src/app.js?${name}`);
  await settled();
  return { nodes, buttons, tabs, timers, reloads: () => reloads };
}

afterEach(() => {
  for (const key of ["document", "window", "location", "Option", "localStorage", "__osbornBitable"]) delete globalThis[key];
});

test("the sharing guide precedes setup and all views, without a private quick-add option", () => {
  const guide = html.match(/<details class="sharingGuide">([\s\S]*?)<\/details>/);
  assert.ok(guide && guide.index < html.indexOf('id="setup"') && guide.index < html.indexOf("<main"));
  assert.match(guide[1], /<summary>.*只录可共享事项.*私密事项另建个人 Base/);
  assert.match(guide[1], /忙碌.*源表/);
  assert.match(guide[1], /新建空白多维表格[\s\S]*关闭链接分享.*继承[\s\S]*一键创建数据表.*加入并成为管理员/);
  assert.doesNotMatch(html, /私有|仅自己可见|name="private"/);
});

test("personal Base setup, join and quick-add use the new Base and leave the team Base alone", async () => {
  const team = emptyBase();
  await applyBaseSetup(team.base, MANIFEST);
  const teamPort = createBaseSdkPort(team.base);
  await teamPort.addMemberOnce("viewer", "member");
  await teamPort.createGoalOnce("shared", { title: "工作周报", ownerId: "viewer", bucket: "today" });
  const teamWrites = team.writes;
  const { base } = emptyBase();
  const setup = await openPage(base, "personal-setup");
  assert.equal(setup.nodes["#setup"].hidden, false);
  await setup.nodes["#setupRun"].onclick();
  assert.equal(setup.reloads(), 1);
  const join = await openPage(base, "personal-join");
  assert.equal(join.nodes["#joinRun"].textContent, "加入并成为管理员");
  await join.nodes["#joinRun"].onclick();
  assert.equal(join.reloads(), 1);
  const { nodes } = await openPage(base, "personal-ready");
  const form = nodes["#newGoal"];
  assert.equal(form.hidden, false);
  form.title.value = "个人计划";
  await form.onsubmit({ preventDefault() {} });
  assert.equal(form.title.value, "");
  const port = createBaseSdkPort(base);
  assert.equal((await port.resolveActor("viewer")).role, "admin");
  assert.deepEqual((await port.listGoals()).map((g) => [g.title, g.visibility]), [["个人计划", "project"]]);
  assert.deepEqual((await teamPort.listGoals()).map((g) => g.title), ["工作周报"]);
  assert.equal(team.writes, teamWrites);
});

test("Base renders before the shift completes, then refreshes the board with one receipt in the instance timezone", async (t) => {
  t.mock.method(Date, "now", () => Date.parse("2026-11-04T03:00:00Z"));
  const { base } = emptyBase();
  await applyBaseSetup(base, MANIFEST, { timezone: "America/Los_Angeles" });
  const port = createBaseSdkPort(base);
  await port.addMemberOnce("viewer", "member");
  const { goal } = await port.createGoalOnce("due", {
    title: "写周报", ownerId: "viewer", bucket: "tomorrow", lastShiftDate: "2026-11-02",
  });
  const { goals } = await port.loadSchema();
  let release;
  const pending = new Promise((resolve) => { release = resolve; });
  const setRecord = goals.table.setRecord;
  goals.table.setRecord = async (...args) => { await pending; return setRecord(...args); };

  const { nodes } = await openPage(base, "shift");
  assert.match(nodes["#goalList"].textContent, /明日.*写周报/);
  assert.equal(nodes["#log"].childElementCount, 0);
  release();
  await settled();
  assert.match(nodes["#goalList"].textContent, /今日.*写周报/);
  assert.equal((await port.getGoal(goal.id)).lastShiftDate, "2026-11-03");
  assert.equal(nodes["#log"].childElementCount, 1);
  assert.match(nodes["#log"].textContent, /周期迁移：1 个目标已顺延/);

  const again = await openPage(base, "shift-again");
  assert.equal(again.nodes["#log"].childElementCount, 0);
  assert.equal((await port.getGoal(goal.id)).revision, 2);
});

test("a direct Base bucket edit after planning keeps its value and gets one skip receipt even without a revision bump", async (t) => {
  t.mock.method(Date, "now", () => Date.parse("2026-11-03T00:00:00Z"));
  const { base } = emptyBase();
  await applyBaseSetup(base, MANIFEST);
  const port = createBaseSdkPort(base);
  await port.addMemberOnce("viewer", "member");
  const { goal } = await port.createGoalOnce("edit", {
    title: "整理记录", ownerId: "viewer", bucket: "tomorrow", lastShiftDate: "2026-11-02",
  });
  const { goals } = await port.loadSchema();
  const bucket = goals.fields.get("bucket");
  const option = bucket.property.options.find((o) => o.name === "next_week");
  const read = goals.table.getRecords;
  let reads = 0;
  goals.table.getRecords = async (args) => {
    const rows = await read(args);
    if (++reads === 2) { // first board render, then the planner's snapshot
      await goals.table.setRecord(goal.id, { fields: { [bucket.id]: { id: option.id, text: option.name } } });
    }
    return rows;
  };
  const { nodes } = await openPage(base, "shift-conflict");
  assert.deepEqual(await port.getGoal(goal.id), { ...goal, bucket: "next_week" });
  assert.match(nodes["#goalList"].textContent, /下周.*整理记录/);
  assert.equal(nodes["#log"].childElementCount, 1);
  assert.match(nodes["#log"].textContent, /周期迁移：1 个.*修改.*跳过/);
});

test("Base skips the migration entirely for read-only viewers and before the F1 goal key upgrade", async (t) => {
  for (const role of ["guest", "unregistered", "member"]) {
    const { base } = emptyBase();
    await applyBaseSetup(base, MANIFEST, { profile: role === "member" ? "F0" : "F1" });
    const port = createBaseSdkPort(base);
    if (role !== "unregistered") await port.addMemberOnce("viewer", role);
    const { goals } = await port.loadSchema();
    const reads = t.mock.method(goals.table, "getRecords");
    const { nodes } = await openPage(base, `no-shift-${role}`);
    assert.equal(reads.mock.callCount(), 1, "only the initial board read");
    assert.equal(nodes["#log"].childElementCount, 0);
  }
});

test("local preview anchors new samples, shifts saved goals once on open and reports overdue reviews", async (t) => {
  t.mock.method(Date, "now", () => Date.parse("2026-11-02T17:00:00Z")); // Nov 3 in Shanghai
  let saved;
  let writes = 0;
  globalThis.localStorage = {
    getItem: () => JSON.stringify(saved),
    setItem(key, value) { saved = JSON.parse(value); writes++; },
  };
  const first = await openPage(null, "local-seed");
  assert.ok(saved.goals.every((g) => g.lastShiftDate === "2026-11-03" && g.revision === 1));
  assert.equal(first.nodes["#log"].childElementCount, 0);
  Object.assign(saved.goals[0], { bucket: "tomorrow", lastShiftDate: "2026-11-02" });
  saved.goals[1].lastShiftDate = "2026-10-01";
  const { nodes } = await openPage(null, "local-shift");
  assert.equal(saved.goals[0].bucket, "today");
  assert.equal(saved.goals[1].lastShiftDate, "2026-10-01");
  assert.equal(nodes["#log"].childElementCount, 1);
  assert.match(nodes["#log"].textContent, /周期迁移：1 个目标已顺延.*1 个.*核对/);

  // Navigating is not a fresh page load.
  saved.goals[1].lastShiftDate = "2026-11-03";
  Object.assign(saved.goals[2], { bucket: "tomorrow", lastShiftDate: "2026-11-02" });
  nodes["#next"].onclick();
  await settled();
  assert.equal(saved.goals[2].bucket, "tomorrow");
  saved.goals[2].lastShiftDate = "2026-11-03";
  writes = 0;
  const again = await openPage(null, "local-again");
  assert.equal(writes, 0);
  assert.equal(again.nodes["#log"].childElementCount, 0);
});

test("sidebar opens F0, resumes a failed upgrade, and wires F1 project actions to receipts", async () => {
  const { base } = emptyBase();
  const first = await openPage(base, "empty");
  assert.equal(first.nodes["#setup"].hidden, false);
  assert.equal(first.nodes["#workbench"].hidden, true);
  assert.equal(first.nodes["#upgrade"].hidden, true);

  await applyBaseSetup(base, MANIFEST, { profile: "F0" });
  const legacy = createBaseSdkPort(base);
  await legacy.addMemberOnce("viewer", "member");
  await legacy.createProjectOnce("old", { title: "已有项目", ownerId: "viewer" });
  base.getPermission = async () => true;
  const { nodes, buttons, reloads } = await openPage(base, "old");
  assert.equal(nodes["#setup"].hidden, true);
  assert.equal(nodes["#upgrade"].hidden, false);
  assert.match(nodes["#upgradeDetail"].textContent, /相关人、复盘、重复系列/);
  assert.equal(nodes["#workbench"].hidden, false);
  assert.ok(nodes["#grid"].childElementCount);
  buttons.projects.onclick();
  await settled();
  assert.equal(nodes["#projects"].hidden, false);
  assert.equal(nodes["#workbench"].hidden, true);
  assert.match(nodes["#projectList"].textContent, /已有项目.*上方升级数据表/);
  assert.equal(nodes["#projectList"].querySelectorAll("form").length, 0);
  buttons.workbench.onclick();
  await settled();
  assert.equal(nodes["#workbench"].hidden, false);

  const add = base.addTable;
  base.addTable = async (args) => {
    if (args.name === "复盘") throw new Error("中断");
    return add(args);
  };
  await nodes["#upgradeRun"].onclick();
  assert.match(nodes["#upgradeStatus"].textContent, /再点一次会接着创建/);
  assert.equal(nodes["#upgradeRun"].disabled, false);
  assert.equal(reloads(), 0);
  base.addTable = add;
  await nodes["#upgradeRun"].onclick();
  assert.equal(reloads(), 1);

  const upgraded = await openPage(base, "ready");
  assert.equal(upgraded.nodes["#upgrade"].hidden, true);
  upgraded.buttons.projects.onclick();
  await settled();
  const form = upgraded.nodes["#newProject"];
  assert.equal(form.hidden, false);
  form.elements.title.value = "新增项目";
  form.elements.dueDate.value = "2027-01-10";
  await form.onsubmit({ preventDefault() {} });
  await settled();
  const list = upgraded.nodes["#projectList"];
  assert.equal(list.children.length, 2);
  assert.match(list.textContent, /新增项目.*2027-01-10/);
  const addForm = list.querySelector(".addStakeholder").querySelector("form");
  addForm.querySelector("input").value = "代表";
  await addForm.onsubmit({ preventDefault() {} });
  await settled();
  assert.match(list.textContent, /代表.*影响力 40/);
  const log = upgraded.nodes["#log"];
  assert.match(log.textContent, /添加相关人.*已保存.*新建项目.*已保存/);
  assert.equal((await createBaseSdkPort(base).listStakeholders()).length, 1);
});

const button = (parent, label) => parent.querySelectorAll("button").find((el) => el.textContent === label);

test("a viewer with settings permission can finish the seed from the mobile banner before joining", async () => {
  const { base } = emptyBase();
  await assert.rejects(applyBaseSetup(base, MANIFEST, {
    onStep({ done, total }) { if (done === total) throw new Error("paused"); },
  }), /paused/);
  base.getPermission = async () => true;
  const { nodes, reloads } = await openPage(base, "resume-seed", 375);
  assert.ok(nodes["#setup"].hidden && !nodes["#today"].hidden);
  assert.ok(!nodes["#upgrade"].hidden && !nodes["#upgradeRun"].disabled);
  assert.match(nodes["#upgradeRun"].textContent, /继续初始化|升级数据表/);
  await nodes["#upgradeRun"].onclick();
  assert.equal(reloads(), 1);
  const { settings } = await readInstallSnapshot(base, MANIFEST);
  assert.ok(settings.instance_id);
  assert.equal(settings.install_state, "schema_ready");
  assert.equal(settings.schema_version, MANIFEST.schemaVersion);
});

test("a member can still schedule after an interrupted upgrade while missing features keep their upgrade hints", async () => {
  const { base } = emptyBase();
  await applyBaseSetup(base, MANIFEST, { profile: "F0" });
  const port = createBaseSdkPort(base);
  await port.addMemberOnce("viewer", "member");
  await port.createGoalOnce("mine", { title: "已有目标", ownerId: "viewer" });
  await assert.rejects(applyBaseSetup(base, MANIFEST, {
    onStep() { throw new Error("paused"); },
  }), /paused/);
  const { nodes, buttons } = await openPage(base, "resume-member");
  assert.ok(nodes["#setup"].hidden && !nodes["#workbench"].hidden);
  assert.ok(button(nodes["#goalList"], "安排…"));
  assert.ok(!nodes["#upgrade"].hidden && nodes["#upgradeRun"].disabled);
  assert.match(nodes["#upgradeDetail"].textContent, /请管理员打开工作台完成初始化/);
  await buttons.reviews.onclick();
  assert.match(nodes["#reviewList"].textContent, /升级数据表/);
  assert.equal(button(nodes["#reviewList"], "记录复盘"), undefined);
});

test("restoring a deleted seed requires both adding settings and editing install_state, even for an admin", async () => {
  const fake = emptyBase();
  const { base, tables } = fake;
  await applyBaseSetup(base, MANIFEST);
  await createBaseSdkPort(base).addMemberOnce("viewer", "admin");
  const settings = tables.find((t) => t.name === "实例设置");
  const key = settings.metas.find((f) => f.name === "key").id;
  const value = settings.metas.find((f) => f.name === "value").id;
  const row = (name) => [...settings.records].find(([, fields]) => fields[key][0].text === name)[0];
  settings.records.delete(row("notifications_enabled"));
  const writes = fake.writes;
  for (const denied of ["Cell", "Record", null]) {
    base.getPermission = async ({ entity, type, param }) => entity !== denied && param.tableId === settings.id &&
      ((entity === "Record" && type === "addable") ||
       (entity === "Cell" && type === "editable" && param.fieldId === value && param.recordId === row("install_state")));
    const { nodes } = await openPage(base, "missing-setting-" + denied);
    assert.ok(nodes["#setup"].hidden && !nodes["#newGoal"].hidden && !nodes["#upgrade"].hidden);
    assert.equal(fake.writes, writes);
    if (denied) {
      assert.ok(nodes["#upgradeRun"].disabled);
      assert.match(nodes["#upgradeDetail"].textContent, /请管理员打开工作台完成初始化/);
    } else {
      assert.ok(!nodes["#upgradeRun"].disabled);
      await nodes["#upgradeRun"].onclick();
      const snapshot = await readInstallSnapshot(base, MANIFEST);
      assert.equal(snapshot.settings.notifications_enabled, "false");
      assert.equal(snapshot.settings.install_state, "schema_ready");
    }
  }
});

test("core drift disables setup, explains the field and records the block only with settings permission", async () => {
  for (const allowed of [false, true]) {
    const fake = emptyBase();
    const { base, tables } = fake;
    await applyBaseSetup(base, MANIFEST);
    await createBaseSdkPort(base).addMemberOnce("viewer", "admin");
    const settings = tables.find((t) => t.name === "实例设置");
    const goals = tables.find((t) => t.name === "目标任务");
    const status = goals.metas.find((f) => f.name === "status");
    status.type = 1;
    const writes = fake.writes;
    base.getPermission = async ({ entity, type, param }) => allowed && entity === "Cell" && type === "editable"
      && param.tableId === settings.id && param.fieldId === settings.metas.find((f) => f.name === "value").id
      && settings.records.has(param.recordId);
    const { nodes, reloads } = await openPage(base, "core-drift-" + allowed);
    assert.ok(nodes["#workbench"].hidden && !nodes["#setup"].hidden);
    assert.ok(nodes["#setupRun"].disabled && nodes["#upgradeRun"].disabled);
    assert.match(nodes["#setupDetail"].textContent, /「目标任务」表的字段 status.*文本.*单选.*改名.*刷新/);
    assert.equal(fake.writes, writes + Number(allowed));
    assert.equal((await readInstallSnapshot(base, MANIFEST)).settings.install_state, allowed ? "blocked_upgrade" : "schema_ready");
    if (allowed) {
      status.type = 3;
      assert.equal(nodes["#setupRefresh"].hidden, false);
      nodes["#setupRefresh"].click();
      assert.equal(reloads(), 1);
      const fixed = await openPage(base, "core-repaired");
      assert.equal(fixed.nodes["#setup"].hidden, true);
      assert.equal(fixed.nodes["#upgrade"].hidden, false);
      await fixed.nodes["#upgradeRun"].onclick();
      assert.equal((await readInstallSnapshot(base, MANIFEST)).settings.install_state, "schema_ready");
    }
  }
});

test("extra field drift keeps intact views read-only, including automatic writes and mobile controls", async (t) => {
  t.mock.method(Date, "now", () => Date.parse("2026-12-15T01:00:00Z"));
  const fake = emptyBase();
  const { base, tables } = fake;
  await applyBaseSetup(base, MANIFEST);
  const port = createBaseSdkPort(base);
  await port.addMemberOnce("viewer", "member");
  await port.createGoalOnce("goal", { title: "我的目标", ownerId: "viewer", bucket: "today", lastShiftDate: "2026-12-14" });
  await port.createProjectOnce("mine", { title: "我的项目", ownerId: "viewer" });
  await port.createProjectOnce("other", { title: "不应展示", ownerId: "other" });
  await port.createTimeBlockOnce("one", { title: "我的安排", ownerId: "viewer", startMs: Date.now(), endMs: Date.now() + 60000 });
  await port.createSeriesOnce("series", {
    seriesId: "s", title: "晨会", ownerId: "viewer", frequency: "daily", timezone: "Asia/Shanghai",
    startLocal: "2026-12-15T08:05", durationMinutes: 15, endMode: "date", until: "2026-12-16",
  });
  const reviews = tables.find((t) => t.name === "复盘");
  reviews.metas.find((f) => f.name === "project").property.tableId = tables[0].id;
  tables[0].name = "<b>自定义</b>";
  reviews.getRecords = async () => { throw new Error("must not read broken links"); };
  const stakeholders = tables.find((t) => t.name === "相关人");
  stakeholders.metas.find((f) => f.name === "sentiment").property.options.pop();
  base.getPermission = async () => true;
  const writes = fake.writes;
  const { nodes, buttons } = await openPage(base, "extra-drift", 375);
  assert.ok(nodes["#setup"].hidden && !nodes["#upgrade"].hidden);
  assert.ok(nodes["#upgradeRun"].disabled);
  assert.equal(nodes["#upgradeRefresh"].hidden, false);
  const banner = nodes["#upgradeDetail"];
  assert.match(banner.textContent, /只读.*相关人.*sentiment.*blocked.*复盘.*project.*<b>自定义<\/b>.*「项目」/s);
  assert.equal(banner.childElementCount, 0);
  assert.match(nodes["#today"].textContent, /我的目标.*我的安排/);
  assert.doesNotMatch(nodes["#today"].textContent, /改时间|完成|取消|安排…/);
  await buttons.workbench.onclick();
  assert.equal(button(nodes["#goalList"], "安排…"), undefined);
  assert.ok(nodes["#newGoal"].hidden && nodes["#join"].hidden);
  assert.match(nodes["#grid"].textContent, /我的安排/);
  assert.equal(nodes["#grid"].querySelector("button"), undefined);
  await buttons.projects.onclick();
  assert.ok(nodes["#newProject"].hidden);
  assert.match(nodes["#projectList"].textContent, /我的项目/);
  assert.doesNotMatch(nodes["#projectList"].textContent, /不应展示/);
  assert.equal(nodes["#projectList"].querySelector("form"), undefined);
  await buttons.reviews.onclick();
  assert.doesNotMatch(nodes["#reviewList"].textContent, /读取失败/);
  assert.equal(fake.writes, writes, "a member cannot write admin settings, shift goals or generate series");
});

test("a denied settings read still shows drift and prevents joining or writing", async () => {
  const fake = emptyBase();
  await applyBaseSetup(fake.base, MANIFEST);
  fake.tables.find((t) => t.name === "实例设置").getRecords = async () => { throw new Error("denied"); };
  fake.tables.find((t) => t.name === "重复系列").metas.find((f) => f.name === "frequency").property.options.pop();
  const writes = fake.writes;
  const { nodes } = await openPage(fake.base, "blocked-unregistered");
  assert.equal(nodes["#workbench"].hidden, false);
  assert.ok(nodes["#join"].hidden && nodes["#upgradeRun"].disabled);
  assert.match(nodes["#upgradeDetail"].textContent, /重复系列.*frequency.*weekly/);
  assert.equal(fake.writes, writes);
});

test("a blocked admin can still read today's due reviews, but cannot edit or run diagnostics", async (t) => {
  t.mock.method(Date, "now", () => Date.parse("2026-12-15T01:00:00Z"));
  const fake = emptyBase();
  const { base, tables } = fake;
  await applyBaseSetup(base, MANIFEST);
  const port = createBaseSdkPort(base);
  await port.addMemberOnce("viewer", "admin");
  const { project } = await port.createProjectOnce("due", { title: "到期项目", ownerId: "viewer", nextReview: "2026-12-14" });
  await port.createReviewOnce("review", { projectId: project.id, conclusion: "上次记录", reviewedAt: Date.now() - 86400000 });
  tables.find((t) => t.name === "操作记录").metas.find((f) => f.name === "at").type = 1;
  const settings = tables.find((t) => t.name === "实例设置");
  const key = settings.metas.find((f) => f.name === "key").id;
  const [stateId] = [...settings.records].find(([, fields]) => fields[key][0].text === "install_state");
  settings.records.delete(stateId);
  base.getPermission = async ({ entity, type, param }) => entity === "Record" && type === "addable" && param.tableId === settings.id;
  const writes = fake.writes;
  globalThis.__osbornDiagnostics = true;
  t.after(() => { delete globalThis.__osbornDiagnostics; });
  const { nodes, buttons } = await openPage(base, "blocked-admin", 375);
  assert.equal((await readInstallSnapshot(base, MANIFEST)).settings.install_state, "blocked_upgrade");
  assert.ok(nodes[".faults"].hidden && nodes["#selftest"].hidden);
  assert.equal(nodes["#otherTab"].onclick, undefined);
  assert.match(nodes["#today"].textContent, /到期项目/);
  assert.equal(button(nodes["#today"], "记录复盘"), undefined);
  await buttons.reviews.onclick();
  assert.match(nodes["#reviewList"].textContent, /上次记录/);
  assert.equal(button(nodes["#reviewList"], "记录复盘"), undefined);
  await openPage(base, "blocked-admin-repeat");
  assert.equal(fake.writes, writes + 1);
});

test("a new conflict between opening and clicking upgrade disables the button and refreshes without writing", async () => {
  const fake = emptyBase();
  await applyBaseSetup(fake.base, MANIFEST, { profile: "F0" });
  await createBaseSdkPort(fake.base).addMemberOnce("viewer", "admin");
  fake.base.getPermission = async () => true;
  const { nodes, reloads } = await openPage(fake.base, "drift-before-upgrade");
  const goals = fake.tables.find((t) => t.name === "目标任务");
  goals.metas.find((f) => f.name === "status").property.options.pop();
  const writes = fake.writes;
  await nodes["#upgradeRun"].onclick();
  assert.ok(nodes["#upgradeRun"].disabled);
  assert.match(nodes["#upgradeStatus"].textContent, /目标任务.*status.*stalled/);
  assert.equal(reloads(), 1);
  assert.equal(fake.writes, writes);
});

async function priorityPage(name, profile = "F1") {
  const { base } = emptyBase();
  await applyBaseSetup(base, MANIFEST, { profile });
  const port = createBaseSdkPort(base);
  await port.addMemberOnce("viewer", "member");
  const { goal } = await port.createGoalOnce("mine", { title: "写周报", ownerId: "viewer" });
  const { project } = await port.createProjectOnce("shared", { title: "项目", ownerId: "viewer" });
  const { goal: other } = await port.createGoalOnce("other", { title: "同事的目标", ownerId: "other" });
  const { goals } = await port.loadSchema();
  await goals.table.setRecord(other.id, { fields: { [goals.fields.get("project").id]: { recordIds: [project.id] } } });
  await port.createGoalOnce("private", { title: "不可见", ownerId: "other", visibility: "private" });
  const { nodes, tabs } = await openPage(base, name);
  const list = nodes["#goalList"];
  assert.equal(button(list, "调整…"), undefined, "the board has no priority editor");
  tabs.find((tab) => tab.dataset.view === "priority").onclick();
  await settled();
  assert.equal(list.querySelectorAll(".quadrantCell").length, 4);
  assert.doesNotMatch(list.textContent, /不可见/);
  const card = () => list.querySelectorAll(".goal").find((el) => el.dataset.goalId === goal.id);
  const readOnly = list.querySelectorAll(".goal").find((el) => el.dataset.goalId === other.id);
  assert.equal(button(readOnly, "调整…"), undefined);
  return { port, nodes, list, card, goal };
}

test("matrix can move a goal by selecting a quadrant, cancel, or save edited scores once", async () => {
  const { port, nodes, list, card, goal } = await priorityPage("adjust");
  const toggle = button(card(), "调整…");
  toggle.onclick();
  const first = card().querySelector("form");
  assert.equal(document.activeElement, first.querySelector("select"));
  assert.deepEqual(first.querySelectorAll("input").map((i) => [i.type, i.name, i.value, i.min, i.max, i.step, i.required]), [
    ["number", "importanceManual", "50", "0", "100", "1", true],
    ["number", "urgencyManual", "35", "0", "100", "1", true],
  ]);
  const select = first.querySelector("select");
  assert.equal(select.value, "important_not_urgent");
  select.value = "not_important_urgent";
  select.onchange();
  assert.deepEqual(first.querySelectorAll("input").map((i) => i.value), ["49", "50"]);
  select.value = "important_not_urgent";
  select.onchange();
  assert.deepEqual(first.querySelectorAll("input").map((i) => i.value), ["50", "35"]);
  button(card(), "取消").onclick();
  assert.equal(card().querySelector("form"), undefined);
  assert.equal(document.activeElement, toggle);
  assert.equal((await port.getGoal(goal.id)).revision, 1);

  toggle.onclick();
  const form = card().querySelector("form");
  const move = form.querySelector("select");
  move.value = "important_urgent";
  move.onchange();
  const submit = () => form.onsubmit({ preventDefault() {} });
  await Promise.all([submit(), submit()]);
  await settled();
  assert.equal(nodes["#log"].children.length, 1);
  assert.match(nodes["#log"].textContent, /写周报.*已保存/);
  assert.deepEqual(await port.getGoal(goal.id), { ...goal, urgencyManual: 50, revision: 2 });
  assert.match(list.querySelectorAll(".quadrantCell")[0].textContent, /重要且紧急（1）.*写周报/);
  button(card(), "调整…").onclick();
  const edit = card().querySelector("form");
  const [importance, urgency] = edit.querySelectorAll("input");
  importance.value = "0";
  urgency.value = "100";
  edit.oninput({ target: importance });
  edit.oninput({ target: urgency });
  assert.equal(edit.querySelector("select").value, "not_important_urgent");
  await edit.onsubmit({ preventDefault() {} });
  await settled();
  assert.match(list.querySelectorAll(".quadrantCell")[2].textContent, /紧急不重要（1）.*写周报/);
  assert.deepEqual(await port.getGoal(goal.id), { ...goal, importanceManual: 0, urgencyManual: 100, revision: 3 });
});

test("matrix saves against the displayed revision and shows the latest scores after a conflict", async () => {
  const { port, nodes, card, goal } = await priorityPage("stale");
  button(card(), "调整…").onclick();
  const form = card().querySelector("form");
  const other = await port.updateGoalIfRevision("other-edit", goal.id, 1, { importanceManual: 80, urgencyManual: 90 });
  const saving = form.onsubmit({ preventDefault() {} });
  assert.ok(button(card(), "取消").disabled);
  assert.ok(button(form, "保存").disabled);
  await saving;
  await settled();
  assert.match(nodes["#log"].textContent, /版本冲突，未覆盖/);
  assert.deepEqual(await port.getGoal(goal.id), other.goal);
  button(card(), "调整…").onclick();
  const reopened = card().querySelector("form");
  assert.deepEqual(reopened.querySelectorAll("input").map((i) => i.value), ["80", "90"]);
  reopened.onkeydown({ key: "Escape" });
  assert.equal(card().querySelector("form"), undefined);
});

test("before the goal key upgrade, matrix cards still open the schedule form and drag into calendar slots", async () => {
  const { port, nodes, list, card, goal } = await priorityPage("legacy-priority", "F0");
  assert.match(list.textContent, /升级数据表/);
  assert.equal(button(card(), "调整…"), undefined);
  const data = new Map();
  const dataTransfer = { setData: (key, value) => data.set(key, value), getData: (key) => data.get(key) };
  assert.equal(card().draggable, true);
  card().ondragstart({ dataTransfer });
  assert.equal(dataTransfer.effectAllowed, "copy");
  assert.equal(data.get("text/plain"), goal.title);
  const slot = nodes["#grid"].querySelector(".slot");
  await slot.ondrop({ preventDefault() {}, currentTarget: slot, dataTransfer });
  await settled();
  const [block] = await port.listTimeBlocks();
  assert.equal(block.goalId, goal.id);
  assert.equal(block.source, "workbench_drag");
  button(card(), "安排…").onclick();
  assert.equal(nodes["#form"].open, true);
  assert.match(nodes["#formTitle"].textContent, /写周报/);
  assert.equal(nodes["#repeatFrequency"].disabled, true);
  assert.equal(nodes["#repeatUpgrade"].hidden, false);
});

const submitDialog = async (form) => {
  await form.onsubmit({ preventDefault() {}, target: form, submitter: { value: "ok" } });
  await settled();
};

async function focusPage(t, name) {
  const time = (hhmm) => Date.parse(`2026-12-17T${hhmm}:00+08:00`);
  t.mock.method(Date, "now", () => time("09:40"));
  const { base } = emptyBase({ pageLimit: 1 });
  await applyBaseSetup(base, MANIFEST, { timezone: "Asia/Shanghai" });
  const port = createBaseSdkPort(base);
  await port.addMemberOnce("viewer", "member");
  for (const title of ["写提案", "看报告"]) await port.createGoalOnce(title, { title, ownerId: "viewer", bucket: "today" });
  await port.createTimeBlockOnce("other", {
    ownerId: "other", title: "不显示", startMs: time("09:00"), endMs: time("20:00"),
  });
  const add = (key, start, end) => port.createTimeBlockOnce(key, {
    ownerId: "viewer", title: "例会", startMs: time(start), endMs: time(end),
  });
  await add("before", "10:00", "11:00");
  const { nodes } = await openPage(base, name, 320);
  const table = (await port.loadSchema()).timeBlocks.table;
  return { nodes, add, port, table, form: nodes["#scheduleForm"], today: nodes["#today"] };
}

test("320px focus preview reads every page, rechecks changes and saves one edited block on confirmation", async (t) => {
  const { nodes, today, add, table, port, form } = await focusPage(t, "focus-slot");
  assert.equal(today.querySelectorAll("button").filter((b) => b.textContent === "找空档").length, 1);
  await button(today, "找空档").onclick();
  assert.match(nodes["#slotHint"].textContent, /10:00–11:00.*11:00–11:30/);
  assert.doesNotMatch(nodes["#slotHint"].textContent, /不显示|20:00/);
  assert.equal(nodes["#repeatFrequency"].disabled, true);
  assert.equal(form.date.readOnly, true);
  await nodes["#slot60"].onclick();
  assert.deepEqual([form.start.value, form.end.value], ["11:00", "12:00"]);
  assert.equal(table.records.size, 2);
  await add("race", "11:55", "12:10");
  await submitDialog(form);
  assert.match(nodes["#formError"].textContent, /已有安排/);
  assert.ok(nodes["#form"].open);
  assert.equal(table.records.size, 3);
  await nodes["#slot60"].onclick();
  assert.deepEqual([form.start.value, form.end.value], ["12:10", "13:10"]);
  form.start.value = "12:15";
  form.end.value = "13:15";
  await Promise.all([submitDialog(form), submitDialog(form)]);
  assert.equal(table.records.size, 4);
  assert.equal(nodes["#form"].open, false);
  assert.match(today.textContent, /12:15–13:15 · 计划/);
  const saved = (await port.listTimeBlocks()).at(-1);
  assert.equal(saved.ownerId, "viewer");
  assert.equal(saved.title, (await port.getGoal(saved.goalId)).title);
  assert.equal(saved.source, "workbench_form");
});

test("the last slot lookup wins even when a slower first read finishes after it", async (t) => {
  const { nodes, today, table, form } = await focusPage(t, "focus-late");
  const read = table.getRecords;
  let release;
  table.getRecords = () => new Promise((resolve) => { release = resolve; });
  const first = button(today, "找空档").onclick();
  await settled();
  assert.ok(nodes["#formSubmit"].disabled);
  table.getRecords = read;
  await nodes["#slot60"].onclick();
  await nodes["#slot30"].onclick();
  release({ records: [], hasMore: false });
  await first;
  assert.deepEqual([form.start.value, form.end.value], ["11:00", "11:30"]);
  assert.equal(table.records.size, 2);
});

test("failed, denied and full slot reads disable save without trapping cancel or affecting manual scheduling", async (t) => {
  const { nodes, today, table, form, add } = await focusPage(t, "focus-error");
  const read = table.getRecords;
  table.getRecords = async () => { throw Error("permission denied private data"); };
  await button(today, "找空档").onclick();
  assert.match(nodes["#slotHint"].textContent, /权限/);
  assert.doesNotMatch(nodes["#slotHint"].textContent, /private/);
  assert.equal(nodes["#formSubmit"].disabled, true);
  table.getRecords = async () => { throw Error("network"); };
  await nodes["#slot30"].onclick();
  assert.match(nodes["#slotHint"].textContent, /读取失败/);
  table.getRecords = read;
  await add("full", "11:00", "22:00");
  await nodes["#slot30"].onclick();
  assert.match(nodes["#slotHint"].textContent, /没有连续 30 分钟/);
  assert.equal(nodes["#formSubmit"].disabled, true);
  await submitDialog(form);
  assert.equal(table.records.size, 3);
  nodes["#form"].oncancel({ preventDefault: assert.fail });
  nodes["#form"].close();
  button(today, "安排…").click();
  assert.equal(nodes["#slotPicker"].hidden, true);
  assert.equal(form.date.readOnly, false);
  assert.equal(form.start.disabled, false);
  assert.equal(nodes["#formSubmit"].disabled, false);
});

test("schedule form, calendar marker and occurrence popover edit and cancel in a Base", async (t) => {
  t.mock.method(Date, "now", () => Date.parse("2026-11-02T01:00:00Z"));
  const { port, nodes, card } = await priorityPage("series");
  button(card(), "安排…").onclick();
  assert.equal(nodes["#repeatFrequency"].value, "");
  assert.equal(nodes["#repeatEnd"].hidden, true);
  nodes["#repeatFrequency"].value = "daily";
  nodes["#repeatFrequency"].onchange();
  assert.equal(nodes["#repeatEnd"].hidden, false);
  nodes["#endMode"].value = "date";
  nodes["#endMode"].onchange();
  assert.equal(nodes["#until"].required, true);
  nodes["#until"].value = "2026-11-04";
  await Promise.all([submitDialog(nodes["#scheduleForm"]), submitDialog(nodes["#scheduleForm"])]);
  assert.equal(nodes["#form"].open, false);
  assert.equal((await port.listSeries()).length, 1);
  assert.equal((await port.listTimeBlocks()).length, 3);
  assert.match(nodes["#log"].textContent, /重复.*已保存/);
  assert.equal(nodes["#log"].children.length, 1);
  const grid = nodes["#grid"];
  assert.match(grid.textContent, /↻.*写周报/);
  const openMenu = (index) => {
    const blocks = grid.querySelectorAll("button").filter((el) => el.dataset.blockId);
    blocks[index].onclick({ clientX: 366, clientY: 580 });
    return document.body.querySelector(".popover");
  };
  const menu = openMenu(0);
  assert.match(menu.textContent, /重复系列/);
  button(menu, "编辑系列…").onclick();
  assert.equal(nodes["#occurrenceDialog"].open, true);
  assert.equal(nodes["#occurrenceScope"].value, "this");
  assert.equal(nodes["#occurrenceStart"].value, "09:00");
  assert.equal(nodes["#occurrenceDuration"].value, "60");
  assert.match(html, /过去和已完成的不会改动/);
  nodes["#occurrenceTitle"].value = "<b>临时安排</b>";
  nodes["#occurrenceStart"].value = "10:30";
  nodes["#occurrenceDuration"].value = "45";
  await submitDialog(nodes["#occurrenceForm"]);
  assert.equal(nodes["#occurrenceDialog"].open, false);
  assert.match(grid.textContent, /<b>临时安排<\/b>10:30–11:15/);
  assert.equal((await port.listTimeBlocks())[0].recurrenceException, "moved");

  // Renaming the series from a moved block must not also move the other dates.
  button(openMenu(0), "编辑系列…").onclick();
  nodes["#occurrenceScope"].value = "all";
  nodes["#occurrenceTitle"].value = "每次复盘";
  await submitDialog(nodes["#occurrenceForm"]);
  const active = (await port.listTimeBlocks()).filter((b) => b.state === "planned");
  assert.equal(active.length, 3);
  assert.equal(active[0].recurrenceException, "moved");
  assert.equal(active[1].title, "每次复盘");
  assert.equal(active[1].endMs, Date.parse("2026-11-03T10:00:00+08:00"));
  button(openMenu(1), "取消…").onclick();
  assert.equal(nodes["#occurrenceFields"].hidden, true);
  nodes["#occurrenceScope"].value = "following";
  await submitDialog(nodes["#occurrenceForm"]);
  const next = (await port.listSeries())[1];
  assert.equal(next.retiredFrom, "2026-11-03");
  assert.deepEqual((await port.listTimeBlocks()).filter((b) => b.seriesId === next.id).map((b) => b.state), ["planned", "cancelled", "cancelled"]);
  assert.match(nodes["#log"].textContent, /取消.*已保存/);
});

test("page load fills a window once after shifting and stays quiet on reopen and for read-only actors", async (t) => {
  t.mock.method(Date, "now", () => Date.parse("2026-11-02T01:00:00Z"));
  for (const role of ["member", "guest", "unregistered"]) {
    const { base } = emptyBase();
    await applyBaseSetup(base, MANIFEST);
    const port = createBaseSdkPort(base);
    if (role !== "unregistered") await port.addMemberOnce("viewer", role);
    const { goal } = await port.createGoalOnce("goal", { title: "整理", ownerId: "viewer", lastShiftDate: "2026-11-01", bucket: "tomorrow" });
    await port.createSeriesOnce("series", {
      seriesId: "week", generation: 1, title: "整理", goalId: goal.id, ownerId: "viewer", frequency: "weekly",
      timezone: "Asia/Shanghai", startLocal: "2026-11-02T09:00", durationMinutes: 30, endMode: "rolling",
    });
    const { series } = await port.loadSchema();
    const reads = t.mock.method(series.table, "getRecords");
    const { nodes } = await openPage(base, "on-open-" + role);
    if (role !== "member") {
      assert.equal(reads.mock.callCount(), 0);
      assert.equal((await port.listTimeBlocks()).length, 0);
      assert.equal(nodes["#log"].childElementCount, 0);
      continue;
    }
    assert.equal((await port.listTimeBlocks()).length, 8);
    assert.match(nodes["#grid"].textContent, /↻.*整理/);
    assert.equal(nodes["#log"].childElementCount, 2);
    assert.match(nodes["#log"].textContent, /重复.*8.*周期迁移/);
    const count = reads.mock.callCount();
    nodes["#next"].onclick();
    await settled();
    assert.equal(reads.mock.callCount(), count);
    const again = await openPage(base, "reopen-series");
    assert.equal(again.nodes["#log"].childElementCount, 0);
  }
});

test("local recurring schedules survive reload, keep busy blocks private and leave series actions off one-off menus", async (t) => {
  t.mock.method(Date, "now", () => Date.parse("2026-11-02T01:00:00Z"));
  let saved;
  let writes = 0;
  globalThis.localStorage = {
    getItem: () => JSON.stringify(saved),
    setItem(key, value) { saved = JSON.parse(value); writes++; },
  };
  const { nodes } = await openPage(null, "local-series");
  button(nodes["#goalList"], "安排…").onclick();
  nodes["#repeatFrequency"].value = "weekly";
  nodes["#repeatFrequency"].onchange();
  await submitDialog(nodes["#scheduleForm"]);
  assert.equal(saved.series.length, 1);
  assert.equal(saved.timeBlocks.filter((b) => b.occurrenceKey).length, 8);
  writes = 0;
  const page = await openPage(null, "local-series-again");
  assert.equal(writes, 0);
  const grid = page.nodes["#grid"];
  assert.match(grid.textContent, /↻/);
  const plain = grid.querySelectorAll("button").find((el) => el.dataset.blockId === "tb_1");
  plain.onclick({ clientX: 40, clientY: 50 });
  const menu = document.body.querySelector(".popover");
  assert.equal(menu.textContent, "改时间…完成取消安排关闭");
  button(menu, "关闭").onclick();
  const viewer = page.nodes["#actor"];
  viewer.value = "bob";
  viewer.onchange();
  await settled();
  assert.doesNotMatch(grid.textContent, /↻/);
  assert.match(grid.textContent, /忙碌/);
});

test("review tab handles F0, and opens the project center from an empty F1 instance", async () => {
  const { base } = emptyBase();
  await applyBaseSetup(base, MANIFEST, { profile: "F0" });
  await createBaseSdkPort(base).addMemberOnce("viewer", "member");
  const old = await openPage(base, "reviews-old");
  old.buttons.reviews.click();
  await settled();
  assert.equal(old.nodes["#reviews"].hidden, false);
  assert.match(old.nodes["#reviewList"].textContent, /升级数据表/);
  assert.equal(button(old.nodes["#reviewList"], "记录复盘"), undefined);
  await applyBaseSetup(base, MANIFEST);
  const { nodes, buttons } = await openPage(base, "reviews-empty");
  buttons.reviews.click();
  await settled();
  assert.equal(buttons.reviews["aria-pressed"], "true");
  assert.equal(nodes[".weekControls"].hidden, true);
  button(nodes["#reviewList"], "打开项目中心").click();
  await settled();
  assert.equal(nodes["#projects"].hidden, false);
  assert.equal(buttons.projects["aria-pressed"], "true");
});

test("reviews and project details share a dialog, preserve a conflicting edit and immediately refresh scores in Base", async (t) => {
  const now = Date.parse("2026-11-02T03:00:00Z");
  t.mock.method(Date, "now", () => now); // Nov 1 in the instance
  const { base } = emptyBase();
  await applyBaseSetup(base, MANIFEST, { timezone: "America/Los_Angeles" });
  const port = createBaseSdkPort(base);
  await port.addMemberOnce("viewer", "member");
  const { recordId } = await port.addMemberOnce("other", "member");
  const { members } = await port.loadSchema();
  await members.table.setRecord(recordId, { fields: { [members.fields.get("display_label").id]: [{ text: "同事" }] } });
  const { project } = await port.createProjectOnce("mine", {
    title: "样例", ownerId: "viewer", nextReview: "2026-10-30", reviewCadenceDays: 5,
  });
  await port.createReviewOnce("old", {
    projectId: project.id, conclusion: "第一轮", reviewerId: "other", reviewedAt: now - 86400000, nextReview: "2026-10-30",
  });
  const { nodes, buttons } = await openPage(base, "reviews-full");
  const list = nodes["#reviewList"];
  const cards = nodes["#projectList"];
  buttons.reviews.click();
  await settled();
  assert.match(list.textContent, /样例.*逾期 2 天.*同事.*第一轮/);
  button(list, "记录复盘").click();
  const dialog = nodes["#reviewDialog"];
  assert.ok(dialog.open);
  const form = dialog.querySelector("form");
  assert.equal(form.querySelector("input").value, "2026-11-06");
  form.querySelector("textarea").value = "<b>第二轮</b>\n继续回访";
  await port.updateProjectIfRevision("other", project.id, 1, { urgencyManual: 71 });
  await Promise.all([submitDialog(form), submitDialog(form)]);
  assert.equal(dialog.open, false);
  assert.equal(nodes["#log"].childElementCount, 1);
  assert.match(nodes["#log"].textContent, /记录复盘.*已保存.*项目.*冲突/);
  assert.match(list.querySelector(".reviewSoon").textContent, /样例.*2026-11-06/);
  assert.match(list.querySelector(".reviewHistory").textContent, /2026-11-01.*样例.*我.*<b>第二轮<\/b>\n继续回访/);
  assert.equal((await port.listReviews()).length, 2);
  assert.equal((await port.getProject(project.id)).nextReview, "2026-10-30");
  buttons.projects.click();
  await settled();
  assert.match(cards.textContent, /下次复盘 2026-11-06.*复盘逾期压力0.*手动紧急度 71.*上次复盘.*2026-11-01.*<b>第二轮<\/b>/);
  assert.doesNotMatch(cards.textContent, /继续回访/);
  button(cards, "记录复盘").click();
  const next = dialog.querySelector("form");
  next.querySelector("textarea").value = "第三轮";
  next.querySelector("input").value = "2026-11-20";
  await submitDialog(next);
  assert.equal((await port.getProject(project.id)).nextReview, "2026-11-20");
  assert.equal((await port.getProject(project.id)).revision, 3);
  assert.match(nodes["#log"].textContent, /记录复盘.*已保存/);
});

test("local preview resolves reviewer labels and clears review content when switching identities", async () => {
  const { nodes, buttons } = await openPage(null, "reviews-local");
  buttons.reviews.click();
  await settled();
  const list = nodes["#reviewList"];
  assert.match(list.textContent, /待复盘.*新品试点.*逾期 2 天.*记录复盘/);
  assert.match(list.querySelector(".reviewHistory").textContent, /林晓（成员）/);
  nodes["#actor"].value = "guest";
  nodes["#actor"].onchange();
  await settled();
  assert.doesNotMatch(list.textContent, /新品试点|林晓|记录复盘/);
  assert.match(list.textContent, /项目中心/);
});

test("another viewer's review refreshes the open project score and queue without a project write", async (t) => {
  const now = Date.parse("2026-11-02T03:00:00Z");
  t.mock.method(Date, "now", () => now);
  const { base } = emptyBase();
  await applyBaseSetup(base, MANIFEST);
  const port = createBaseSdkPort(base);
  await port.addMemberOnce("viewer", "member");
  const { project } = await port.createProjectOnce("mine", {
    title: "样例", ownerId: "viewer", nextReview: "2026-10-30",
  });
  const { reviews } = await port.loadSchema();
  let added;
  reviews.table.onRecordAdd = (fn) => { added = fn; };
  const { nodes, buttons } = await openPage(base, "reviews-events");
  buttons.projects.click();
  await settled();
  const list = nodes["#projectList"];
  assert.match(list.textContent, /复盘逾期压力9/);
  // Deliver each debounced SDK notification on the next turn.
  t.mock.method(globalThis, "setTimeout", (fn) => setImmediate(fn));
  const row = { projectId: project.id, conclusion: "已跟进", reviewerId: "other", reviewedAt: now, nextReview: "2026-11-06" };
  await port.createReviewOnce("remote", row);
  added();
  await settled();
  assert.match(list.textContent, /复盘逾期压力0.*已跟进/);
  buttons.reviews.click();
  await settled();
  const queue = nodes["#reviewList"];
  assert.match(queue.querySelector(".reviewSoon").textContent, /样例/);
  await port.createReviewOnce("remote2", { ...row, reviewedAt: now + 1000, nextReview: "2026-11-20" });
  added();
  await settled();
  assert.doesNotMatch(queue.querySelector(".reviewSoon").textContent, /样例/);
  assert.equal((await port.getProject(project.id)).revision, 1);
});

test("inbox → today → confirm goal → reopen preserves linked completion and history on a narrow screen", async (t) => {
  const now = Date.parse("2026-12-17T01:00:00Z");
  t.mock.method(Date, "now", () => now);
  const { base } = emptyBase({ pageLimit: 1 });
  await applyBaseSetup(base, MANIFEST);
  const port = createBaseSdkPort(base);
  await port.addMemberOnce("viewer", "member");
  const { goal } = await port.createGoalOnce("inbox", { title: "核对合同", ownerId: "viewer", bucket: "inbox" });
  const row = { goalId: goal.id, ownerId: "viewer", title: "合同", startMs: now, endMs: now + 1800000 };
  await port.createTimeBlockOnce("morning", row);
  await port.createTimeBlockOnce("later", { ...row, startMs: now + 3600000, endMs: now + 5400000 });
  const { nodes, buttons } = await openPage(base, "goal-cycle", 375);
  const list = nodes["#goalList"];
  const today = nodes["#today"];
  const dialog = nodes["#goalDialog"];
  await buttons.workbench.onclick();
  await button(list, "移到今日").onclick();
  await settled();
  assert.match(list.textContent, /今日.*核对合同/);
  await buttons.today.onclick();
  await button(today, "完成").onclick();
  assert.ok(!dialog.open);
  assert.equal((await port.getGoal(goal.id)).status, "not_started");
  await button(today, "完成目标").onclick();
  assert.match(dialog.textContent, /还有 1 段安排/);
  button(dialog, "取消").click();
  assert.equal((await port.listTimeBlocks())[1].state, "planned");
  await button(today, "完成目标").onclick();
  await button(dialog, "确认完成").onclick();
  await settled();
  assert.match(today.textContent, /目标 0.*目标联动完成/);
  const history = await port.listTimeBlocks();
  assert.ok(history.every((b) => b.state === "done" && b.revision === 2));
  await buttons.workbench.onclick();
  assert.match(list.textContent, /已完成.*核对合同/);
  assert.ok(!list.querySelector(".goal").draggable);
  assert.ok(!button(list, "安排…"));
  await button(list, "重开").onclick();
  await settled();
  const open = await port.getGoal(goal.id);
  assert.equal(open.status, "in_progress");
  assert.equal(open.firstCompletedAt, now);
  assert.equal(open.completedAt, null);
  assert.ok(button(list, "安排…"));
  assert.deepEqual(await port.listTimeBlocks(), history);
  const { audit } = await port.loadSchema();
  const actions = [...audit.table.records.values()].map((r) => r[audit.fields.get("action").id][0].text);
  assert.deepEqual(actions, ["today", "complete", "complete_from_goal", "complete", "reopen"]);
});

test("the final block offers an optional goal confirmation on Today and the calendar", async (t) => {
  const now = Date.parse("2026-12-17T01:00:00Z");
  t.mock.method(Date, "now", () => now);
  for (const width of [375, 1024]) {
    const { base } = emptyBase();
    await applyBaseSetup(base, MANIFEST);
    const port = createBaseSdkPort(base);
    await port.addMemberOnce("viewer", "member");
    const { goal } = await port.createGoalOnce("today", { title: "交稿", ownerId: "viewer", bucket: "today" });
    await port.createTimeBlockOnce("last", {
      goalId: goal.id, ownerId: "viewer", title: "排版", startMs: now, endMs: now + 1800000,
    });
    const { nodes } = await openPage(base, "last-" + width, width);
    const dialog = nodes["#goalDialog"];
    if (width === 375) await button(nodes["#today"], "完成").onclick();
    else {
      nodes["#grid"].querySelector("button").onclick({ clientX: 30, clientY: 100 });
      button(document.body.querySelector(".popover"), "完成").click();
    }
    await settled();
    assert.ok(dialog.open);
    assert.match(dialog.textContent, /安排已全部完成.*交稿/);
    assert.equal((await port.getGoal(goal.id)).status, "not_started");
    if (width === 375) button(dialog, "暂不完成").click();
    else await button(dialog, "确认完成").onclick();
    assert.equal((await port.getGoal(goal.id)).status, width === 375 ? "not_started" : "done");
    assert.equal((await port.listTimeBlocks())[0].revision, 2);
  }
});

test("Today is first, defaults below 768px only, and empty focus opens the workbench", async () => {
  for (const width of [320, 375, 767, 768, 1024, 1440]) {
    const { buttons, nodes } = await openPage(null, "width-" + width, width);
    assert.deepEqual(Object.keys(buttons), ["today", "workbench", "projects", "reviews"]);
    assert.equal(buttons.today["aria-pressed"], String(width < 768));
    assert.equal(nodes["#today"].hidden, width >= 768);
    assert.equal(nodes["#workbench"].hidden, width < 768);
    assert.equal(nodes[".weekControls"].hidden, width < 768);
    if (width >= 768) await buttons.today.onclick();
    nodes["#actor"].value = "guest";
    nodes["#actor"].onchange();
    await settled();
    assert.doesNotMatch(nodes["#today"].textContent, /完成试点方案初稿|新品试点|约三位种子用户访谈/);
    await button(nodes["#today"], "打开工作台").onclick();
    assert.equal(nodes["#workbench"].hidden, false);
    assert.equal(nodes[".weekControls"].hidden, false);
    assert.equal(buttons.workbench["aria-pressed"], "true");
  }
});

test("local focus persists only for that user and instance date and resets on an open page at midnight", async (t) => {
  let now = Date.parse("2026-12-15T15:59:00Z");
  t.mock.method(Date, "now", () => now);
  const storage = new Map();
  globalThis.localStorage = {
    getItem: (key) => storage.get(key) ?? null,
    setItem: (key, value) => storage.set(key, value),
    removeItem: (key) => storage.delete(key),
  };
  const key = "osborn-pa-workbench:v1";
  await openPage(null, "today-seed", 375);
  const data = JSON.parse(storage.get(key));
  data.goals[1].bucket = "today";
  const original = JSON.stringify(data);
  storage.set(key, original);
  const first = await openPage(null, "today-pin", 375);
  const list = first.nodes["#today"];
  assert.match(list.querySelector(".focusGoal").textContent, /完成试点方案初稿/);
  button(list, "设为焦点").click();
  assert.equal(storage.get("focus:u_alice:2026-12-15"), "g2");
  assert.match(list.querySelector(".focusGoal").textContent, /约三位种子用户访谈/);
  assert.equal(storage.get(key), original);
  button(list, "取消固定").click();
  assert.ok(!storage.has("focus:u_alice:2026-12-15"));
  button(list, "设为焦点").click();
  const { nodes, timers } = await openPage(null, "today-reload", 375);
  const focus = () => nodes["#today"].querySelector(".focusGoal").textContent;
  assert.match(focus(), /约三位种子用户访谈/);
  const change = async (value) => {
    nodes["#actor"].value = value;
    nodes["#actor"].onchange();
    await settled();
  };
  await change("bob");
  assert.match(focus(), /评审定价假设/);
  assert.doesNotMatch(nodes["#today"].textContent, /约三位种子用户访谈/);
  await change("alice");
  assert.match(focus(), /约三位种子用户访谈/);
  assert.equal(timers[0].delay, 60000);
  now += timers[0].delay;
  timers[0].fn();
  await settled();
  assert.match(nodes["#today"].textContent, /12月16日 周三/);
  assert.match(focus(), /完成试点方案初稿/);
  assert.equal(storage.get(key), original);
});

test("day close at 320px keeps or moves each item independently and never completes the linked goal", async (t) => {
  const now = Date.parse("2026-12-16T01:00Z");
  t.mock.method(Date, "now", () => now);
  const { base } = emptyBase();
  await applyBaseSetup(base, MANIFEST, { timezone: "America/Los_Angeles" });
  const port = createBaseSdkPort(base);
  await port.addMemberOnce("viewer", "member");
  const { goal } = await port.createGoalOnce("g", { title: "写提案", ownerId: "viewer", bucket: "today" });
  const { block } = await port.createTimeBlockOnce("b", {
    title: "撰写", ownerId: "viewer", goalId: goal.id, startMs: now, endMs: now + 1800000,
  });
  const { nodes } = await openPage(base, "day-close", 320);
  const list = nodes["#today"];
  await button(list, "日结清单").onclick();
  assert.match(list.textContent, /12-15 日结清单.*待处理目标 · 1.*待处理时间块 · 1.*明日 07:00–07:30/);
  await button(list, "留在今天").onclick();
  assert.match(list.textContent, /还有 1 项待决定/);
  assert.match(list.textContent, /写提案.*已留在今天/);
  const move = button(list, "挪到明天");
  await Promise.all([move.onclick(), move.onclick()]);
  assert.match(list.textContent, /今天的清单已核对完/);
  assert.match(list.textContent, /未排目标 · 1.*已留在今天.*明日安排 12-16 · 1.*撰写/);
  assert.equal((await port.getTimeBlock(block.id)).revision, 2);
  assert.deepEqual(await port.getGoal(goal.id), goal);
  await button(list, "撤销保留").onclick();
  await button(list, "挪到明天").onclick();
  assert.match(list.textContent, /明日目标 · 1.*写提案.*已排时间.*今日完成目标 · 0/);
  assert.equal((await port.getGoal(goal.id)).status, "not_started");
  await button(list, "返回今日").onclick();
  assert.ok(button(list, "日结清单"));
  assert.equal((await port.listTimeBlocks()).length, 1);
});

test("Base Today refreshes after shift and generation, reuses both forms and writes only the chosen block", async (t) => {
  t.mock.method(Date, "now", () => Date.parse("2026-12-16T01:00Z")); // Dec 15 in this instance
  const { base } = emptyBase();
  const timezone = "America/Los_Angeles";
  await applyBaseSetup(base, MANIFEST, { timezone });
  const port = createBaseSdkPort(base);
  await port.addMemberOnce("viewer", "member");
  const { goal } = await port.createGoalOnce("goal", {
    title: "写提案", ownerId: "viewer", lastShiftDate: "2026-12-14", bucket: "tomorrow",
  });
  await port.createSeriesOnce("series", {
    seriesId: "daily", title: "晨会", goalId: goal.id, ownerId: "viewer", frequency: "daily",
    timezone, startLocal: "2026-12-15T08:00", durationMinutes: 30, endMode: "date", until: "2026-12-16",
  });
  const { project } = await port.createProjectOnce("project", {
    title: "样例", ownerId: "viewer", nextReview: "2026-12-15", reviewCadenceDays: 7,
  });
  const { nodes } = await openPage(base, "today-base", 375);
  const list = nodes["#today"];
  assert.match(list.textContent, /12月15日 周二.*写提案.*晨会.*08:00–08:30.*↻.*样例/);
  button(list, "安排…").click();
  assert.ok(nodes["#form"].open);
  assert.equal(nodes["#scheduleForm"].date.value, "2026-12-15");
  await submitDialog(nodes["#scheduleForm"]);
  const row = (name) => list.querySelector(".todaySchedule").querySelectorAll("li").find((el) => el.textContent.includes(name));
  assert.match(row("写提案").textContent, /09:00–10:00/);
  await button(row("写提案"), "完成").onclick();
  await settled();
  await button(row("晨会"), "取消").onclick();
  await settled();
  assert.match(row("写提案").textContent, /已完成/);
  assert.match(row("晨会").textContent, /已取消/);
  assert.equal(list.querySelector(".todaySchedule").querySelectorAll("button").length, 0);
  const [first, next, scheduled] = await port.listTimeBlocks();
  assert.equal(first.recurrenceException, "cancelled");
  assert.equal(next.state, "planned");
  assert.equal(scheduled.state, "done");
  assert.equal(scheduled.source, "workbench_form");
  assert.equal((await port.getGoal(goal.id)).status, "not_started");
  button(list, "记录复盘").click();
  const dialog = nodes["#reviewDialog"];
  assert.ok(dialog.open);
  const form = dialog.querySelector("form");
  form.querySelector("textarea").value = "已跟进";
  await submitDialog(form);
  assert.equal(dialog.open, false);
  assert.equal((await port.getProject(project.id)).nextReview, "2026-12-22");
  assert.match(list.textContent, /没有待复盘的项目/);
  assert.match(nodes["#log"].textContent, /记录复盘.*已保存.*取消安排.*已保存.*完成.*已保存/);
});

test("Base Today handles a legacy instance, stale blocks, and live updates to other members' busy count", async (t) => {
  t.mock.method(Date, "now", () => Date.parse("2026-12-15T01:00Z"));
  const { base } = emptyBase();
  await applyBaseSetup(base, MANIFEST, { profile: "F0" });
  const port = createBaseSdkPort(base);
  await port.addMemberOnce("viewer", "admin");
  const { timeBlocks } = await port.loadSchema();
  let refresh;
  timeBlocks.table.onRecordAdd = (fn) => { refresh = fn; };
  const row = { title: "初稿", ownerId: "viewer", startMs: Date.now(), endMs: Date.now() + 60000 };
  const { block } = await port.createTimeBlockOnce("mine", row);
  const { nodes } = await openPage(base, "today-f0", 375);
  const list = nodes["#today"];
  assert.match(list.textContent, /初稿.*升级数据表/);
  assert.equal(button(list, "记录复盘"), undefined);
  await timeBlocks.table.setRecord(block.id, { fields: { [timeBlocks.fields.get("start_at").id]: row.startMs - 60000 } });
  await button(list, "取消").onclick();
  await settled();
  assert.match(nodes["#log"].textContent, /版本冲突/);
  assert.equal((await port.getTimeBlock(block.id)).state, "planned");
  t.mock.method(globalThis, "setTimeout", (fn) => setImmediate(fn));
  await port.createTimeBlockOnce("other", { ...row, ownerId: "other", title: "保密内容" });
  refresh();
  await settled();
  assert.match(list.textContent, /其他成员今天有 1 段忙碌/);
  assert.doesNotMatch(list.textContent, /保密内容/);
});

test("blocked device storage keeps the pin on the open page and explains the limitation", async (t) => {
  t.mock.method(Date, "now", () => Date.parse("2026-12-15T01:00Z"));
  const { base } = emptyBase();
  await applyBaseSetup(base, MANIFEST);
  const port = createBaseSdkPort(base);
  await port.addMemberOnce("viewer", "member");
  for (const title of ["A", "B"]) {
    await port.createGoalOnce(title, { title, ownerId: "viewer", bucket: "today" });
  }
  const blocked = () => { throw new Error("unavailable"); };
  globalThis.localStorage = { getItem: blocked, setItem: blocked, removeItem: blocked };
  const { nodes, buttons } = await openPage(base, "today-blocked", 375);
  const page = nodes["#today"];
  button(page, "设为焦点").click();
  assert.match(page.textContent, /关闭页面后会失效/);
  assert.equal(document.activeElement, button(page, "找空档"));
  await buttons.workbench.onclick();
  await buttons.today.onclick();
  assert.match(page.querySelector(".focusGoal").textContent, /^B/);
  button(page, "取消固定").click();
  assert.match(page.querySelector(".focusGoal").textContent, /^A/);
  assert.equal(nodes["#log"].childElementCount, 0);
});

test("read-only identities get the right notice and no write controls in any view", async (t) => {
  t.mock.method(Date, "now", () => Date.parse("2026-12-15T01:00:00Z"));
  for (const [role, notice] of [
    ["unregistered", /加入工作台后可以/], ["inactive", /停用/], ["guest", /工作台只向访客展示已共享的内容/],
  ]) {
    const { base } = emptyBase();
    await applyBaseSetup(base, MANIFEST, { profile: role === "guest" ? "F0" : "F1" });
    const port = createBaseSdkPort(base);
    if (role !== "unregistered") {
      const { recordId } = await port.addMemberOnce("viewer", role === "inactive" ? "member" : role);
      const { members } = await port.loadSchema();
      if (role === "inactive") await members.table.setRecord(recordId, { fields: { [members.fields.get("active").id]: false } });
    }
    for (const title of ["甲", "乙"]) await port.createGoalOnce(title, { title, bucket: "today", ownerId: "viewer" });
    await port.createGoalOnce("private", { title: "隐藏目标", ownerId: "other", visibility: "private" });
    await port.createTimeBlockOnce("block", { title: "隐藏安排", ownerId: "viewer", startMs: Date.now(), endMs: Date.now() + 3600000 });
    await port.createProjectOnce("project", { title: "隐藏项目", ownerId: "viewer" });
    const { nodes, buttons, tabs } = await openPage(base, "readonly-" + role);
    assert.equal(nodes["#join"].hidden, role === "guest");
    if (role !== "guest") assert.equal(nodes["#joinRun"].hidden, role === "inactive");
    assert.equal(nodes["#upgrade"].hidden, role !== "guest");
    if (role === "guest") assert.ok(nodes["#upgradeRun"].disabled);
    assert.ok(nodes[".faults"].hidden);
    assert.match(nodes["#calendarHint"].textContent, notice);
    assert.match(nodes["#grid"].textContent, /忙碌/);
    assert.doesNotMatch(nodes["#grid"].textContent, /隐藏安排/);
    assert.equal(nodes["#grid"].querySelector("button"), undefined);
    for (const tab of tabs) {
      tab.click();
      await settled();
      const list = nodes["#goalList"];
      assert.ok(nodes["#newGoal"].hidden);
      assert.ok(nodes["#scheduleHint"].hidden);
      assert.match(list.textContent, notice);
      assert.match(list.textContent, /工作台未向你展示 1 个目标/);
      assert.doesNotMatch(list.textContent, /隐藏目标|还没有目标/);
      assert.equal(list.querySelectorAll(".goal").length, 2);
      for (const card of list.querySelectorAll(".goal")) {
        assert.ok(!card.draggable && !card.ondragstart);
        assert.equal(card.querySelector("button"), undefined);
        assert.match(card.querySelector(".readOnly").title, notice);
      }
    }
    for (const [view, id] of [["today", "#today"], ["projects", "#projectList"], ["reviews", "#reviewList"]]) {
      await buttons[view].onclick();
      const list = nodes[id];
      assert.match(list.textContent, notice);
      assert.doesNotMatch(list.textContent, /隐藏目标|隐藏安排|隐藏项目|设为焦点|取消固定|记录复盘|安排…/);
      assert.equal(list.querySelector("form"), undefined);
      assert.ok(nodes["#newProject"].hidden);
      if (view === "projects") assert.match(list.textContent, /工作台未向你展示这些项目/);
      if (view === "today") assert.match(list.textContent, /只读/);
    }
  }
});

test("member goal cards and calendar blocks gate both button and drag paths, including foreign drop data", async () => {
  const { nodes, tabs } = await openPage(null, "permissions-member");
  const grid = nodes["#grid"];
  for (const tab of tabs) {
    tab.click();
    await settled();
    const cards = nodes["#goalList"].querySelectorAll(".goal");
    const mine = cards.find((el) => el.dataset.goalId === "g1");
    const theirs = cards.find((el) => el.dataset.goalId === "g5");
    assert.ok(mine.draggable && mine.ondragstart && button(mine, "安排…"));
    assert.equal(Boolean(button(mine, "调整…")), tab.dataset.view === "priority");
    assert.ok(!theirs.draggable && !theirs.ondragstart);
    assert.equal(theirs.querySelector("button"), undefined);
    assert.equal(theirs.querySelector(".readOnly").textContent, "只读");
    assert.match(theirs.title, /负责人/);
  }
  const mine = grid.querySelector("button");
  assert.equal(mine.dataset.blockId, "tb_1");
  assert.ok(mine.draggable && mine.ondragstart && mine.onclick);
  const busy = grid.querySelectorAll("div").find((el) => el.dataset.blockId === "tb_2");
  assert.match(busy.textContent, /^忙碌/);
  assert.ok(!busy.draggable && !busy.ondragstart && !busy.onclick);
  const slot = grid.querySelector(".slot");
  for (const [kind, id] of [["goal", "g5"], ["block", "tb_2"]]) {
    const dataTransfer = { getData: (key) => key.endsWith("-" + kind) ? id : "" };
    await slot.ondrop({ currentTarget: slot, dataTransfer, preventDefault() {} });
    assert.match(nodes["#log"].children[0].textContent, /没有权限/);
    assert.doesNotMatch(nodes["#log"].textContent, /评审定价假设/);
  }
  mine.onclick({ clientX: 30, clientY: 100 });
  nodes["#actor"].value = "guest";
  nodes["#actor"].onchange();
  assert.equal(grid.textContent, "");
  assert.equal(document.body.querySelector(".popover"), undefined);
  await settled();
  assert.doesNotMatch(grid.textContent, /约三位种子用户访谈/);
  assert.match(nodes["#goalList"].textContent, /工作台未向你展示 6 个目标/);
  assert.doesNotMatch(nodes["#goalList"].textContent, /还没有目标/);
});

test("empty views, filtered views and failed reads are distinct, with a working retry and no stale calendar actions", async (t) => {
  t.mock.method(Date, "now", () => Date.parse("2026-12-15T01:00:00Z"));
  const { base } = emptyBase();
  await applyBaseSetup(base, MANIFEST);
  const port = createBaseSdkPort(base);
  await port.addMemberOnce("viewer", "member");
  const { nodes, tabs, buttons } = await openPage(base, "empty-and-retry");
  assert.match(nodes["#calendarHint"].textContent, /没有安排/);
  for (const tab of tabs) {
    tab.click();
    await settled();
    assert.match(nodes["#goalList"].textContent, /还没有目标/);
    assert.doesNotMatch(nodes["#goalList"].textContent, /工作台未向你展示|失败/);
  }
  await buttons.projects.onclick();
  assert.match(nodes["#projectList"].textContent, /还没有项目/);
  await buttons.reviews.onclick();
  assert.match(nodes["#reviewList"].textContent, /还没有项目/);
  await port.createProjectOnce("hidden", { title: "隐藏项目", ownerId: "other" });
  await port.createGoalOnce("hidden", { title: "隐藏目标", ownerId: "other", visibility: "private" });
  await port.createTimeBlockOnce("b", { title: "原安排", ownerId: "viewer", startMs: Date.now(), endMs: Date.now() + 3600000 });
  await buttons.workbench.onclick();
  const grid = nodes["#grid"];
  grid.querySelector("button").onclick({ clientX: 20, clientY: 60 });
  const { projects } = await port.loadSchema();
  const read = projects.table.getRecords;
  for (const [view, id, expected] of [
    ["workbench", "#goalList", /工作台未向你展示 1 个目标/], ["today", "#today", /工作台未向你展示 1 个目标/],
    ["projects", "#projectList", /工作台未向你展示这些项目/], ["reviews", "#reviewList", /工作台未向你展示这些项目的复盘/],
  ]) {
    projects.table.getRecords = async () => { throw new Error("raw SDK error"); };
    if (view === "workbench") tabs[0].click();
    else await buttons[view].onclick();
    await settled();
    const list = nodes[id];
    assert.match(list.textContent, /读取失败/);
    assert.doesNotMatch(list.textContent, /raw SDK|隐藏|还没有|工作台未向你展示/);
    assert.equal(document.body.querySelector(".popover"), undefined);
    if (view === "workbench") {
      assert.equal(grid.childElementCount, 0);
      assert.match(nodes["#calendarHint"].textContent, /读取失败/);
      assert.ok(nodes["#newGoal"].hidden);
    }
    projects.table.getRecords = read;
    await button(list, "重试").onclick();
    assert.match(list.textContent, expected);
    assert.doesNotMatch(list.textContent, /读取失败|隐藏目标|隐藏项目|还没有目标/);
    if (view === "workbench") assert.match(grid.textContent, /原安排/);
  }
});

test("375px buttons schedule then move the same block across weeks, rejecting invalid and stale edits in Chinese", async (t) => {
  t.mock.method(Date, "now", () => Date.parse("2026-12-16T01:00Z"));
  const { base } = emptyBase();
  await applyBaseSetup(base, MANIFEST, { timezone: "America/Los_Angeles" });
  const port = createBaseSdkPort(base);
  await port.addMemberOnce("viewer", "member");
  await port.createGoalOnce("g", { title: "<b>写周报</b>", ownerId: "viewer", bucket: "today" });
  const { nodes, buttons, tabs } = await openPage(base, "mobile-move", 375);
  await buttons.workbench.onclick();
  tabs[1].click();
  await settled();
  button(nodes["#goalList"], "安排…").click();
  const form = nodes["#scheduleForm"];
  assert.equal(nodes["#moveEndDate"].disabled, true);
  form.start.value = "09:15";
  form.end.value = "09:00";
  await submitDialog(form);
  assert.ok(nodes["#form"].open);
  assert.match(nodes["#formError"].textContent, /结束时间要晚于开始时间/);
  assert.match(nodes["#log"].textContent, /结束时间要晚于开始时间/);
  assert.equal((await port.listTimeBlocks()).length, 0);
  form.end.value = "09:45";
  await submitDialog(form);
  const [original] = await port.listTimeBlocks();
  assert.equal(original.source, "workbench_form");
  assert.equal(nodes["#grid"].querySelector(".slot"), undefined);
  await nodes["#calendarMode"].onclick();
  assert.ok(nodes["#grid"].querySelector(".slot").ondrop);
  assert.equal(nodes["#calendarMode"].textContent, "显示列表");
  await nodes["#calendarMode"].onclick();
  assert.equal(nodes["#grid"].querySelector(".slot"), undefined);
  const openMove = () => {
    const trigger = nodes["#grid"].querySelector("button");
    assert.equal(trigger.dataset.blockId, original.id);
    trigger.onclick({ currentTarget: trigger, clientX: 365, clientY: 500 });
    button(document.body.querySelector(".popover"), "改时间…").click();
    assert.ok(nodes["#form"].open);
    assert.match(nodes["#formTitle"].textContent, /改时间.*<b>写周报<\/b>/);
    assert.equal(nodes["#formTitle"].childElementCount, 0);
    assert.ok(nodes["#repeatLabel"].hidden && nodes["#repeatFrequency"].disabled);
    assert.equal(nodes["#moveEndDate"].disabled, false);
  };
  openMove();
  assert.deepEqual([form.date.value, form.start.value, form.end.value], ["2026-12-15", "09:15", "09:45"]);
  form.date.value = "2026-12-23";
  form.date.onchange();
  assert.equal(nodes["#moveEndDate"].value, "2026-12-23");
  form.start.value = "23:45";
  form.end.value = "00:30";
  nodes["#moveEndDate"].value = "2026-12-24";
  await Promise.all([submitDialog(form), submitDialog(form)]);
  assert.equal(nodes["#form"].open, false);
  const blocks = await port.listTimeBlocks();
  assert.equal(blocks.length, 1);
  const [moved] = blocks;
  assert.equal(moved.id, original.id);
  assert.equal(moved.goalId, original.goalId);
  assert.equal(moved.revision, 2);
  assert.equal(moved.startMs, Date.parse("2026-12-23T23:45-08:00"));
  assert.equal(moved.endMs, Date.parse("2026-12-24T00:30-08:00"));
  assert.match(nodes["#range"].textContent, /12-21/);
  openMove();
  assert.equal(nodes["#moveEndDate"].value, "2026-12-24");
  form.date.value = "2026-12-24";
  form.date.onchange();
  assert.equal(nodes["#moveEndDate"].value, "2026-12-25");
  const { timeBlocks } = await port.loadSchema();
  await timeBlocks.table.setRecord(moved.id, { fields: { [timeBlocks.fields.get("title").id]: [{ text: "另一处修改" }] } });
  await submitDialog(form);
  assert.match(nodes["#log"].textContent, /别人刚改过，已刷新，请重试/);
  assert.match(nodes["#grid"].textContent, /另一处修改/);
  assert.equal((await port.getTimeBlock(moved.id)).startMs, moved.startMs);
  assert.equal(nodes["#form"].open, false);
  assert.doesNotMatch(nodes["#log"].textContent, /end_not_after_start|conflict/);
});

test("Today can move a single occurrence without rewriting its series or creating a second block", async (t) => {
  t.mock.method(Date, "now", () => Date.parse("2026-12-15T01:00:00Z"));
  const { base } = emptyBase();
  await applyBaseSetup(base, MANIFEST);
  const port = createBaseSdkPort(base);
  await port.addMemberOnce("viewer", "member");
  await port.createSeriesOnce("series", {
    seriesId: "daily", title: "晨会", ownerId: "viewer", frequency: "daily", timezone: "Asia/Shanghai",
    startLocal: "2026-12-15T08:05", durationMinutes: 15, endMode: "date", until: "2026-12-16",
  });
  const { nodes } = await openPage(base, "today-move", 320);
  const [first, second] = await port.listTimeBlocks();
  button(nodes["#today"], "改时间…").click();
  assert.match(nodes["#formTitle"].textContent, /仅此一次/);
  const form = nodes["#scheduleForm"];
  assert.equal(form.start.value, "08:05");
  form.start.value = "10:10";
  form.end.value = "10:25";
  await submitDialog(form);
  const blocks = await port.listTimeBlocks();
  assert.equal(blocks.length, 2);
  assert.equal(blocks[0].occurrenceKey, first.occurrenceKey);
  assert.equal(blocks[0].recurrenceException, "moved");
  assert.deepEqual(blocks[1], second);
  assert.match(nodes["#today"].textContent, /10:10–10:25/);
});

test("failed saves and join attempts use safe Chinese feedback and restore the controls", async () => {
  const { base } = emptyBase();
  await applyBaseSetup(base, MANIFEST);
  const port = createBaseSdkPort(base);
  const { nodes: join } = await openPage(base, "join-error");
  const { members, goals } = await port.loadSchema();
  const read = members.table.getRecords;
  const fail = async () => { throw new Error("private SDK details"); };
  members.table.getRecords = fail;
  await join["#joinRun"].onclick();
  assert.match(join["#joinStatus"].textContent, /加入失败.*保存失败/);
  assert.equal(join["#joinRun"].disabled, false);
  members.table.getRecords = read;
  await port.addMemberOnce("viewer", "member");
  const { nodes } = await openPage(base, "save-error");
  nodes["#newGoal"].title.value = "草稿";
  goals.table.getRecords = fail;
  await nodes["#newGoal"].onsubmit({ preventDefault() {} });
  await settled();
  assert.equal(nodes["#newGoalSubmit"].disabled, false);
  assert.equal(nodes["#newGoal"].title.value, "草稿");
  assert.match(nodes["#log"].textContent, /保存失败/);
  assert.doesNotMatch(nodes["#log"].textContent, /private SDK details|save_failed/);
});

test("a local storage failure is explicit, preserves session edits, and never overwrites an unreadable store", async () => {
  let saved;
  let writes = 0;
  globalThis.localStorage = {
    getItem: () => saved,
    setItem(key, value) {
      if (++writes > 1) throw new Error("storage unavailable");
      saved = value;
    },
  };
  const { nodes, tabs } = await openPage(null, "local-save-failed");
  const form = nodes["#newGoal"];
  form.title.value = "本页目标";
  await form.onsubmit({ preventDefault() {} });
  tabs[1].click();
  await settled();
  assert.equal(nodes["#storageHint"].hidden, false);
  assert.match(nodes["#storageHint"].textContent, /保存失败.*当前页面/);
  assert.match(nodes["#log"].textContent, /仅保存在本页/);
  assert.match(nodes["#goalList"].textContent, /本页目标/);
  saved = "{";
  const broken = await openPage(null, "local-read-failed");
  assert.match(broken.nodes["#storageHint"].textContent, /读取失败/);
  assert.equal(writes, 2);
});

test("dragging uses the displayed revision and rescheduling a fresh block keeps its duration", async (t) => {
  t.mock.method(Date, "now", () => Date.parse("2026-12-15T01:00:00Z"));
  const { base } = emptyBase();
  await applyBaseSetup(base, MANIFEST);
  const port = createBaseSdkPort(base);
  await port.addMemberOnce("viewer", "member");
  const duration = 45 * 60000;
  const { block } = await port.createTimeBlockOnce("key", {
    title: "整理", ownerId: "viewer", startMs: Date.now(), endMs: Date.now() + duration,
  });
  const { nodes } = await openPage(base, "drag-revision");
  const grid = nodes["#grid"];
  const drag = async () => {
    const data = new Map();
    const dataTransfer = { setData: (key, value) => data.set(key, value), getData: (key) => data.get(key) };
    grid.querySelector("button").ondragstart({ dataTransfer });
    const slot = grid.querySelector(".slot");
    await slot.ondrop({ currentTarget: slot, dataTransfer, preventDefault() {} });
    await settled();
  };
  await port.updateTimeBlockIfRevision("other", block.id, 1, { title: "已修改" });
  await drag();
  assert.match(nodes["#log"].textContent, /别人刚改过，已刷新，请重试/);
  assert.equal((await port.getTimeBlock(block.id)).startMs, block.startMs);
  await drag();
  const moved = await port.getTimeBlock(block.id);
  assert.equal(moved.title, "已修改");
  assert.equal(moved.startMs, Date.parse("2026-12-14T07:00:00+08:00"));
  assert.equal(moved.endMs - moved.startMs, duration);
});

test("a busy block offers refresh and a late same-revision overwrite corrects the receipt", async (t) => {
  t.mock.method(Date, "now", () => Date.parse("2026-12-15T01:00:00Z"));
  const { base } = emptyBase();
  await applyBaseSetup(base, MANIFEST);
  const port = createBaseSdkPort(base);
  await port.addMemberOnce("viewer", "member");
  const { block } = await port.createTimeBlockOnce("key", {
    title: "合成安排", ownerId: "viewer", startMs: Date.now(), endMs: Date.now() + 3600000,
  });
  const { timeBlocks: { table, fields } } = await port.loadSchema();
  const set = (key, text) => table.setRecord(block.id, { fields: { [fields.get(key).id]: [{ text }] } });
  await set("edit_lease", `${Date.now() + 30000}:other`);
  const { nodes, buttons } = await openPage(base, "block-busy");
  const grid = nodes["#grid"];
  const log = nodes["#log"];
  const drag = async () => {
    const data = new Map();
    const dataTransfer = { setData: (key, value) => data.set(key, value), getData: (key) => data.get(key) };
    grid.querySelector("button").ondragstart({ dataTransfer });
    const slot = grid.querySelector(".slot");
    await slot.ondrop({ currentTarget: slot, dataTransfer, preventDefault() {} });
    await settled();
  };
  await drag();
  assert.equal((await port.getTimeBlock(block.id)).revision, 1);
  assert.match(log.textContent, /另一处正在保存/);
  await set("edit_lease", "");
  await set("title", "新安排");
  await button(log, "刷新安排").onclick();
  assert.match(grid.textContent, /新安排/);
  await drag();
  assert.match(log.textContent, /已保存/);
  await set("last_operation_key", "another-writer");
  await buttons.today.onclick();
  assert.match(log.textContent, /同一版本被另一处修改/);
  assert.doesNotMatch(log.textContent, /已保存/);
});
