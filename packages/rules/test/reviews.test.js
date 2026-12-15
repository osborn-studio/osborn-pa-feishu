import { test } from "node:test";
import assert from "node:assert/strict";
import { createMemoryPort } from "../src/memory-port.js";
import { recordReview, reconcile, effectiveNextReview, scoreProject } from "../src/index.js";

const project = { id: "p", title: "试点", ownerId: "a", nextReview: "2026-10-28", reviewCadenceDays: 3 };
const seed = { projects: [project] };
const owner = { userId: "a", role: "member" };
const lead = { userId: "b", role: "project_admin", adminProjectIds: ["p"] };
const now = Date.parse("2026-11-01T06:30:00Z"); // Oct 31 in Los Angeles, just before the clock change
const args = { projectId: "p", operationKey: "new", conclusion: "  继续试点\n下周回访  ", now };

test("a review uses the viewing user, local calendar cadence and a single guarded project update", async () => {
  const tz = "America/Los_Angeles";
  const port = createMemoryPort(seed, { tz });
  const [first, retry] = await Promise.all([recordReview(port, lead, args), recordReview(port, lead, args)]);
  assert.equal(first.status, "committed");
  assert.equal(retry.status, "duplicate");
  assert.deepEqual(retry.review, first.review);
  assert.deepEqual(await port.listReviews(), [{
    id: first.review.id, businessId: "r:new", projectId: "p", reviewerId: "b",
    reviewedAt: now, conclusion: "继续试点\n下周回访", nextReview: "2026-11-03",
  }]);
  const after = await port.getProject("p");
  assert.equal(after.revision, 2);
  assert.equal(after.nextReview, "2026-11-03");
  assert.equal(scoreProject(project, now, tz).staleReviewPressure, 9);
  assert.equal(scoreProject(after, now, tz).staleReviewPressure, 0);
  assert.deepEqual((await reconcile(port, "new")).review, first.review);

  await port.updateProjectIfRevision("later", "p", 2, { nextReview: "2026-12-01" });
  const again = await recordReview(port, lead, { ...args, nextReview: "2026-11-04" });
  assert.deepEqual(again.review, first.review);
  assert.equal((await port.getProject("p")).nextReview, "2026-12-01");
  assert.equal(port.log.length, 3);
});

test("reviews accept 2000 characters and explicit dates, with no invented cadence for unscheduled projects", async () => {
  const port = createMemoryPort({ projects: [{ ...project, reviewCadenceDays: null, nextReview: null }] });
  const r = await recordReview(port, owner, { ...args, conclusion: "好".repeat(2000) });
  assert.equal(r.status, "committed");
  assert.equal(r.review.nextReview, null);
  const custom = await recordReview(port, { userId: "c", role: "admin" }, { ...args, operationKey: "custom", nextReview: "2028-02-29" });
  assert.equal(custom.review.nextReview, "2028-02-29");
  assert.equal((await port.getProject("p")).nextReview, "2028-02-29");
});

test("invalid reviews and viewers without edit access cannot write", async () => {
  const port = createMemoryPort(seed);
  for (const conclusion of [undefined, null, 17, " \t\n ", "字".repeat(2001)]) {
    assert.equal((await recordReview(port, owner, { ...args, conclusion })).reason, "invalid_conclusion");
  }
  for (const actor of [{ ...owner, role: "guest" }, { ...owner, registered: false }, { userId: "b", projectIds: ["p"] }]) {
    assert.equal((await recordReview(port, actor, args)).reason, "forbidden");
  }
  for (const [patch, reason] of [[{ projectId: "missing" }, "project_not_found"], [{ operationKey: "" }, "operation_key_required"],
    [{ now: NaN }, "invalid_time"], [{ nextReview: "2026-02-29" }, "invalid_next_review"]]) {
    assert.equal((await recordReview(port, owner, { ...args, ...patch })).reason, reason);
  }
  assert.deepEqual(port.log, []);
});

test("a conflicting edit keeps the review and the concurrent project change, and removes stale pressure", async () => {
  const port = createMemoryPort(seed);
  const create = port.createReviewOnce;
  port.createReviewOnce = async (...input) => {
    const result = await create(...input);
    await port.updateProjectIfRevision("other", "p", 1, { urgencyManual: 60 });
    return result;
  };
  const r = await recordReview(port, owner, { ...args, nextReview: "2026-11-08" });
  assert.equal(r.status, "committed");
  assert.equal(r.reason, "project_conflict");
  const current = await port.getProject("p");
  assert.equal(current.urgencyManual, 60);
  assert.equal(current.nextReview, project.nextReview);
  assert.deepEqual(await port.listReviews(), [r.review]);
  const nextReview = effectiveNextReview(current, await port.listReviews());
  assert.equal(nextReview, "2026-11-08");
  assert.equal(scoreProject({ ...current, nextReview }, now).staleReviewPressure, 0);
});

test("only the newest review for this project can extend its date", () => {
  const latest = { projectId: "p", reviewedAt: now, nextReview: "2026-11-15" };
  const rows = [latest, { ...latest, reviewedAt: now - 1, nextReview: "2026-11-20" },
    { ...latest, projectId: "other", reviewedAt: now + 1, nextReview: "2026-11-30" }];
  assert.equal(effectiveNextReview(project, rows), latest.nextReview);
  assert.equal(effectiveNextReview({ ...project, nextReview: null }, rows), latest.nextReview);
  assert.equal(effectiveNextReview({ ...project, nextReview: "2026-12-01" }, rows), "2026-12-01");
  assert.equal(effectiveNextReview(project, [...rows, { ...latest, reviewedAt: now + 2, nextReview: null }]), project.nextReview);
  assert.equal(effectiveNextReview(project, []), project.nextReview);
  assert.equal(effectiveNextReview({ id: "missing" }, rows), null);
});

test("an unconfirmed project write does not turn a confirmed review into a rejected save", async () => {
  const port = createMemoryPort(seed);
  port.updateProjectIfRevision = async () => { throw new Error("unavailable"); };
  const result = await recordReview(port, owner, args);
  assert.equal(result.status, "committed");
  assert.equal(result.reason, "project_update_unconfirmed");
  assert.deepEqual(await port.listReviews(), [result.review]);
  assert.equal(effectiveNextReview(await port.getProject("p"), await port.listReviews()), result.review.nextReview);
});
