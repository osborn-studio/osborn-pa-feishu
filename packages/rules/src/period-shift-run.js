import { planPeriodShift } from "./period-shift.js";
import { canScheduleGoal } from "./policy.js";
import { toLocalDate } from "./time.js";

// Count confirmed writes only. Keep the planner's review details so callers
// can identify goals outside the catch-up window without reading them again.
export async function runPeriodShift(port, actor, today, { tz = port.timezone } = {}) {
  const summary = { moved: 0, anchored: 0, skippedConflict: 0, needsReview: [], failed: 0 };
  if (!actor?.userId || actor.role === "guest" || actor.registered === false) return summary;

  const day = toLocalDate(today, tz);
  if (!day) throw new RangeError("Invalid period shift date");
  const [goals, projects] = await Promise.all([port.listGoals(), port.listProjects?.() ?? []]);
  const byProject = new Map(projects.map((p) => [p.id, p]));
  const writable = goals.filter((g) => canScheduleGoal(actor, g, byProject.get(g.projectId)));
  const snapshots = new Map(writable.map((g) => [g.id, g]));
  const plan = planPeriodShift(writable.map((g) => ({
    id: g.id, bucket: g.bucket, lastShiftDate: g.lastShiftDate, revision: g.revision,
    done: g.status === "done", archived: g.archived,
  })), day);
  summary.needsReview = plan.needsReview;
  for (const { id, expectedRevision, bucket, lastShiftDate, moved } of plan.updates) {
    const operationKey = `shift:${id}:${day}`;
    try {
      const result = await port.updateGoalIfRevision(operationKey, id, expectedRevision, { bucket, lastShiftDate }, snapshots.get(id));
      if (result.duplicate) continue;
      if (result.conflict) summary.skippedConflict++;
      else if (moved) summary.moved++;
      else summary.anchored++;
    } catch {
      // An unconfirmed write must not stop the other goals or trigger a blind retry.
      summary.failed++;
    }
  }
  return summary;
}
