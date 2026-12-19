import { completeBlock, goalSnapshotChanged, receipt, reject, snapshotMismatch } from "./commands.js";
import { canEditTimeBlock, canScheduleGoal } from "./policy.js";
import { toLocalDate } from "./time.js";

async function writableGoal(port, actor, id) {
  if (actor?.readOnly || !id) return null;
  const goal = await port.getGoal(id);
  if (!goal || goal.archived) return null;
  const project = goal.projectId ? await port.getProject(goal.projectId) : null;
  return canScheduleGoal(actor, goal, project) ? goal : null;
}

async function linkedBlocks(port, goalId) {
  const rows = await port.listTimeBlocks({ allStored: true });
  return rows.filter((b) => b.goalId === goalId && b.state !== "cancelled");
}

// The user confirms the exact planned rows. A new or edited row while the
// dialog is open must not silently join a previously confirmed completion.
export async function completionPreview(port, actor, goalId) {
  const goal = await writableGoal(port, actor, goalId);
  if (!goal || goal.status === "done") return null;
  const planned = (await linkedBlocks(port, goalId)).filter((b) => b.state === "planned");
  if (planned.some((b) => !canEditTimeBlock(actor, b))) return null;
  return planned;
}

async function record(port, outcome, row, entity, action, operationKey, at) {
  // Base also keeps cell history. A second write can fail independently,
  // e.g. if the audit table is full. Never replay the business write for it.
  try {
    await port.appendAudit({ operationKey, entity, businessId: row.businessId || row.id, action, at });
  } catch {
    outcome.auditMissing = true;
  }
}

// A missing response is not a failed write. Recover only from the same
// operation and the exact post-write snapshot, without repeating the write.
async function finishBlock(port, actor, input) {
  const result = await completeBlock(port, actor, input);
  if (result.status !== "unknown") return result;
  const { operationKey, expected, expectedRevision, blockId } = input;
  const block = await port.getTimeBlock(blockId).catch(() => null);
  if (block?.revision !== expectedRevision + 1 ||
      snapshotMismatch(block, { ...expected, state: "done", lastOperationKey: operationKey }).length) return result;
  return receipt("committed", { operationKey, block });
}

// Manual completion never changes the goal. Only a newly confirmed transition
// can offer a follow-up, and only to someone allowed to act on that goal.
export async function completeBlockAndCheckGoal(port, actor, input) {
  if (actor?.readOnly) return reject(input.operationKey, "forbidden");
  const result = await finishBlock(port, actor, input);
  if (result.status !== "committed") return result;
  const { block } = result;
  await record(port, result, block, "time_blocks", "complete", input.operationKey, input.now);
  if (!block.goalId) return result;
  try {
    const goal = await writableGoal(port, actor, block.goalId);
    if (!goal || goal.status === "done") return result;
    const rows = await linkedBlocks(port, goal.id);
    if (rows.some((b) => b.id === block.id) && rows.every((b) => b.state === "done")) {
      result.offerGoal = goal;
    }
  } catch {
    result.reason = "goal_check_failed";
  }
  return result;
}

function samePlan(rows, expected) {
  if (!Array.isArray(expected) || expected.length !== rows.length) return false;
  const byId = new Map(expected.map((b) => [b.id, b]));
  return rows.every((b) => {
    const before = byId.get(b.id);
    return before && b.revision === before.revision && !snapshotMismatch(b, before).length;
  });
}

export async function changeGoal(port, actor, { action, expected, planned, operationKey, now }) {
  if (!operationKey) return reject(operationKey, "operation_key_required");
  if (!Number.isInteger(expected?.revision)) return reject(operationKey, "expected_revision_required");
  if (!Number.isFinite(now)) return reject(operationKey, "invalid_time");
  const day = toLocalDate(now, port.timezone);
  const goal = await writableGoal(port, actor, expected.id);
  if (!goal) return reject(operationKey, "forbidden");
  const progress = { operationKey, linked: 0 };
  const conflict = () => receipt("conflict", { ...progress, reason: "goal_changed" });
  if (goal.revision !== expected.revision || goalSnapshotChanged(goal, expected)) {
    if (goal.revision === expected.revision + 1 && (await port.findOperation(operationKey))?.goal?.id === goal.id) {
      return receipt("duplicate", { operationKey, goal });
    }
    return conflict();
  }

  let patch;
  if (action === "reopen" && goal.status === "done") {
    patch = { status: "in_progress", completedAt: null, lastShiftDate: day };
    // Imported rows may have the latest completion but no first timestamp.
    if (goal.firstCompletedAt == null && goal.completedAt != null) patch.firstCompletedAt = goal.completedAt;
  } else if (action === "today" && goal.status !== "done" && goal.bucket !== "today") {
    patch = { bucket: "today", lastShiftDate: day };
  } else if (action === "complete" && goal.status !== "done") {
    patch = { status: "done", completedAt: now };
    if (goal.firstCompletedAt == null) patch.firstCompletedAt = goal.completedAt ?? now;
  } else return reject(operationKey, "no_changes");

  // Commit the goal last. Conflicts leave a resumable open goal and preserve
  // any already confirmed blocks. No compensating writes or blind retries.
  try {
    if (action === "complete") {
      const rows = await linkedBlocks(port, goal.id);
      const pending = rows.filter((b) => b.state === "planned");
      if (pending.some((b) => !canEditTimeBlock(actor, b))) return reject(operationKey, "linked_forbidden");
      if (!samePlan(pending, planned)) return conflict();
      for (const block of pending) {
        const key = `goal-complete:${operationKey}:${block.id}`;
        const result = await finishBlock(port, actor, {
          blockId: block.id, expectedRevision: block.revision, expected: block, operationKey: key,
        });
        if (result.status === "unknown") return receipt("unknown", { ...progress, reason: "goal_unconfirmed" });
        if (result.status !== "committed" && result.status !== "duplicate") return conflict();
        progress.linked++;
        if (result.status === "committed") await record(port, progress, block, "time_blocks", "complete_from_goal", key, now);
      }
      if (pending.length) {
        const after = await linkedBlocks(port, goal.id);
        const done = new Set(after.filter((b) => b.state === "done").map((b) => b.id));
        if (after.length !== done.size || pending.some((b) => !done.has(b.id))) return conflict();
      }
    }
    let update;
    try {
      update = await port.updateGoalIfRevision(operationKey, goal.id, goal.revision, patch, goal);
    } catch (error) {
      const found = await port.findOperation(operationKey);
      if (found?.goal?.id !== goal.id || found.goal.revision !== goal.revision + 1) throw error;
      update = found;
    }
    if (update.conflict || Object.keys(patch).some((k) => update.goal[k] !== patch[k])) return conflict();
    if (!update.duplicate) await record(port, progress, goal, "goals", action, operationKey, now);
    return receipt(update.duplicate ? "duplicate" : "committed", { ...progress, goal: update.goal });
  } catch {
    return receipt("unknown", { ...progress, reason: "goal_unconfirmed" });
  }
}
