import { test } from "node:test";
import assert from "node:assert/strict";
import { accessHint, uiCapabilities, visibleGoals } from "../src/capabilities.js";

const project = { id: "p", ownerId: "other", guestReadable: true };
const goal = { id: "g", ownerId: "other", projectId: "p", visibility: "project", guestShared: true };
const block = { id: "b", ownerId: "other", state: "planned" };
const other = { goal, block, project };
const own = { goal: { ...goal, ownerId: "me" }, block: { ...block, ownerId: "me" }, project: { ...project, ownerId: "me" } };
const member = { userId: "me", role: "member", projectIds: ["p", "another"] };
const lead = { ...member, role: "project_admin", adminProjectIds: ["p"] };
const guest = { userId: "me", role: "guest" };

for (const [name, actor, create, ownWrites, sharedGoal, otherBlock] of [
  ["guest", guest, false, false, false, false],
  ["unregistered viewer", { ...guest, registered: false, canJoin: true }, false, false, false, false],
  ["deactivated member", { ...guest, registered: false, canJoin: false }, false, false, false, false],
  ["stale membership", { ...member, registered: false }, false, false, false, false],
  ["member", member, true, true, false, false],
  ["project admin", lead, true, true, true, false],
  ["admin", { userId: "me", role: "admin" }, true, true, true, true],
]) {
  test(name + " sees only the actions allowed for their own and other people's records", () => {
    const mine = uiCapabilities(actor, own);
    const theirs = uiCapabilities(actor, other);
    assert.equal(mine.canCreateGoal, create);
    assert.equal(mine.canCreateProject, create);
    assert.equal(mine.canEditProject, ownWrites);
    assert.equal(mine.canScheduleGoal, ownWrites);
    assert.equal(mine.canEditTimeBlock, ownWrites);
    assert.equal(mine.canMoveBlock, ownWrites);
    assert.equal(theirs.canScheduleGoal, sharedGoal);
    assert.equal(theirs.canEditProject, sharedGoal);
    assert.equal(theirs.canEditTimeBlock, otherBlock);
    assert.equal(theirs.canMoveBlock, otherBlock);
  });
}

test("goal visibility needs the shared project, and only permitted actions survive project and private boundaries", () => {
  assert.equal(uiCapabilities(guest, other).canReadGoal, true);
  assert.equal(uiCapabilities(guest, { goal }).canReadGoal, false);
  assert.equal(uiCapabilities(member, other).canReadGoal, true);
  const privateGoal = { ...goal, visibility: "private", title: "隐藏内容" };
  assert.equal(uiCapabilities(lead, { goal: privateGoal, project }).canScheduleGoal, false);
  assert.equal(uiCapabilities(lead, { goal: { ...goal, projectId: "another" }, project: { id: "another" } }).canScheduleGoal, false);
  assert.equal(uiCapabilities(member, { goal: { ...privateGoal, assigneeIds: ["me"] } }).canScheduleGoal, true);
  assert.equal(uiCapabilities(member, { goal: { ...own.goal, projectId: null } }).canScheduleGoal, true);
  assert.equal(uiCapabilities(member, { goal: { ...own.goal, archived: true } }).canScheduleGoal, false);
  const result = visibleGoals(guest, [goal, privateGoal, { ...privateGoal, archived: true }], [project]);
  assert.equal(result.hiddenCount, 1);
  assert.deepEqual(result.visible, [{ ...goal, schedulable: false }]);
  assert.doesNotMatch(JSON.stringify(result), /隐藏内容/);
});

test("pending, busy, cancelled and locked occurrences cannot open the block menu", () => {
  const occurrence = { ...own.block, occurrenceKey: "s#g1@2026-12-15", seriesId: "s" };
  assert.equal(uiCapabilities(member, { block: occurrence }).canEditSeries, true);
  assert.equal(uiCapabilities(member, { block: occurrence, seriesAvailable: false }).canEditTimeBlock, false);
  for (const patch of [{ pending: true }, { busy: true }, { state: "cancelled" }, { state: "done" }]) {
    const access = uiCapabilities(member, { block: { ...occurrence, ...patch } });
    assert.equal(access.canMoveBlock, false);
    assert.equal(access.canEditSeries, false);
  }
  assert.equal(uiCapabilities(member, { block: { ...own.block, allDay: true } }).canMoveBlock, false);
  assert.equal(uiCapabilities(null).canScheduleGoal, false);
  assert.equal(uiCapabilities(member).canEditTimeBlock, false);
});

test("access notices distinguish joinable viewers, disabled accounts and guests in every view", () => {
  for (const view of ["today", "calendar", "board", "priority", "projects", "reviews"]) {
    assert.match(accessHint({ ...guest, registered: false }, view), /^加入工作台后可以\p{Script=Han}/u);
    assert.match(accessHint({ ...guest, registered: false, canJoin: false }, view), /停用.*管理员/);
    assert.equal(accessHint(guest, view), "工作台只向访客展示已共享的内容");
    assert.equal(accessHint(member, view), "");
  }
});
