import { test } from "node:test";
import assert from "node:assert/strict";
import { createGoalDetails, createBucketSection } from "../src/goal-card.js";

// Seal each element so writes to unsupported DOM properties fail the test.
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

const goal = { title: "Review", tier: "P2", score: 44, bucket: "today", visibility: "private" };

test("goal details and bucket heading preserve the localized labels and structure", () => {
  const details = createGoalDetails(document, goal);
  assert.equal(details.tagName, "div");
  assert.deepEqual(details.children.map((el) => [el.tagName, el.className]), [["div", "title"], ["div", "meta"]]);
  const [title, meta] = details.children;
  assert.equal(title.textContent, "Review");
  assert.equal(meta.textContent, "P2 分 44 · 今日 · 工作台限制展示，源表权限不变");
  assert.equal(meta.children[0].className, "tier");
  assert.equal(meta.children[0].textContent, "P2");

  const section = createBucketSection(document, goal.bucket);
  assert.equal(section.tagName, "div");
  assert.equal(section.className, "bucket");
  assert.deepEqual(section.children.map((el) => el.tagName), ["h4"]);
  assert.equal(section.textContent, "今日");
});

test("HTML in a Base bucket name stays literal text without adding elements", () => {
  const bucket = "<img src=x onerror=alert(1)>";
  const details = createGoalDetails(document, { ...goal, bucket, visibility: "project" });
  assert.deepEqual(details.children.map((el) => el.tagName), ["div", "div"]);
  const [title, meta] = details.children;
  assert.deepEqual(title.children, []);
  assert.deepEqual(meta.children.map((el) => el.tagName), ["span"]);
  assert.deepEqual(meta.children[0].children, []);
  assert.equal(meta.textContent, `P2 分 44 · ${bucket}`);

  const section = createBucketSection(document, bucket);
  assert.deepEqual(section.children.map((el) => el.tagName), ["h4"]);
  assert.deepEqual(section.children[0].children, []);
  assert.equal(section.children[0].textContent, bucket);
});

test("a bucket named like an inherited property uses its own name", () => {
  const details = createGoalDetails(document, { ...goal, bucket: "constructor" });
  assert.equal(details.children[1].textContent, "P2 分 44 · constructor · 工作台限制展示，源表权限不变");
});
