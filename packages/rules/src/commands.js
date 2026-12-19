// Core write contract shared by every entry point (workbench UI, CLI, future
// Agents). Commands validate input, check policy, then call a storage port.
//
// The port decides HOW uniqueness and revision checks are guaranteed. The
// in-memory port provides them atomically; a Feishu Base port must prove an
// equivalent platform mechanism before it may claim `atomicCreate: true`
// (see docs/plan, section "core write consistency"). Commands never "check
// then write" themselves, because that leaves a race window.
//
// Receipt statuses:
//   committed  the write happened now
//   duplicate  same operationKey already committed; the original result is returned
//   conflict   expectedRevision is stale, or the block no longer matches the
//              `expected` snapshot the caller saw (e.g. edited by hand in the
//              table, which does not bump revision); current state is returned
//   rejected   validation or permission failure; nothing was written
//   unknown    the outcome could not be confirmed (e.g. response lost);
//              callers must reconcile(operationKey) instead of retrying blindly

import { canCreateGoal, canCreateProject, canEditProject, canEditTimeBlock, canScheduleGoal, POLICY_VERSION } from "./policy.js";
import { BUCKETS } from "./period-shift.js";
import { QUADRANTS, TIERS } from "./priority.js";
import { nextReviewFromCadence } from "./project.js";
import { toInstant, toLocalDate } from "./time.js";

export const COMMAND_CONTRACT_VERSION = "commands@1";
export const MAX_BLOCK_MS = 31 * 86_400_000;

export class OutcomeUnknownError extends Error {
  constructor(message = "outcome unknown") { super(message); this.name = "OutcomeUnknownError"; }
}

export function validateTimeRange({ startMs, endMs }) {
  if (!Number.isFinite(startMs) || !Number.isFinite(endMs)) return "invalid_time";
  if (endMs <= startMs) return "end_not_after_start";
  if (endMs - startMs > MAX_BLOCK_MS) return "too_long";
  return null;
}

export function validateTitle(title) {
  const t = String(title ?? "").trim();
  if (!t) return "empty_title";
  if (t.length > 200) return "title_too_long";
  return null;
}

export function receipt(status, extra = {}) {
  return { contract: COMMAND_CONTRACT_VERSION, policy: POLICY_VERSION, status, ...extra };
}

export const reject = (operationKey, reason) => receipt("rejected", { operationKey, reason });
const validScore = (v) => Number.isFinite(v) && v >= 0 && v <= 100;

export async function guard(port, operationKey, fn) {
  try {
    return await fn();
  } catch (err) {
    if (err instanceof OutcomeUnknownError) return receipt("unknown", { operationKey, reason: err.message });
    throw err;
  }
}

export async function schedulableGoal(port, actor, goalId) {
  const goal = await port.getGoal(goalId);
  if (!goal || goal.archived) return { reason: "goal_not_found_or_archived" };
  const project = goal.projectId ? await port.getProject(goal.projectId) : null;
  if (!canScheduleGoal(actor, goal, project)) return { reason: "forbidden" };
  if (goal.status === "done" || goal.done) return { reason: "goal_done" };
  return { goal };
}

/**
 * Drag a goal (or pick one with the keyboard) into a time slot.
 * Creates exactly one time block per operationKey. Never archives, completes,
 * or changes the due date of the goal (see audit finding R-01 for the legacy
 * difference that needs a product decision).
 */
export async function scheduleGoal(port, actor, { goalId, startMs, endMs, operationKey, timezone }, beforeCreate) {
  if (!operationKey) return receipt("rejected", { reason: "operation_key_required" });
  const timeError = validateTimeRange({ startMs, endMs });
  if (timeError) return receipt("rejected", { operationKey, reason: timeError });
  const { goal, reason } = await schedulableGoal(port, actor, goalId);
  if (reason) return reject(operationKey, reason);
  if (beforeCreate) {
    const stopped = await beforeCreate(goal);
    if (stopped) return stopped;
  }
  return guard(port, operationKey, async () => {
    const result = await port.createTimeBlockOnce(operationKey, {
      title: goal.title, goalId: goal.id, projectId: goal.projectId ?? null,
      ownerId: actor.userId, startMs, endMs, allDay: false,
      timezone: timezone || "Asia/Shanghai", state: "planned", source: actor.source || "workbench",
    });
    return receipt(result.created ? "committed" : "duplicate", { operationKey, block: result.block });
  });
}

