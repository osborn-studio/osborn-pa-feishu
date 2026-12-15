import { test } from "node:test";
import assert from "node:assert/strict";
import { createProjectCard, rankProjects } from "../src/project-card.js";
import { ACTORS, buildSeed, upgradePreview } from "../src/seed.js";
import { createMemoryPort } from "../../rules/src/memory-port.js";
import { projectFeaturesForPlan } from "../src/base-setup.js";

// No HTML parser. Assignments to unsupported DOM properties fail immediately.
const document = {
  createElement(tag) {
    let children = [];
    let text = "";
    return Object.seal({
      tagName: tag.toUpperCase(), dataset: {}, className: "", value: "", name: "", type: "",
      min: "", max: "", maxLength: 0, required: false, disabled: false,
      oninput: null, onchange: null, onsubmit: null, onclick: null,
      append(...nodes) { children.push(...nodes); },
      get children() { return children; },
      get textContent() { return text + children.map((child) => child.textContent).join(""); },
      set textContent(value) { text = String(value); children = []; },
    });
  },
};
const all = (node) => [node, ...node.children.flatMap(all)];
const byClass = (node, cls) => all(node).find((el) => el.className === cls);
const byTag = (node, tag) => all(node).filter((el) => el.tagName === tag);
const byName = (node, name) => all(node).find((el) => el.name === name);
const submit = (form) => form.onsubmit({ preventDefault() {} });
const tz = "Asia/Shanghai";
const now = Date.parse("2026-11-01T16:30:00Z"); // Monday locally
const project = { id: "p", title: "试点", ownerId: "u_alice", importanceManual: 80, urgencyManual: 20, attentionState: "parked" };
const ranked = (extra, people = []) => rankProjects([{ ...project, ...extra }], people, ACTORS.alice, now, tz)[0];

test("upgrading a saved local preview keeps edits and adds the new examples only once", () => {
  const seed = buildSeed("2026-11-02", tz);
  const saved = { projects: [{ id: "p_launch", title: "旧标题" }], goals: [{ id: "custom" }], timeBlocks: [], operations: [] };
  const next = upgradePreview(saved, seed);
  assert.equal(next.projects.length, 4);
  assert.equal(next.projects[0].title, "旧标题");
  assert.equal(next.projects[0].ownerId, ACTORS.alice.userId);
  assert.deepEqual(next.goals, saved.goals);
  assert.deepEqual(next.timeBlocks, []);
  assert.deepEqual(next.stakeholders, seed.stakeholders);
  assert.equal(upgradePreview(next, seed), next);
});

test("preview scores only visible projects, groups people by project and sorts by score even with a pin", async () => {
  const seed = buildSeed("2026-11-02", tz);
  const port = createMemoryPort(seed);
  const projects = await port.listProjects();
  const people = await port.listStakeholders();
  const forUser = (user) => rankProjects(projects, people, user, now, tz);
  const items = forUser(ACTORS.alice);
  assert.equal(items.length, 4);
  assert.equal(items[0].id, "p_launch");
  assert.deepEqual(items[0].stakeholderHeatPerPerson, [37, 6]);
  assert.equal(items[0].stakeholderHeatSum, 43);
  assert.equal(items[0].stakeholderHeat, 28);
  assert.equal(items.at(-1).id, "p_library");
  assert.deepEqual(items.at(-1).stakeholders, []);
  assert.equal(items.find((p) => p.id === "p_support").editable, false);
  assert.ok(items.every((p, i) => !i || p.score <= items[i - 1].score));
  assert.ok(seed.goals.some((g) => g.projectId === "p_launch"));
  assert.deepEqual(forUser(ACTORS.guest), []);
  assert.deepEqual(forUser(ACTORS.bob).map((p) => p.id), ["p_launch", "p_support"]);
  assert.deepEqual(rankProjects([project, { ...project, id: "low", importanceManual: 10, pinnedTier: "P0" }],
    [], ACTORS.alice, now, tz).map((p) => p.id), ["p", "low"]);
});

test("card shows intermediate scores, contact heat, capped sum, date and derived vs pinned priority as literal text", () => {
  const unsafe = "<img src=x onerror=alert(1)>";
  const item = ranked({
    title: unsafe, dueDate: "2026-11-02", nextReview: "2026-10-31", pinnedTier: "P3", pinReason: unsafe,
    pinnedQuadrant: "not_important_urgent", importanceReason: unsafe, urgencyReason: "constructor",
  }, [{ label: unsafe, projectId: "p", influence: 100, sentiment: "blocked", nextTouchpoint: "2026-11-01" }]);
  const card = createProjectCard(document, item);
  assert.equal(byTag(card, "H2")[0].textContent, unsafe);
  assert.equal(byClass(card, "projectScore").textContent, `${item.score} 分`);
  assert.equal(byClass(card, "projectPriority").textContent, "P3不重要紧急搁置");
  assert.equal(byClass(card, "pinNote").textContent, "已置顶：" + unsafe);
  assert.match(card.textContent, /自动推算：重要紧急 · P0/);
  assert.equal(byClass(card, "projectDates").textContent, "截止 2026-11-02 · 下次复盘 2026-10-31");
  assert.deepEqual(byTag(card, "DT").map((n) => n.textContent), ["截止压力", "复盘逾期压力", "相关人热度", "冷却", "动态紧急度"]);
  assert.deepEqual(byTag(card, "DD").map((n) => n.textContent), ["30", "6", "28（合计 38）", "10", "74"]);
  assert.equal(byClass(card, "projectPeople").textContent, unsafe + "影响力 100 · 受阻 · 热度 38下次联系 2026-11-01");
  assert.equal(byTag(card, "IMG").length, 0);
});

