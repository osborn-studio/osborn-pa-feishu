import { test } from "node:test";
import assert from "node:assert/strict";
import { createQuadrantMatrix } from "../src/quadrant.js";
import { createGoalDetails } from "../src/goal-card.js";

// No HTML parser or writable markup properties, including on the cards.
const document = {
  createElement(tagName) {
    let nodes = [];
    return Object.seal({
      tagName, className: "",
      append(...items) { nodes.push(...items); },
      set textContent(value) { nodes = [String(value)]; },
      get textContent() { return nodes.map((n) => typeof n === "string" ? n : n.textContent).join(""); },
      get children() { return nodes.filter((n) => typeof n !== "string"); },
    });
  },
};

const goal = (title, importanceManual, urgencyManual) => ({ title, importanceManual, urgencyManual, bucket: "today" });
const renderCard = (g) => createGoalDetails(document, g);

test("matrix scores the four boundary cases in reading order, with counts and hints", () => {
  const goals = [
    goal("丁", 49, 49), goal("丙", 49, 50), goal("乙", 50, 49),
    { ...goal("甲", 50, 50), quadrant: "not_important_not_urgent" },
  ];
  const before = structuredClone(goals);
  const matrix = createQuadrantMatrix(document, goals, { renderCard });
  assert.equal(matrix.className, "quadrantMatrix");
  assert.deepEqual(matrix.children.map(({ children: [heading, hint, card] }) =>
    [heading.textContent, hint.textContent, card.children[0].textContent]), [
    ["重要且紧急（1）", "先做", "甲"], ["重要不紧急（1）", "排时间", "乙"],
    ["紧急不重要（1）", "尽量委派或压缩", "丙"], ["不重要不紧急（1）", "可以放下", "丁"],
  ]);
  assert.deepEqual(goals, before);
});

test("each quadrant orders scored cards by score, importance and Chinese title, with defaults and literal text", () => {
  const unsafe = "<img src=x onerror=alert(1)>";
  const matrix = createQuadrantMatrix(document, [
    goal("乙", 60, 40), goal("甲", 60, 40), goal("高分", 90, 40), goal("同分更重要", 61, 38),
    goal("默认"), goal(unsafe, 0, 0), goal("较高", 49, 49),
  ], { renderCard });
  const [, plan, , drop] = matrix.children;
  const titles = (cell) => cell.children.slice(2).map((card) => card.children[0].textContent);
  assert.equal(plan.children[0].textContent, "重要不紧急（5）");
  assert.deepEqual(titles(plan), ["高分", "同分更重要", "甲", "乙", "默认"]);
  assert.equal(plan.children.at(-1).children[1].textContent, "P2 分 44 · 今日");
  assert.deepEqual(titles(drop), ["较高", unsafe]);
  assert.deepEqual(drop.children.at(-1).children[0].children, []);
});

test("empty and fully finished lists keep all four empty cells without rendering cards", () => {
  for (const goals of [[], [{ archived: true }, { done: true }, { status: "done" }]]) {
    const matrix = createQuadrantMatrix(document, goals, { renderCard: () => assert.fail("unexpected card") });
    assert.equal(matrix.children.length, 4);
    for (const cell of matrix.children) {
      assert.match(cell.children[0].textContent, /（0）$/);
      assert.equal(cell.children[2].textContent, "（空）");
    }
  }
});
