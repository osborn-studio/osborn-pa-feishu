import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync, readdirSync } from "node:fs";
import { REASON_MESSAGES, reasonMessage, receiptReason } from "../src/reasons.js";

test("every literal reason in commands, validators and run modules has an explicit Chinese message", () => {
  const src = new URL("../../rules/src/", import.meta.url);
  const reasons = new Set();
  const modules = readdirSync(src).filter((name) =>
    name.endsWith("-run.js") || ["commands.js", "recurrence.js", "period-shift.js"].includes(name));
  for (const name of modules) {
    const text = readFileSync(new URL(name, src), "utf8");
    // Object literals, reason assignments after a partial write, and validator returns.
    for (const [, code] of text.matchAll(/(?:\breason\s*[:=]\s*|\breturn\s+)["']([^"']+)["']/g)) reasons.add(code);
    // reject(key, "code"), including both branches of the date validator.
    for (const [, args] of text.matchAll(/\breject\([^,]+,\s*([^)]+)\)/g)) {
      for (const [, code] of args.matchAll(/["']([a-z_]+)["']/g)) reasons.add(code);
    }
  }
  for (const code of ["forbidden", "project_conflict", "end_not_after_start", "invalid_next_review", "invalid_scope"]) {
    assert.ok(reasons.has(code), "scanner missed " + code);
  }
  for (const code of reasons) {
    assert.ok(Object.hasOwn(REASON_MESSAGES, code), "missing message for " + code);
    assert.match(reasonMessage(code), /\p{Script=Han}/u);
  }
});

test("receipts map conflicts without a reason and never echo arbitrary SDK text", () => {
  for (const [reason, expected] of [
    ["forbidden", "没有权限"], ["pin_reason_required", "置顶需要填写原因"],
    ["goal_not_found", "目标已不存在"], ["invalid_time", "输入不合法"], ["invalid_future", "输入不合法"],
    ["conflict", "别人刚改过，已刷新，请重试"], ["revision_conflict", "别人刚改过，已刷新，请重试"],
  ]) assert.equal(receiptReason({ status: "rejected", reason }), expected);
  assert.equal(receiptReason({ status: "conflict" }), "别人刚改过，已刷新，请重试");
  assert.equal(receiptReason({ status: "unknown", reason: "raw sdk failure" }), "请先对账");
  assert.equal(receiptReason({ status: "committed" }), "");
  for (const reason of ["constructor", "raw sdk failure", "<img>", undefined]) {
    assert.equal(receiptReason({ status: "rejected", reason }), "请检查输入后重试");
  }
});
