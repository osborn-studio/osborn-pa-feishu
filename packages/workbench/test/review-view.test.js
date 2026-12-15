import { test } from "node:test";
import assert from "node:assert/strict";
import { createReviewForm, createReviewView } from "../src/review-view.js";
import { createProjectCard, rankProjects } from "../src/project-card.js";
import { projectFeaturesForPlan } from "../src/base-setup.js";
import { ACTORS, buildSeed, upgradePreview } from "../src/seed.js";

// No markup properties. Setting one on any element fails the test.
const document = {
  createElement(tag) {
    let text = "";
    const children = [];
    return Object.seal({
      tag, children, className: "", id: "", dataset: {}, value: "", required: false, disabled: false,
      name: "", type: "", min: "", max: "", maxLength: 0, rows: 0, onclick: null, onsubmit: null, oninput: null, onchange: null,
      setAttribute() {}, append(...nodes) { children.push(...nodes); },
      set textContent(value) { text = String(value); children.length = 0; },
      get textContent() { return text + children.map((node) => node.textContent).join(""); },
    });
  },
};
const all = (node) => [node, ...node.children.flatMap(all)];
const byTag = (node, tag) => all(node).filter((el) => el.tag === tag);
const byClass = (node, cls) => all(node).find((el) => el.className === cls);
const button = (node, label) => byTag(node, "button").find((b) => b.textContent === label);
const today = "2026-11-02";
const tz = "Asia/Shanghai";
const now = Date.parse("2026-11-01T16:05:00Z");
const viewer = { userId: "a", role: "member", projectIds: ["shared"] };
const project = { id: "p", title: "试点", ownerId: "a", nextReview: "2026-10-29" };
const review = { id: "r", projectId: "p", reviewerId: "b", reviewedAt: now, conclusion: "结论", nextReview: "2026-11-09" };
const view = (options = {}) => createReviewView(document, {
  today, tz, viewer, projects: [project], reviews: [], onRecord() {}, ...options,
});

test("the queue orders overdue projects before today, then the next seven days, with readable projects only", () => {
  const opened = [];
  const projects = [
    { ...project, id: "today", title: "今天到期", nextReview: today },
    { ...project, id: "late", title: "下周以后", nextReview: "2026-11-10" },
    { ...project, id: "shared", ownerId: "b", title: "只读" },
    { ...project, id: "other", ownerId: "b", title: "不可见" },
    { ...project, id: "none", title: "无日期", nextReview: null },
    { ...project, id: "urgent", title: "最早到期", nextReview: "2026-10-28" },
    project, { ...project, id: "soon", title: "明天到期", nextReview: "2026-11-03" },
  ];
  const node = view({ projects, reviews: [review], onRecord: (p) => opened.push(p.id) });
  const due = byClass(node, "reviewDue");
  const soon = byClass(node, "reviewSoon");
  assert.match(due.textContent, /待复盘.*最早到期.*2026-10-28.*逾期 5 天.*只读.*逾期 4 天.*今天到期.*2026-11-02/);
  assert.match(soon.textContent, /即将复盘.*明天到期.*试点.*2026-11-09/);
  assert.doesNotMatch(due.textContent, /试点/);
  assert.doesNotMatch(node.textContent, /不可见|无日期|下周以后/);
  for (const b of byTag(node, "button")) b.onclick();
  assert.deepEqual(opened, ["urgent", "today", "soon", "p"]);
});

test("history limits visible rows to 20 after filtering, with literal multiline text, local dates and optional labels", () => {
  const unsafe = "<img src=x onerror=alert(1)>";
  const reviews = Array.from({ length: 23 }, (_, i) => ({ ...review, id: String(i), reviewedAt: now + i, conclusion: "第" + i + "条" }));
  reviews.push({ ...review, reviewedAt: now + 30, reviewerId: "unknown", conclusion: unsafe + "\n第二行" },
    { ...review, reviewedAt: now + 40, projectId: "private", conclusion: "不可见" });
  const node = view({ reviews, reviewerLabel: (id) => id === "b" ? "同事" : undefined });
  const history = byClass(node, "reviewHistory");
  const rows = byTag(history, "li");
  assert.equal(rows.length, 20);
  assert.ok(rows[0].textContent.includes(unsafe + "\n第二行"));
  assert.match(rows[1].textContent, /2026-11-02.*试点.*同事.*第22条/);
  assert.match(rows.at(-1).textContent, /第4条/);
  assert.doesNotMatch(history.textContent, /不可见|unknown|undefined|第3条/);
  assert.equal(byTag(node, "img").length, 0);
  assert.equal(reviews[0].conclusion, "第0条");
});

