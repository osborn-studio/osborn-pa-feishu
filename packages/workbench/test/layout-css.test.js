import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";

const css = readFileSync(new URL("../src/workbench.css", import.meta.url), "utf8");

// Keep each declaration, including overrides in later media queries.
function parseRules(source) {
  const rules = [];
  const blocks = [];
  for (const [, text, brace] of source.replace(/\/\*[\s\S]*?\*\//g, "").matchAll(/([^{}]*)([{}])/g)) {
    if (brace === "{") {
      blocks.push(text.trim());
      continue;
    }
    const selectors = blocks.pop();
    if (selectors.startsWith("@")) continue;
    const declarations = [...text.matchAll(/([\w-]+)\s*:\s*([^;]+)/g)]
      .map(([, name, value]) => [name, value.trim().replace(/\s+/g, " ")]);
    for (const selector of selectors.split(",")) {
      rules.push({ media: blocks.at(-1), selector: selector.trim(), declarations });
    }
  }
  return rules;
}

const rules = parseRules(css);
const base = rules.filter(({ media }) => !media);
const sidebar = rules.filter(({ media }) => /^@media\s*\(max-width:\s*860px\)$/.test(media));

function stylesFor(rules, selector) {
  return Object.fromEntries(rules.filter((rule) => rule.selector === selector).flatMap((rule) => rule.declarations));
}

test("row and panel actions keep their labels on one line without shrinking", () => {
  for (const container of [
    ".todayView", ".reviewQueue", ".projectCard", ".quadrantCell", ".goal",
    ".notice", ".popover", ".views", ".tabs", ".faults",
  ]) {
    const selector = `${container} button`;
    const button = stylesFor(base, selector);
    assert.equal(button["flex-shrink"], "0", selector);
    assert.equal(button["white-space"], "nowrap", selector);
  }
  // The open diagnostics panel uses block buttons, so flex-shrink alone has no effect.
  assert.equal(stylesFor(base, ".faults button")["min-width"], "max-content");
});

test("no button override squeezes row actions, including in phone media queries", () => {
  for (const { media, selector, declarations } of rules) {
    const target = selector.split(/[\s>+~]+/).at(-1);
    if (!/^(?:button\b|\.recordReview\b|#(?:otherTab|reload|reset|selftest)\b)/.test(target)) continue;
    for (const [name, value] of declarations) {
      const message = `${media || "base"} ${selector} { ${name}: ${value} }`;
      if (name === "width" || name === "max-width") assert.match(value, /^(?:100%|auto|none|max-content|fit-content)$/, message);
      if (name === "white-space") assert.equal(value, "nowrap", message);
      if (name === "flex-shrink") assert.equal(value, "0", message);
      // A shorthand like flex: 1 also resets flex-shrink to 1.
      if (name === "flex") assert.ok(value === "none" || value.split(" ")[1] === "0", message);
    }
  }
});

test("action rows wrap when needed and their text can shrink and break anywhere", () => {
  for (const [row, child] of [
    [".reviewQueue li", "div"], [".projectReview", "span:first-child"], [".goal", "div"],
    [".todayFocus li", "div"], [".todaySchedule li", "div"],
  ]) {
    assert.equal(stylesFor(base, row)["flex-wrap"], "wrap", row);
    const text = stylesFor(base, `${row} > ${child}`);
    assert.equal(text.flex, "1 1 auto", row);
    assert.equal(text["min-width"], "0", row);
    assert.equal(text["overflow-wrap"], "anywhere", row);
  }
});

test("notices keep their full content height in base styles and every media query", () => {
  for (const { media, selector, declarations } of rules) {
    // Ignore notices referenced as ancestors or inside a parent's :has(...).
    const target = selector.replace(/:has\(.*\)/g, "").split(/[\s>+~]+/).at(-1);
    if (!/(?:\.notice|#setup|#upgrade|#join|#storageHint)(?![\w-])/.test(target)) continue;
    for (const [name, value] of declarations) {
      const message = `${media || "base"} ${selector} { ${name}: ${value} }`;
      assert.ok(name !== "height" && name !== "max-height", message);
      if (/^overflow(?:-[xy])?$/.test(name)) assert.doesNotMatch(value, /\b(hidden|auto|scroll|clip)\b/, message);
      if (name === "flex-shrink") assert.equal(value, "0", message);
      if (name === "flex") assert.ok(value === "0 0 auto" || value === "none", message);
    }
  }
});

test("sidebar notices do not shrink and their details and progress can wrap", () => {
  const notice = stylesFor(sidebar, ".notice");
  assert.ok(notice.flex === "0 0 auto" || notice["flex-shrink"] === "0");
  assert.equal(stylesFor(base, ".notice")["overflow-wrap"], "anywhere");
});

test("the sidebar page can scroll if notices alone exceed the viewport", () => {
  const page = stylesFor(sidebar, "body:has(> .notice:not([hidden]))");
  assert.equal(page["overflow-y"], "auto");
});

test("all sidebar views can shrink and scroll below the notices", () => {
  // Workbench uses .layout. Today, projects and reviews share .projectCenter.
  for (const selector of [".layout", ".projectCenter"]) {
    const view = stylesFor(sidebar, selector);
    assert.equal(view["min-height"], "0", selector);
    assert.equal(view.flex, "1 1 auto", selector);
    assert.equal(view.overflow, "auto", selector);
  }
});
