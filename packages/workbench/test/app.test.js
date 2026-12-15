import { afterEach, test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { emptyBase } from "./fake-base.js";
import { applyBaseSetup } from "../src/base-setup.js";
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

async function openPage(base, name) {
  const nodes = {};
  for (const [markup, tag, id] of html.matchAll(/<(\w+)[^>]* id="(\w+)"[^>]*>/g)) {
    nodes["#" + id] = Object.assign(element(tag), { hidden: markup.includes(" hidden") });
  }
  const buttons = [...html.matchAll(/<button [^>]*aria-controls="(\w+)" aria-pressed="\w+"/g)]
    .map(([, id]) => Object.assign(element("button"), { "aria-controls": id }));
  const tabs = [...html.matchAll(/<button role="tab" data-view="(\w+)"/g)]
    .map(([, view]) => Object.assign(element("button"), { dataset: { view } }));
  nodes[".layout"] = nodes["#workbench"];
  for (const key of [".log", ".faults", ".weekControls"]) nodes[key] = element("div");
  nodes["#newGoal"].bucket = element("select");
  for (const name of ["date", "start", "end"]) nodes["#scheduleForm"][name] = element("input");
  const form = nodes["#newProject"];
  form.append(element("button"));
  form.elements = { title: element("input"), dueDate: element("input") };
  form.reset = () => { form.elements.title.value = form.elements.dueDate.value = ""; };
  const doc = {
    body: element("body"), createElement: element, querySelector: (selector) => nodes[selector],
    querySelectorAll: (selector) => selector === ".views button" ? buttons : selector === ".tabs [role=tab]" ? tabs : [],
  };
  let reloads = 0;
  Object.assign(globalThis, {
    document: doc, window: { addEventListener() {} }, location: { reload() { reloads++; } },
    Option: class { constructor(text, value) { this.textContent = text; this.value = value; } },
    __osbornBitable: { base, bridge: { async getUserId() { return "viewer"; } } },
  });
  await import(`../src/app.js?${name}`);
  await settled();
  return { nodes, buttons, tabs, reloads: () => reloads };
}

afterEach(() => {
  for (const key of ["document", "window", "location", "Option", "__osbornBitable"]) delete globalThis[key];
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
  const { nodes, buttons, reloads } = await openPage(base, "old");
  assert.equal(nodes["#setup"].hidden, true);
  assert.equal(nodes["#upgrade"].hidden, false);
  assert.match(nodes["#upgradeDetail"].textContent, /相关人、复盘、重复系列/);
  assert.equal(nodes["#workbench"].hidden, false);
  assert.ok(nodes["#grid"].childElementCount);
  buttons[1].onclick();
  await settled();
  assert.equal(nodes["#projects"].hidden, false);
  assert.equal(nodes["#workbench"].hidden, true);
  assert.match(nodes["#projectList"].textContent, /已有项目.*上方升级数据表/);
  assert.equal(nodes["#projectList"].querySelectorAll("form").length, 0);
  buttons[0].onclick();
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
  upgraded.buttons[1].onclick();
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
});