export async function updateGoalPriority(port, actor, { goalId, importanceManual, urgencyManual, expectedRevision, operationKey }) {
  if (!operationKey) return reject(operationKey, "operation_key_required");
  if (!Number.isInteger(expectedRevision)) return reject(operationKey, "expected_revision_required");
  if (![importanceManual, urgencyManual].every((v) => Number.isInteger(v) && validScore(v))) {
    return reject(operationKey, "invalid_priority");
  }
  const { reason } = await schedulableGoal(port, actor, goalId);
  if (reason) return reject(operationKey, reason);
  return guard(port, operationKey, async () => {
    const result = await port.updateGoalIfRevision(operationKey, goalId, expectedRevision, { importanceManual, urgencyManual });
    if (result.conflict) return receipt("conflict", { operationKey, current: result.goal });
    return receipt(result.duplicate ? "duplicate" : "committed", { operationKey, goal: result.goal });
  });
}

/**
 * Quick-add a goal owned by the actor (workbench "新建目标"). One goal per
 * operationKey. Guests and unregistered viewers cannot create goals.
 */
export async function createGoal(port, actor, { title, bucket = "inbox", visibility = "project", operationKey }) {
  if (!operationKey) return receipt("rejected", { reason: "operation_key_required" });
  if (!canCreateGoal(actor)) return receipt("rejected", { operationKey, reason: "forbidden" });
  const titleError = validateTitle(title);
  if (titleError) return receipt("rejected", { operationKey, reason: titleError });
  if (!BUCKETS.includes(bucket)) return receipt("rejected", { operationKey, reason: "invalid_bucket" });
  if (!["private", "project"].includes(visibility)) return receipt("rejected", { operationKey, reason: "invalid_visibility" });
  return guard(port, operationKey, async () => {
    const result = await port.createGoalOnce(operationKey, {
      title: String(title).trim(), ownerId: actor.userId, owner: actor.account || null,
      bucket, visibility, status: "not_started", archived: false,
    });
    return receipt(result.created ? "committed" : "duplicate", { operationKey, goal: result.goal });
  });
}

/**
 * Self-service join for a Base extension viewer who is not in the members
 * table yet. If the Base has no active admin, the first person to join becomes
 * admin; everyone else joins as member. Deactivated members cannot rejoin.
 */
export async function joinWorkspace(port, viewer) {
  if (!viewer?.userId) return receipt("rejected", { reason: "no_user" });
  if (viewer.registered) return receipt("duplicate", { role: viewer.role });
  if (viewer.canJoin === false) return receipt("rejected", { reason: "member_inactive" });
  const role = (await port.countActiveAdmins()) === 0 ? "admin" : "member";
  return guard(port, `join:${viewer.userId}`, async () => {
    const r = await port.addMemberOnce(viewer.userId, role);
    return receipt(r.created ? "committed" : "duplicate", { role: r.created ? role : undefined });
  });
}

/** Move an existing block (drag inside the calendar, or edit the times). */
// `expected` (optional): { startMs, endMs, state } as the caller last saw the
// block. The port reports a conflict if any given field differs, so an edit
// that did not bump revision is not silently overwritten.
export async function rescheduleBlock(port, actor, { blockId, startMs, endMs, title, expectedRevision, operationKey, expected }) {
  const timeError = validateTimeRange({ startMs, endMs });
  if (timeError) return receipt("rejected", { operationKey, reason: timeError });
  const patch = { startMs, endMs };
  if (title !== undefined) {
    const error = validateTitle(title);
    if (error) return reject(operationKey, error);
    patch.title = String(title).trim();
  }
  return updateBlock(port, actor, { blockId, expectedRevision, operationKey, expected, patch });
}

export async function cancelBlock(port, actor, { blockId, expectedRevision, operationKey, expected }) {
  return updateBlock(port, actor, { blockId, expectedRevision, operationKey, expected, patch: { state: "cancelled" } });
}

/** Goal completion requires separate confirmation, even for the last block. */
export async function completeBlock(port, actor, { blockId, expectedRevision, operationKey, expected }) {
  return updateBlock(port, actor, { blockId, expectedRevision, operationKey, expected, patch: { state: "done" } });
}

/** Fields of `expected` that differ from `block` (empty when it still matches). */
export function snapshotMismatch(block, expected) {
  if (!expected || !block) return [];
  return ["startMs", "endMs", "state", "title", "ownerId", "seriesId", "occurrenceKey", "recurrenceException",
    "allDay", "allDayStart", "allDayEnd", "timezone", "goalId", "lastOperationKey"]
    .filter((k) => k in expected && expected[k] !== block[k]);
}

