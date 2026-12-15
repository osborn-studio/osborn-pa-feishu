import { test } from "node:test";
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
    tagName: tag.toUpperCase(), dataset: {}, style: {}, classList: { add() {} }, children, hidden: false,
    get textContent() { return text + children.map((el) => el.textContent).join(""); },
    set textContent(value) { children.length = 0; text = String(value); },
    get childElementCount() { return children.length; },
    append(...nodes) { children.push(...nodes); },
    prepend(node) { children.unshift(node); },
    replaceChildren(...nodes) { this.textContent = ""; this.append(...nodes); },
    setAttribute(key, value) { this[key] = value; },
    getAttribute(key) { return this[key]; },
    addEventListener() {},
    querySelectorAll(selector) {
      const match = (el) => selector === "." + el.className || selector.toUpperCase() === el.tagName;
      return children.flatMap((el) => [...(match(el) ? [el] : []), ...el.querySelectorAll(selector)]);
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
  nodes[".layout"] = nodes["#workbench"];
  for (const key of [".log", ".faults", ".weekControls"]) nodes[key] = element("div");
  nodes["#newGoal"].bucket = element("select");
  const form = nodes["#newProject"];
  form.append(element("button"));
  form.elements = { title: element("input"), dueDate: element("input") };
  form.reset = () => { form.elements.title.value = form.elements.dueDate.value = ""; };
  const doc = {
    body: element("body"), createElement: element, querySelector: (selector) => nodes[selector],
    querySelectorAll: (selector) => selector === ".views button" ? buttons : [],
  };
  let reloads = 0;
  Object.assign(globalThis, {
    document: doc, window: { addEventListener() {} }, location: { reload() { reloads++; } },
    Option: class { constructor(text, value) { this.textContent = text; this.value = value; } },
    __osbornBitable: { base, bridge: { async getUserId() { return "viewer"; } } },
  });
  await import(`../src/app.js?${name}`);
  await settled();
  return { nodes, buttons, reloads: () => reloads };
}

test("sidebar opens F0, resumes a failed upgrade, and wires F1 project actions to receipts", async (t) => {
  t.after(() => {
    for (const key of ["document", "window", "location", "Option", "__osbornBitable"]) delete globalThis[key];
  });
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