test("equal timestamps use the same record for history, project details and the next date", () => {
  const reviews = [
    { ...review, id: "reca", conclusion: "另一条" },
    { ...review, id: "recB", conclusion: "首条", nextReview: "2026-11-05" },
  ];
  const history = byClass(view({ reviews }), "reviewHistory");
  const [item] = rankProjects([project], [], viewer, now, tz, reviews);
  assert.ok(byTag(history, "li")[0].textContent.endsWith(item.lastReview.conclusion));
  assert.equal(item.nextReview, "2026-11-05");
});

test("review form defaults to cadence or 14 days and guards blank and double submissions", async () => {
  const writes = [];
  let closed = 0;
  const make = (p) => createReviewForm(document, p, {
    today, onSave: async (values) => { writes.push(values); return { status: "committed" }; }, onClose: () => closed++,
  });
  assert.equal(byTag(make(project), "input")[0].value, "2026-11-16");
  const form = make({ ...project, reviewCadenceDays: 5 });
  const [conclusion] = byTag(form, "textarea");
  const [date] = byTag(form, "input");
  assert.equal(date.type, "date");
  assert.equal(date.value, "2026-11-07");
  assert.equal(conclusion.maxLength, 2000);
  assert.equal(conclusion.required, true);
  const submit = () => form.onsubmit({ preventDefault() {} });
  conclusion.value = "   ";
  await submit();
  assert.deepEqual(writes, []);
  conclusion.value = "  完成回访  ";
  date.value = "2026-11-08";
  await Promise.all([submit(), submit()]);
  assert.deepEqual(writes, [{ conclusion: "完成回访", nextReview: "2026-11-08" }]);
  assert.equal(closed, 1);
  button(make(project), "取消").onclick();
  assert.equal(closed, 2);
});

test("project cards and the queue use the same effective date and only show the latest first line in details", () => {
  const reviews = [{ ...review, conclusion: "<b>原文</b>\r\n第二行" }, { ...review, reviewedAt: now - 1, conclusion: "上上次" }];
  const ranked = rankProjects([project], [], viewer, now, tz, reviews);
  assert.equal(ranked[0].staleReviewPressure, 0);
  assert.equal(project.nextReview, "2026-10-29");
  let opened;
  const card = createProjectCard(document, ranked[0], {
    tz, onRecord: (p) => { opened = p.id; },
  });
  assert.match(card.textContent, /下次复盘 2026-11-09.*上次复盘.*2026-11-02.*<b>原文<\/b>/);
  assert.doesNotMatch(card.textContent, /第二行|上上次/);
  button(card, "记录复盘").onclick();
  assert.equal(opened, "p");
  const read = createProjectCard(document, { ...ranked[0], editable: false }, { onRecord() {} });
  assert.equal(button(read, "记录复盘"), undefined);
});

test("empty states and partial upgrades keep old history readable without exposing unsafe writes", () => {
  assert.match(view({ projects: [] }).textContent, /项目中心/);
  assert.match(view().textContent, /还没有复盘记录/);
  const missing = projectFeaturesForPlan([{ op: "create_table", table: "复盘" }]);
  const node = view({ ...missing });
  assert.match(node.textContent, /升级数据表/);
  assert.equal(button(node, "记录复盘"), undefined);
  for (const [table, name] of [["复盘", "business_id"], ["项目", "last_operation_key"]]) {
    const features = projectFeaturesForPlan([{ op: "create_field", table, field: { name } }]);
    const old = view({ ...features, reviews: [review] });
    assert.match(old.textContent, /结论/);
    assert.match(old.textContent, /升级数据表/);
    assert.equal(button(old, "记录复盘"), undefined);
    const [item] = rankProjects([project], [], viewer, now, tz, [review]);
    const card = createProjectCard(document, item, { ...features, onRecord() {} });
    assert.equal(button(card, "记录复盘"), undefined);
  }
});

test("the preview has one overdue project, example history and preserves saved edits and reviews", () => {
  const seed = buildSeed(today, tz, "2026-11-08");
  const page = view({ ...seed, viewer: ACTORS.alice, today: "2026-11-08" });
  assert.equal(byTag(byClass(page, "reviewDue"), "li").filter((li) => li.textContent.includes("逾期")).length, 1);
  assert.ok(byTag(byClass(page, "reviewHistory"), "li").length >= 2);
  const saved = { ...seed, projects: [{ ...seed.projects[0], nextReview: "2027-01-01" }], reviews: undefined };
  const upgraded = upgradePreview(saved, seed);
  assert.equal(upgraded.projects[0].nextReview, "2027-01-01");
  assert.ok(upgraded.reviews.length);
  assert.ok(upgraded.reviews.every((r) => r.projectId === "p_launch"));
  assert.equal(upgradePreview(upgraded, seed), upgraded);
});