// A direct table edit can leave revision unchanged. Check the goal fields
// used for the shift and its write permission against the original goal.
export function goalSnapshotChanged(goal, expected) {
  if (!expected) return false;
  const fields = ["bucket", "lastShiftDate", "status", "archived", "ownerId", "projectId", "visibility",
    "firstCompletedAt", "completedAt", "title"];
  if (fields.some((key) => goal[key] !== expected[key])) return true;
  const before = expected.assigneeIds || [];
  const after = goal.assigneeIds || [];
  return before.length !== after.length || before.some((id, i) => id !== after[i]);
}

async function updateBlock(port, actor, { blockId, expectedRevision, operationKey, expected, patch }) {
  if (!operationKey) return receipt("rejected", { reason: "operation_key_required" });
  if (!Number.isInteger(expectedRevision)) return receipt("rejected", { operationKey, reason: "expected_revision_required" });
  const block = await port.getTimeBlock(blockId);
  if (!block) return receipt("rejected", { operationKey, reason: "block_not_found" });
  if (!canEditTimeBlock(actor, block)) return receipt("rejected", { operationKey, reason: "forbidden" });
  if (block.state === "cancelled" && patch.state !== "cancelled") {
    return receipt("rejected", { operationKey, reason: "block_cancelled" });
  }
  if (block.occurrenceKey) {
    if (block.state === "done" && patch.state !== "done") return reject(operationKey, "block_done");
    if (patch.state === "cancelled") patch.recurrenceException = "cancelled";
    if ("startMs" in patch && (patch.startMs !== block.startMs || patch.endMs !== block.endMs)) {
      patch.recurrenceException = "moved";
    }
  }
  const outcome = await guard(port, operationKey, async () => {
    const result = await port.updateTimeBlockIfRevision(operationKey, blockId, expectedRevision, patch, { ...block, ...expected });
    if (result.conflict) return receipt("conflict", { operationKey, current: result.block, reason: result.reason });
    return receipt(result.duplicate ? "duplicate" : "committed", { operationKey, block: result.block });
  });
  if (outcome.status === "unknown" && port.capabilities?.conditionalUpdate === false) {
    outcome.blockCheck = { blockId, revision: expectedRevision + 1, patch };
  }
  return outcome;
}

const validDate = (v) => v === null || (typeof v === "string" && toLocalDate(v) === v);

export async function createProject(port, actor, { operationKey, title, dueDate = null }) {
  if (!operationKey) return reject(operationKey, "operation_key_required");
  if (!canCreateProject(actor)) return reject(operationKey, "forbidden");
  const error = validateTitle(title);
  if (error) return reject(operationKey, error);
  if (!validDate(dueDate)) return reject(operationKey, "invalid_due_date");
  return guard(port, operationKey, async () => {
    const { created, project } = await port.createProjectOnce(operationKey, {
      title: String(title).trim(), dueDate, ownerId: actor.userId,
    });
    return receipt(created ? "committed" : "duplicate", { operationKey, project });
  });
}

// Project edits share one permission and revision gate. The form supplies
// the revision it displayed, never one taken from a fresh permission read.
async function updateProject(port, actor, { projectId, expectedRevision, operationKey }, patch) {
  if (!operationKey) return reject(operationKey, "operation_key_required");
  if (!Number.isInteger(expectedRevision)) return reject(operationKey, "expected_revision_required");
  const project = await port.getProject(projectId);
  if (!project) return reject(operationKey, "project_not_found");
  if (!canEditProject(actor, project)) return reject(operationKey, "forbidden");
  return guard(port, operationKey, async () => {
    const result = await port.updateProjectIfRevision(operationKey, projectId, expectedRevision, patch);
    if (result.conflict) return receipt("conflict", { operationKey, current: result.project });
    return receipt(result.duplicate ? "duplicate" : "committed", { operationKey, project: result.project });
  });
}

export async function updateProjectInputs(port, actor, input) {
  const { operationKey, attentionState } = input;
  const patch = {};
  for (const key of ["importanceManual", "urgencyManual"]) {
    if (!(key in input)) continue;
    if (!validScore(input[key])) return reject(operationKey, "invalid_score");
    patch[key] = input[key];
  }
  for (const key of ["importanceReason", "urgencyReason"]) {
    if (key in input) patch[key] = String(input[key] ?? "").trim();
  }
  for (const key of ["dueDate", "nextReview"]) {
    if (!(key in input)) continue;
    if (!validDate(input[key])) return reject(operationKey, key === "dueDate" ? "invalid_due_date" : "invalid_next_review");
    patch[key] = input[key];
  }
  if (attentionState !== undefined) {
    if (!["active", "watch", "parked", "archived"].includes(attentionState)) return reject(operationKey, "invalid_attention_state");
    patch.attentionState = attentionState;
  }
  if (!Object.keys(patch).length) return reject(operationKey, "no_changes");
  return updateProject(port, actor, input, patch);
}

