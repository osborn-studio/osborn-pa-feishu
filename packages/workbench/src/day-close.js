import { goalSnapshotChanged, receipt, reject, snapshotMismatch, validateTimeRange } from "../../rules/src/commands.js";
import { canEditTimeBlock, canReadGoal, canScheduleGoal, canWriteWorkspace } from "../../rules/src/policy.js";
import { addDays, diffDays, toLocalDate, wallToInstant, withBlockTimes } from "../../rules/src/time.js";
import { visibleGoals } from "./capabilities.js";
import { todayBlocks } from "./today-view.js";
import { GRID } from "./slots.js";

const mine = (g, viewer) => viewer.userId && (g.ownerId === viewer.userId || g.assigneeIds?.includes(viewer.userId));
const done = (g) => g.done || g.status === "done";
const planned = (b) => b.state === "planned";

export function dayClose({ goals, blocks, projects, viewer, today, tz }) {
  const tomorrow = addDays(today, 1);
  const { visible } = visibleGoals(viewer, goals, projects);
  const personal = visible.filter((g) => mine(g, viewer));
  const current = todayBlocks(blocks, viewer, today, tz).mine;
  const next = todayBlocks(blocks, viewer, tomorrow, tz).mine.filter(planned);
  const scheduled = new Set(current.filter((b) => planned(b) || b.state === "done").map((b) => b.goalId));
  const open = personal.filter((g) => !done(g) && g.bucket === "today");
  return {
    tomorrow,
    activeLinks: new Set(visible.filter((g) => !done(g)).map((g) => g.id)),
    doneGoals: personal.filter((g) => done(g) && toLocalDate(g.completedAt, tz) === today),
    doneBlocks: current.filter((b) => b.state === "done"),
    unscheduled: open.filter((g) => !scheduled.has(g.id)),
    pendingGoals: open.filter((g) => scheduled.has(g.id)),
    pendingBlocks: current.filter(planned),
    nextGoals: personal.filter((g) => !done(g) && g.bucket === "tomorrow"),
    nextBlocks: next,
  };
}

const overlaps = (a, b) => a.startMs < b.endMs && a.endMs > b.startMs;
const midnight = (day, tz) => wallToInstant(day + "T00:00", tz);

// Keep the original duration. For all-day rows the unit is a calendar day,
// including across DST. Only this occurrence moves, never its series.
export function tomorrowRange(block, rows, tomorrow, tz) {
  const busy = rows.filter((b) => b.id !== block.id && b.ownerId === block.ownerId && b.state !== "cancelled")
    .map((b) => withBlockTimes(b, tz));
  if (busy.some((b) => !Number.isFinite(b.startMs) || !Number.isFinite(b.endMs) || b.endMs <= b.startMs)) return null;
  if (block.allDay) {
    const span = diffDays(toLocalDate(block.startMs, tz), toLocalDate(block.endMs - 1, tz));
    const range = { startMs: midnight(tomorrow, tz), endMs: midnight(addDays(tomorrow, span + 1), tz) };
    if (block.allDayStart) Object.assign(range, { allDayStart: tomorrow, allDayEnd: addDays(tomorrow, span) });
    return busy.some((b) => overlaps(b, range)) ? null : range;
  }
  const at = (h) => wallToInstant(tomorrow + "T" + String(h).padStart(2, "0") + ":00", tz);
  const duration = block.endMs - block.startMs;
  let startMs = at(GRID.startHour);
  for (const b of busy.sort((a, b) => a.startMs - b.startMs)) {
    if (b.startMs >= startMs + duration) break;
    if (b.endMs > startMs) startMs = Math.ceil(b.endMs / 60000) * 60000;
  }
  const endMs = startMs + duration;
  return endMs <= at(GRID.endHour) ? { startMs, endMs } : null;
}

// A single row per decision. Never infer goal completion from a block, or
// change a linked row implicitly. Re-check the exact slot shown in the UI.
export async function moveToTomorrow(port, viewer, input, clock = Date.now) {
  const { kind, expected, today, range, operationKey } = input;
  const tz = port.timezone;
  const conflict = () => receipt("conflict", { operationKey });
  const denied = () => reject(operationKey, "forbidden");
  const unknown = () => receipt("unknown", { operationKey });
  if (!operationKey || !expected?.id || !Number.isInteger(expected.revision)) return conflict();
  if (!canWriteWorkspace(viewer) || viewer.readOnly) return denied();
  const dateChanged = () => toLocalDate(clock(), tz) !== today;
  if (dateChanged()) return conflict();

  let patch, current, write;
  try {
    if (kind === "goal") {
      current = await port.getGoal(expected.id);
      if (!current || !mine(current, viewer) || !canScheduleGoal(viewer, current)) return denied();
      if (current.archived || done(current) || current.bucket !== "today" ||
          goalSnapshotChanged(current, expected)) return conflict();
      patch = { bucket: "tomorrow", lastShiftDate: today };
      write = port.updateGoalIfRevision;
    } else if (kind === "block") {
      current = await port.getTimeBlock(expected.id);
      if (!current || current.ownerId !== viewer.userId || !canEditTimeBlock(viewer, current)) return denied();
      if (!planned(current) || snapshotMismatch(current, expected).length ||
          !todayBlocks([current], viewer, today, tz).mine.length) return conflict();
      if (current.goalId) {
        const goal = await port.getGoal(current.goalId);
        if (!canReadGoal(viewer, goal) || done(goal) || goal.archived) return conflict();
      }
      const rows = await port.listTimeBlocks({ allStored: true });
      patch = tomorrowRange(current, rows, addDays(today, 1), tz);
      if (!patch || patch.startMs !== range?.startMs || patch.endMs !== range?.endMs || validateTimeRange(patch)) return conflict();
      if (current.occurrenceKey) patch.recurrenceException = "moved";
      write = port.updateTimeBlockIfRevision;
    } else return denied();
  } catch { return reject(operationKey, "read_failed"); }
  if (current.revision !== expected.revision || dateChanged()) return conflict();

  let result;
  try {
    result = await write.call(port, operationKey, current.id, current.revision, patch, current);
  } catch {
    // A lost reply is inconclusive. Recover only by key and exact read-back.
    try { result = await port.findOperation(operationKey); } catch { return unknown(); }
    if (!result) return unknown();
  }
  if (result.conflict) return conflict();
  const after = result[kind];
  if (!after || after.id !== current.id || after.revision !== current.revision + 1 ||
      Object.keys(patch).some((k) => after[k] !== patch[k])) return unknown();
  if (kind === "goal") {
    if (goalSnapshotChanged(after, { ...current, ...patch })) return unknown();
  } else {
    if (snapshotMismatch(after, { ...current, ...patch, lastOperationKey: operationKey }).length) return unknown();
    try {
      const rows = await port.listTimeBlocks({ allStored: true });
      const saved = rows.find((b) => b.id === after.id);
      if (!saved || saved.revision !== after.revision || snapshotMismatch(saved, after).length ||
          rows.some((b) => b.id !== after.id && b.ownerId === viewer.userId && b.state !== "cancelled" &&
            overlaps(withBlockTimes(b, tz), after))) return unknown();
      if (after.goalId) {
        const goal = await port.getGoal(after.goalId);
        if (!goal || done(goal) || goal.archived) return unknown();
      }
    } catch { return unknown(); }
  }
  return receipt(result.duplicate ? "duplicate" : "committed", { operationKey, [kind]: after });
}
