import { test } from "node:test";
import assert from "node:assert/strict";
import { createMemoryPort } from "../src/memory-port.js";
import { canCreateProject, canEditProject, canReadProject } from "../src/policy.js";
import { createProject, updateProjectInputs, pinProject, unpinProject, addStakeholder, reconcile } from "../src/commands.js";

const owner = { userId: "a", role: "member", registered: true };
const member = { userId: "b", role: "member", projectIds: ["p1"] };
const guest = { ...owner, role: "guest" };
const lead = { userId: "c", role: "project_admin", adminProjectIds: ["p1"] };
const admin = { userId: "d", role: "admin" };
const project = { id: "p1", title: "试点", ownerId: owner.userId };
const seed = { projects: [project] };
const edit = { projectId: "p1", operationKey: "edit", expectedRevision: 1 };

test("project policy distinguishes visibility, ownership, managed projects and guest access", () => {
  assert.ok(canCreateProject(member));
  assert.ok(canEditProject(admin, project));
  assert.ok(canEditProject(owner, project));
  assert.ok(canEditProject(lead, project));
  assert.ok(canReadProject(lead, project));
  assert.ok(canReadProject(member, project));
  assert.ok(!canEditProject(member, project));
  assert.ok(!canEditProject(lead, { ...project, id: "other" }));
  assert.ok(!canReadProject(member, { ...project, id: "other" }));
  assert.ok(!canEditProject({ ...member, adminProjectIds: ["p1"] }, project));
  assert.ok(!canEditProject(guest, project), "guest even when owner");
  assert.ok(!canReadProject(guest, project));
  assert.ok(!canEditProject(null, project));
  assert.ok(!canEditProject(member, null));
});

test("createProject uses viewer ownership, defaults, validated dates and one business id per key", async () => {
  const port = createMemoryPort();
  const args = { title: "  项目甲 ", dueDate: "2028-02-29", operationKey: "new", ownerId: "other" };
  const [a, b] = await Promise.all([createProject(port, owner, args), createProject(port, owner, args)]);
  assert.equal(a.status, "committed");
  assert.equal(b.status, "duplicate");
  assert.deepEqual(a.project, b.project);
  assert.deepEqual(await port.listProjects(), [{
    id: a.project.id, title: "项目甲", ownerId: "a", businessId: "p:new", lifecycle: "not_started",
    attentionState: "active", outcomeText: "", dueDate: "2028-02-29", importanceManual: 50, urgencyManual: 35,
    importanceReason: "", urgencyReason: "", nextReview: null, reviewCadenceDays: null,
    pinnedTier: null, pinnedQuadrant: null, pinReason: "", revision: 1,
  }]);
  for (const actor of [guest, { ...owner, registered: false }, {}]) {
    assert.equal((await createProject(port, actor, args)).reason, "forbidden");
  }
  for (const bad of [{ title: " " }, { title: "x".repeat(201) }, { dueDate: "2026-02-29" }, { operationKey: "" }]) {
    assert.equal((await createProject(port, owner, { ...args, ...bad })).status, "rejected");
  }
  assert.equal(port.log.length, 1);
});

test("project input edits are partial, bounded, revision checked, retryable and cannot set pins or ownership", async () => {
  const port = createMemoryPort(seed);
  const input = { ...edit, importanceManual: 100, urgencyManual: 0, importanceReason: " 主线 ", urgencyReason: "可等",
    nextReview: "2026-11-01", dueDate: "2026-12-01", attentionState: "parked", pinnedTier: "P0", ownerId: "b" };
  assert.equal((await updateProjectInputs(port, member, input)).reason, "forbidden");
  const r = await updateProjectInputs(port, lead, input);
  assert.equal(r.status, "committed");
  assert.equal(r.project.revision, 2);
  assert.equal(r.project.ownerId, "a");
  assert.equal(r.project.pinnedTier, null);
  assert.equal(r.project.importanceReason, "主线");
  assert.equal(r.project.urgencyManual, 0);
  assert.equal((await updateProjectInputs(port, lead, input)).status, "duplicate");
  const other = { ...edit, operationKey: "change", nextReview: null };
  const stale = await updateProjectInputs(port, owner, other);
  assert.equal(stale.status, "conflict");
  assert.deepEqual(stale.current, r.project);
  const cleared = await updateProjectInputs(port, owner, { ...other, expectedRevision: 2 });
  assert.deepEqual(cleared.project, { ...r.project, revision: 3, nextReview: null });
});

