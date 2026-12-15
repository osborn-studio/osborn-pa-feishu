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
const sidebar = rules.filter(({ media }) => /^@media\s*\(max-width:\s*860px\)$/.test(media));

function stylesFor(rules, selector) {
  return Object.fromEntries(rules.filter((rule) => rule.selector === selector).flatMap((rule) => rule.declarations));
}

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
  const base = rules.filter(({ media }) => !media);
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