test("read-only projects have no controls, incomplete F1 hides only affected actions", () => {
  const item = ranked({ pinnedTier: "P1", pinReason: "重点" });
  const read = createProjectCard(document, { ...item, editable: false });
  assert.match(read.textContent, /只有查看权限/);
  assert.equal(byTag(read, "BUTTON").length, 0);
  assert.equal(byTag(read, "INPUT").length, 0);
  const old = createProjectCard(document, item, { stakeholdersAvailable: false, updatesAvailable: false });
  assert.match(old.textContent, /上方升级数据表，启用相关人/);
  assert.match(old.textContent, /上方升级数据表，启用调整和置顶/);
  assert.equal(byTag(old, "FORM").length, 0);
  const partial = createProjectCard(document, item, { stakeholdersAvailable: false });
  assert.equal(byTag(partial, "FORM").length, 2);
  assert.equal(byClass(partial, "addStakeholder"), undefined);
});

test("existing stakeholder heat remains visible when only the create key is missing", () => {
  const features = projectFeaturesForPlan([{ op: "create_field", table: "相关人", field: { name: "business_id" } }]);
  const item = ranked({}, [{ projectId: "p", label: "渠道代表", sentiment: "neutral", influence: 40 }]);
  const card = createProjectCard(document, item, features);
  assert.equal(byTag(card, "DD")[2].textContent, "10");
  assert.match(card.textContent, /渠道代表.*上方升级数据表，再添加相关人/);
  assert.equal(byClass(card, "addStakeholder"), undefined);
  assert.ok(byClass(card, "updateProjectInputs"));
});

test("pin form requires a target and a trimmed reason, supports quadrant alone and clearing a pin", async () => {
  const actions = [];
  const options = { onAction: (...args) => actions.push(args) };
  const card = createProjectCard(document, ranked({}), options);
  const [form] = byTag(byClass(card, "pinProject"), "FORM");
  const [button] = byTag(form, "BUTTON");
  assert.ok(button.disabled);
  byName(form, "reason").value = "  理由  ";
  form.oninput();
  assert.ok(button.disabled);
  byName(form, "quadrant").value = "important_urgent";
  byName(form, "reason").value = "   ";
  form.onchange();
  assert.ok(button.disabled);
  await submit(form);
  assert.equal(actions.length, 0);
  byName(form, "reason").value = "  理由  ";
  form.oninput();
  assert.ok(!button.disabled);
  await submit(form);
  assert.deepEqual(actions[0], ["pinProject", { quadrant: "important_urgent", tier: null, reason: "理由" }]);
  const pinned = createProjectCard(document, ranked({ pinnedQuadrant: "important_urgent", pinReason: "理由" }), options);
  assert.match(pinned.textContent, /自动推算：重要不紧急 · P2 · 按置顶象限推算 P0/);
  await byTag(pinned, "BUTTON").find((el) => el.textContent === "取消置顶").onclick();
  assert.deepEqual(actions[1], ["unpinProject", {}]);
});

test("forms pass numbers, blank dates as null, optional reasons and contact inputs without double submits", async () => {
  const actions = [];
  const card = createProjectCard(document, ranked({ dueDate: "2026-12-01" }), { onAction: (...args) => actions.push(args) });
  const [form] = byTag(byClass(card, "updateProjectInputs"), "FORM");
  byName(form, "dueDate").value = "";
  byName(form, "importanceReason").value = "投入";
  byName(form, "urgencyManual").value = "0";
  byName(form, "nextReview").value = "2026-11-03";
  await Promise.all([submit(form), submit(form)]);
  assert.deepEqual(actions, [["updateProjectInputs", {
    importanceManual: 80, urgencyManual: 0, importanceReason: "投入", urgencyReason: "",
    dueDate: null, nextReview: "2026-11-03", attentionState: "parked",
  }]]);
  const [add] = byTag(byClass(card, "addStakeholder"), "FORM");
  assert.ok(byTag(add, "BUTTON")[0].disabled);
  byName(add, "label").value = "  项目组  ";
  await submit(add);
  assert.deepEqual(actions[1], ["addStakeholder", { label: "项目组", influence: 40, sentiment: "neutral", nextTouchpoint: null }]);
});