test("invalid adjustments reject without writes", async () => {
  const port = createMemoryPort(seed);
  for (const bad of [{ importanceManual: -1 }, { urgencyManual: 101 }, { urgencyManual: NaN }, { importanceManual: "50" },
    { dueDate: "2026-11-31" }, { nextReview: "tomorrow" }, { attentionState: "unknown" }, { pinnedTier: "P0" },
    { urgencyManual: 20, projectId: "missing" }, { dueDate: null, expectedRevision: undefined }, { nextReview: null, operationKey: "" }]) {
    const r = await updateProjectInputs(port, owner, { ...edit, ...bad });
    assert.equal(r.status, "rejected");
    assert.ok(r.reason);
  }
  assert.equal(port.log.length, 0);
});

test("pin requires valid targets and a nonblank reason, unpin clears all three fields", async () => {
  const port = createMemoryPort(seed);
  const input = { ...edit, quadrant: "important_urgent", tier: "P2", reason: " 重点跟进 " };
  assert.equal((await pinProject(port, owner, { ...input, reason: "  " })).reason, "pin_reason_required");
  for (const bad of [{ tier: "P4" }, { quadrant: "q1" }, { tier: null, quadrant: null }]) {
    assert.equal((await pinProject(port, owner, { ...input, ...bad })).status, "rejected");
  }
  assert.equal((await pinProject(port, guest, input)).reason, "forbidden");
  const pinned = await pinProject(port, owner, input);
  assert.equal(pinned.project.pinReason, "重点跟进");
  assert.equal(pinned.project.pinnedTier, "P2");
  assert.equal(pinned.project.pinnedQuadrant, input.quadrant);
  const unpin = { ...edit, operationKey: "clear", expectedRevision: 2 };
  assert.equal((await unpinProject(port, member, unpin)).reason, "forbidden");
  assert.equal((await unpinProject(port, owner, { ...unpin, expectedRevision: 1 })).status, "conflict");
  const r = await unpinProject(port, admin, unpin);
  assert.deepEqual(r.project, { ...pinned.project, pinnedQuadrant: null, pinnedTier: null, pinReason: "", revision: 3 });
  assert.equal((await unpinProject(port, admin, unpin)).status, "duplicate");
  for (const target of [{ quadrant: "important_not_urgent" }, { tier: "P1" }]) {
    assert.equal((await pinProject(createMemoryPort(seed), owner, { ...edit, ...target, reason: "测试" })).status, "committed");
  }
});

test("stakeholders require edit permission and a valid project, label, influence, sentiment and date", async () => {
  const port = createMemoryPort(seed);
  const args = { projectId: "p1", operationKey: "add", label: " 业务代表 ", influence: 0, sentiment: "blocked", nextTouchpoint: "2027-01-01" };
  for (const bad of [{ projectId: "none" }, { operationKey: "" }, { label: " " }, { influence: 101 }, { influence: -1 },
    { sentiment: "other" }, { nextTouchpoint: "2026-02-30" }]) {
    assert.equal((await addStakeholder(port, owner, { ...args, ...bad })).status, "rejected");
  }
  assert.equal((await addStakeholder(port, member, args)).reason, "forbidden");
  const r = await addStakeholder(port, lead, args);
  assert.equal(r.status, "committed");
  assert.equal((await addStakeholder(port, owner, args)).status, "duplicate");
  assert.deepEqual(await port.listStakeholders(), [{
    id: r.stakeholder.id, businessId: "s:add", label: "业务代表", projectId: "p1", influence: 0, sentiment: "blocked", nextTouchpoint: "2027-01-01",
  }]);
  assert.equal(port.log.length, 1);
});

test("lost project and stakeholder responses reconcile after reload, stale tabs cannot overwrite", async () => {
  let saved;
  const store = { load: () => saved, save: (s) => { saved = s; } };
  const port = createMemoryPort(seed, { store });
  const tab = createMemoryPort({}, { store });
  for (const [command, args, key] of [
    [createProject, { operationKey: "new", title: "项目" }, "project"],
    [pinProject, { ...edit, tier: "P1", reason: "重要" }, "project"],
    [addStakeholder, { projectId: "p1", operationKey: "add", label: "代表" }, "stakeholder"],
  ]) {
    port.faults.loseNextResponse = true;
    assert.equal((await command(port, owner, args)).status, "unknown");
    const rec = await reconcile(tab, args.operationKey);
    assert.equal(rec.status, "duplicate");
    const retry = await command(tab, owner, args);
    assert.equal(retry.status, "duplicate");
    assert.deepEqual(rec[key], retry[key]);
  }
  assert.equal((await tab.updateProjectIfRevision("other", "p1", 1, { dueDate: null })).conflict, true);
  assert.equal((await tab.listProjects()).length, 2);
  assert.equal((await tab.listStakeholders()).length, 1);
  port.faults.failNextBeforeCommit = true;
  assert.equal((await createProject(port, owner, { title: "测试", operationKey: "fail" })).status, "unknown");
  assert.equal((await reconcile(tab, "fail")).status, "not_committed");
});