export async function pinProject(port, actor, input) {
  const { operationKey, quadrant = null, tier = null, reason } = input;
  if (typeof reason !== "string" || !reason.trim()) return reject(operationKey, "pin_reason_required");
  if (quadrant === null && tier === null) return reject(operationKey, "pin_target_required");
  if (quadrant !== null && !QUADRANTS.includes(quadrant)) return reject(operationKey, "invalid_quadrant");
  if (tier !== null && !TIERS.includes(tier)) return reject(operationKey, "invalid_tier");
  return updateProject(port, actor, input, { pinnedQuadrant: quadrant, pinnedTier: tier, pinReason: reason.trim() });
}

export async function unpinProject(port, actor, input) {
  return updateProject(port, actor, input, { pinnedQuadrant: null, pinnedTier: null, pinReason: "" });
}

export async function addStakeholder(port, actor, { operationKey, projectId, label, influence = 40, sentiment = "neutral", nextTouchpoint = null }) {
  if (!operationKey) return reject(operationKey, "operation_key_required");
  const project = await port.getProject(projectId);
  if (!project) return reject(operationKey, "project_not_found");
  if (!canEditProject(actor, project)) return reject(operationKey, "forbidden");
  if (validateTitle(label)) return reject(operationKey, "invalid_label");
  if (!validScore(influence)) return reject(operationKey, "invalid_influence");
  if (!["supportive", "neutral", "blocked"].includes(sentiment)) return reject(operationKey, "invalid_sentiment");
  if (!validDate(nextTouchpoint)) return reject(operationKey, "invalid_next_touchpoint");
  return guard(port, operationKey, async () => {
    const { created, stakeholder } = await port.createStakeholderOnce(operationKey, {
      projectId, label: String(label).trim(), influence, sentiment, nextTouchpoint,
    });
    return receipt(created ? "committed" : "duplicate", { operationKey, stakeholder });
  });
}

export async function recordReview(port, actor, { projectId, conclusion, nextReview, operationKey, now, expectedRevision }) {
  if (!operationKey) return reject(operationKey, "operation_key_required");
  const project = await port.getProject(projectId);
  if (!project) return reject(operationKey, "project_not_found");
  if (!actor?.userId || !canEditProject(actor, project)) return reject(operationKey, "forbidden");
  const text = typeof conclusion === "string" ? conclusion.trim() : "";
  if (!text || text.length > 2000) return reject(operationKey, "invalid_conclusion");
  const reviewedAt = toInstant(now);
  if (!Number.isFinite(reviewedAt)) return reject(operationKey, "invalid_time");
  const date = nextReview ?? nextReviewFromCadence(project, toLocalDate(reviewedAt, port.timezone));
  if (!validDate(date)) return reject(operationKey, "invalid_next_review");
  return guard(port, operationKey, async () => {
    const { created, review } = await port.createReviewOnce(operationKey, {
      projectId, conclusion: text, reviewedAt, reviewerId: actor.userId, nextReview: date,
    });
    if (review.projectId !== projectId) return reject(operationKey, "forbidden");
    // A retry must never replay an old schedule over a more recent edit.
    if (!created) return receipt("duplicate", { operationKey, review });
    const result = { operationKey, review };
    if (review.nextReview) {
      try {
        const update = await port.updateProjectIfRevision(operationKey, projectId, expectedRevision ?? project.revision, { nextReview: review.nextReview });
        if (update.conflict) result.reason = "project_conflict";
      } catch {
        // The review is already confirmed, even if the project write isn't.
        result.reason = "project_update_unconfirmed";
      }
    }
    return receipt("committed", result);
  });
}

/** After an `unknown` receipt: ask storage what actually happened. */
export async function reconcile(port, operationKey, blockCheck) {
  if (blockCheck) {
    const block = await port.getTimeBlock(blockCheck.blockId);
    // A later update replaces the only receipt on the row. Its absence
    // cannot prove that the earlier request failed.
    if (block?.lastOperationKey !== operationKey || block.revision !== blockCheck.revision ||
        snapshotMismatch(block, blockCheck.patch).length) {
      return receipt("unknown", { operationKey, reason: "block_unconfirmed", blockCheck });
    }
    return receipt("duplicate", { operationKey, block });
  }
  const found = await port.findOperation(operationKey);
  if (!found) return receipt("not_committed", { operationKey });
  return receipt("duplicate", { operationKey, ...found });
}
