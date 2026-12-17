import { cancelBlock, goalSnapshotChanged, receipt, reject, scheduleGoal, snapshotMismatch } from "../../rules/src/commands.js";
import { canWriteWorkspace } from "../../rules/src/policy.js";
import { wallParts, wallToInstant, withBlockTimes } from "../../rules/src/time.js";
import { GRID } from "./slots.js";

const minute = 60_000;
const ceilMinute = (ms) => Math.ceil(ms / minute) * minute;
const overlaps = (a, b) => a.startMs < b.endMs && b.startMs < a.endMs;

function windowFor(date, tz) {
  const at = (hour) => wallToInstant(`${date}T${String(hour).padStart(2, "0")}:00`, tz);
  return { startMs: at(GRID.startHour), endMs: at(GRID.endHour) };
}

// Use physical rows: even a duplicate hidden from the grid may still be active.
// Never use another member's time or pass their details to the suggestion UI.
function occupied(rows, userId, tz) {
  const busy = [];
  for (const row of rows) {
    if (row.ownerId !== userId || row.state === "cancelled") continue;
    const b = withBlockTimes(row, tz);
    if (!Number.isFinite(b.startMs) || !Number.isFinite(b.endMs) || b.endMs <= b.startMs) return null;
    busy.push(b);
  }
  return busy;
}

export function suggestSlot(rows, actor, { date, tz, now, minutes }) {
  if (!canWriteWorkspace(actor) || actor.readOnly) return { reason: "forbidden" };
  if (wallParts(now, tz).date !== date) return { reason: "slot_day_changed" };
  if (![30, 60].includes(minutes)) return { reason: "invalid_time" };
  const busy = occupied(rows, actor.userId, tz);
  if (!busy) return { reason: "slot_incomplete" };
  const window = windowFor(date, tz);
  const duration = minutes * minute;
  let startMs = Math.max(ceilMinute(now), window.startMs);
  const skipped = [];
  for (const b of busy.sort((a, b) => a.startMs - b.startMs)) {
    if (b.startMs >= startMs + duration || b.startMs >= window.endMs) break;
    if (b.endMs <= startMs) continue;
    skipped.push({ startMs: b.startMs, endMs: b.endMs, allDay: b.allDay });
    startMs = ceilMinute(b.endMs);
  }
  const endMs = startMs + duration;
  return endMs > window.endMs ? { reason: "slot_full", skipped } : { startMs, endMs, skipped };
}

export function slotReadError(error) {
  return /permission|forbidden|无权限|没有权限/i.test(error?.message) || error?.code === 403
    ? "slot_forbidden" : "read_failed";
}

export async function scheduleFocus(port, actor, input, clock = Date.now) {
  const { expected, date, startMs, endMs, operationKey, timezone: tz } = input;
  if (!canWriteWorkspace(actor) || actor.readOnly) return reject(operationKey, "forbidden");
  if (endMs < startMs) return reject(operationKey, "slot_outside");
  let writing = false;
  let result;
  try {
    result = await scheduleGoal(port, actor, input, async (goal) => {
      if (goal.id !== expected?.id || goal.bucket !== "today" || goal.done || goal.status === "done" ||
          (goal.ownerId !== actor.userId && !goal.assigneeIds?.includes(actor.userId)) ||
          goalSnapshotChanged(goal, expected) || goal.title !== expected.title) {
        return reject(operationKey, "slot_goal_changed");
      }
      const rows = await port.listTimeBlocks({ allStored: true });
      const now = clock();
      const window = windowFor(date, tz);
      if (wallParts(now, tz).date !== date) return reject(operationKey, "slot_day_changed");
      if (startMs < window.startMs || endMs > window.endMs) return reject(operationKey, "slot_outside");
      // A lost response can leave the exact requested block in storage.
      const previous = rows.find((b) => b.operationKey === operationKey);
      if (previous) return receipt("duplicate", { operationKey, block: previous });
      if (startMs < now) return reject(operationKey, "slot_past");
      const busy = occupied(rows, actor.userId, tz);
      if (!busy) return reject(operationKey, "slot_incomplete");
      if (busy.some((b) => overlaps(b, input))) return reject(operationKey, "slot_taken");
      if (rows.length >= 2000) return reject(operationKey, "slot_limit");
      writing = true;
    });
  } catch (error) {
    if (writing) throw error;
    return reject(operationKey, slotReadError(error));
  }
  if (!["committed", "duplicate"].includes(result.status)) return result;

  // The SDK cannot reserve an interval atomically. Verify after insertion.
  // Only compensate our own pristine new row via the guarded block writer.
  const review = receipt("conflict", { operationKey, reason: "slot_review" });
  try {
    const rows = await port.listTimeBlocks({ allStored: true });
    const block = rows.find((b) => b.id === result.block.id);
    if (!block || block.operationKey !== operationKey || block.revision !== 1 || block.lastOperationKey ||
        block.seriesId || block.occurrenceKey || snapshotMismatch(block, result.block).length ||
        snapshotMismatch(block, { ownerId: actor.userId, goalId: expected.id, title: expected.title,
          startMs, endMs, state: "planned", allDay: false, timezone: tz }).length) return review;
    const busy = occupied(rows, actor.userId, tz);
    if (!busy) return review;
    if (!busy.some((b) => b.id !== block.id && overlaps(b, block))) return result;
    if (result.status !== "committed" || busy.some((b) => b.id !== block.id && b.operationKey === operationKey)) return review;
    const cancelled = await cancelBlock(port, actor, {
      blockId: block.id, expected: block, expectedRevision: 1, operationKey: `withdraw:${operationKey}`,
    });
    if (cancelled.status === "committed") return receipt("conflict", { operationKey, reason: "slot_withdrawn" });
  } catch { /* The insert succeeded. Never offer a fresh insert on a failed verification. */ }
  return review;
}
