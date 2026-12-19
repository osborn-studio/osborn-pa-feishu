// Timed series orchestration. The port is the only source of reads and writes.
// seriesId on a block is a record link, not the logical id inside its key.
import { cancelBlock, guard, MAX_BLOCK_MS, receipt, reject, rescheduleBlock, schedulableGoal, snapshotMismatch, validateTitle } from "./commands.js";
import { canEditTimeBlock } from "./policy.js";
import { DEFAULT_WINDOW_DAYS, occurrenceKey, planGeneration, splitSeries, validateSeries } from "./recurrence.js";
import { addDays, toLocalDate, wallParts, wallToInstant, weekdayOf } from "./time.js";

const active = (actor) => actor?.userId && actor.registered !== false && actor.role !== "guest";
const owns = (actor, row) => actor.role === "admin" || row.ownerId === actor.userId;
const validDate = (s) => typeof s === "string" && toLocalDate(s) === s;
const validTime = (s) => /^([01]\d|2[0-3]):[0-5]\d$/.test(s);
const validDuration = (n) => Number.isInteger(n) && n > 0 && n * 60_000 <= MAX_BLOCK_MS;
const originalDate = (key) => key.slice(-10);
const storedKey = (b) => b.occurrenceKey || (b.operationKey?.startsWith("occ:") ? b.operationKey.slice(4) : "");

function validRule(s) {
  if (s.allDay || !Number.isSafeInteger(s.generation) || s.generation < 1) return false;
  if (validateSeries(s).length || !validDuration(s.durationMinutes)) return false;
  const date = s.startLocal.slice(0, 10);
  if (!validDate(date) || !validTime(s.startLocal.slice(11))) return false;
  if (s.endMode !== "rolling" && !(s.endMode === "date" && validDate(s.until) && s.until >= date)) return false;
  try { return Number.isFinite(wallToInstant(s.startLocal, s.timezone)); }
  catch { return false; } // invalid IANA zone in a manually edited row
}

function createOccurrence(port, series, occurrence, exception) {
  const { occurrenceKey: key, startMs, endMs } = occurrence;
  return port.createTimeBlockOnce(`occ:${key}`, {
    title: series.title, goalId: series.goalId, ownerId: series.ownerId, timezone: series.timezone,
    startMs, endMs, allDay: false, source: "generator", state: exception === "cancelled" ? "cancelled" : "planned",
    seriesId: series.id, occurrenceKey: key, ...(exception && { recurrenceException: exception }),
  });
}

// A racing writer can leave multiple physical rows for one occurrence.
// Match the SDK's lowest-id choice for history and exception transfer.
function canonicalOccurrences(blocks) {
  const byKey = new Map();
  for (const b of blocks) {
    const key = storedKey(b);
    if (!key) continue;
    const current = byKey.get(key);
    if (!current || b.id < current.id) byKey.set(key, b);
  }
  return byKey;
}

function occurrenceIndex(blocks) {
  const canonical = canonicalOccurrences(blocks);
  const exceptions = new Map();
  const history = new Map();
  for (const [key, b] of canonical) {
    if (b.recurrenceException) exceptions.set(key, { type: b.recurrenceException, startMs: b.startMs, endMs: b.endMs });
    const parts = /^(.*)#g(\d+)@(\d{4}-\d{2}-\d{2})$/.exec(key);
    if (!parts) continue;
    const [, id, generation, date] = parts;
    if (!history.has(id)) history.set(id, new Map());
    const dates = history.get(id);
    const prior = dates.get(date);
    if (prior?.state === "done" || prior?.generation >= Number(generation)) continue;
    dates.set(date, { ...b, generation: Number(generation) });
  }
  return { keys: new Set(canonical.keys()), exceptions, history };
}

async function fillWindow(port, rows, today) {
  const summary = { created: 0, failed: 0 };
  if (!rows.length) return summary;
  // Pause generation during completion without modifying the rule or its history.
  const completed = new Set((await port.listGoals()).filter((g) => g.status === "done" || g.done).map((g) => g.id));
  const window = { fromDate: today, toDate: addDays(today, DEFAULT_WINDOW_DAYS - 1) };
  const { keys, exceptions, history } = occurrenceIndex(await port.listTimeBlocks({ allStored: true }));
  for (const s of rows) {
    if (completed.has(s.goalId)) continue;
    if (s.retiredFrom && s.retiredFrom <= today) continue;
    if (!validRule(s) || !s.ownerId) continue;
    const plan = planGeneration(s, window, keys, exceptions);
    try {
      for (const occurrence of plan) {
        // Never overlay a completed date or a predecessor still awaiting
        // cancellation. Recover exceptions if a split stopped mid-transfer.
        const prior = history.get(s.seriesId)?.get(occurrence.originalDate);
        if (prior && prior.state !== "cancelled") continue;
        const exception = prior?.recurrenceException;
        const times = exception === "moved" ? { ...prior, occurrenceKey: occurrence.occurrenceKey } : occurrence;
        const result = await createOccurrence(port, s, times, exception);
        if (result.created && exception !== "cancelled") summary.created++;
        keys.add(occurrence.occurrenceKey);
      }
    } catch {
      // Leave the watermark alone. A later open can safely resume by key.
      summary.failed++;
      continue;
    }
    let through = window.toDate;
    if (s.endMode === "date" && s.until < through) through = s.until;
    if (s.retiredFrom && s.retiredFrom <= through) through = addDays(s.retiredFrom, -1);
    if (through < today || through < s.startLocal.slice(0, 10) || s.generatedUntil >= through) continue;
    try {
      await port.updateSeriesIfRevision(`window:${s.id}:${through}`, s.id, s.revision, { generatedUntil: through });
    } catch { /* advisory only; the stored keys remain authoritative */ }
  }
  return summary;
}

export async function generateSeriesWindow(port, actor, today) {
  if (!active(actor)) return { created: 0, failed: 0 };
  const rows = (await port.listSeries()).filter((s) => owns(actor, s));
  return fillWindow(port, rows, today);
}

export async function createSeries(port, actor, input) {
  const { operationKey, goalId, frequency, startLocal, durationMinutes, endMode, until, today } = input;
  if (!operationKey) return reject(operationKey, "operation_key_required");
  if (!active(actor)) return reject(operationKey, "forbidden");
  const { goal, reason } = await schedulableGoal(port, actor, goalId);
  if (reason) return reject(operationKey, reason);
  const row = {
    seriesId: operationKey, generation: 1, goalId, title: goal.title, ownerId: actor.userId,
    frequency, timezone: input.timezone || port.timezone, startLocal, allDay: false,
    durationMinutes, endMode, until: endMode === "date" ? until : null,
  };
  if (!validDate(today) || !validRule(row)) return reject(operationKey, "invalid_series");
  return guard(port, operationKey, async () => {
    const { created, series } = await port.createSeriesOnce(operationKey, row);
    if (!owns(actor, series)) return reject(operationKey, "forbidden");
    const summary = await fillWindow(port, [series], today);
    return receipt(created ? "committed" : "duplicate", { operationKey, series, ...summary });
  });
}

function validChanges(changes) {
  return changes && Object.keys(changes).length > 0
    && Object.keys(changes).every((k) => ["startTime", "durationMinutes", "title", "frequency"].includes(k))
    && (!("startTime" in changes) || validTime(changes.startTime))
    && (!("durationMinutes" in changes) || validDuration(changes.durationMinutes))
    && (!("title" in changes) || !validateTitle(changes.title))
    && (!("frequency" in changes) || ["daily", "weekly"].includes(changes.frequency));
}

function editOne(port, actor, input, block) {
  const { startTime, durationMinutes, title } = input.changes;
  const tz = block.timezone || port.timezone;
  const date = wallParts(block.startMs, tz).date;
  const startMs = startTime ? wallToInstant(`${date}T${startTime}`, tz) : block.startMs;
  const length = durationMinutes ? durationMinutes * 60_000 : block.endMs - block.startMs;
  return rescheduleBlock(port, actor, { ...input, title, startMs, endMs: startMs + length });
}

// A time-of-day edit cannot change the weekday or move the start earlier
// than the first scheduled date, even if today's cutoff falls between dates.
function splitChanges(old, cutoff, changes) {
  const first = old.startLocal.slice(0, 10);
  let date = first > cutoff ? first : cutoff;
  if (old.frequency === "weekly") date = addDays(date, (weekdayOf(first) - weekdayOf(date) + 7) % 7);
  return {
    startLocal: `${date}T${changes.startTime || old.startLocal.slice(11)}`,
    durationMinutes: changes.durationMinutes ?? old.durationMinutes,
    title: changes.title?.trim() ?? old.title, frequency: changes.frequency ?? old.frequency,
    generatedUntil: null,
  };
}

// Earlier generations can still have live dates before a future split.
// Keep the most recent version of each original date across those segments.
function scopedOccurrences(blocks, segments, cutoff) {
  const byId = new Map(segments.map((s) => [s.id, s]));
  const canonical = canonicalOccurrences(blocks);
  const byDate = new Map();
  for (const b of blocks) {
    const s = byId.get(b.seriesId);
    const key = storedKey(b);
    if (!s || !key) continue;
    const date = originalDate(key);
    if (date < cutoff || key !== occurrenceKey(s, date)) continue;
    if (byDate.get(date)?.generation >= s.generation) continue;
    const row = canonical.get(key);
    byDate.set(date, {
      ...row, occurrenceKey: key, generation: s.generation, originalDate: date, exception: row.recurrenceException,
    });
  }
  // A completed canonical occurrence protects its date, but its planned
  // duplicates still need to be retired. Check each copy's own permissions.
  const byKey = new Map([...byDate.values()].map((b) => [b.occurrenceKey, b]));
  const copies = blocks.filter((b) => b.state !== "done" && byKey.has(storedKey(b)));
  return { byKey, copies };
}

function planSplit(segments, cutoff, changes, stored) {
  const patch = splitChanges(segments[0], cutoff, changes);
  // A previous "cancel following" can leave an earlier, editable segment.
  // Preserve its end even when today's rolling window later advances.
  const end = segments.at(-1).retiredFrom;
  if (end && end > cutoff) {
    patch.endMode = "date";
    patch.until = addDays(end, -1);
  }
  const plans = segments.map((s) => splitSeries(s, cutoff, patch, stored));
  const { next } = plans.at(-1);
  return {
    next, conflicts: plans.flatMap((p) => p.conflicts),
    carryExceptions: plans.flatMap((p) => p.carryExceptions).map((ex) => ({
      ...ex, to: occurrenceKey(next, originalDate(ex.to)),
    })),
  };
}

const conflict = (operationKey, conflicts = []) => receipt("conflict", { operationKey, conflicts });
const retireKey = (key, row, latest) => row.id === latest.id ? key : `${key}:${row.id}`;

async function applyChange(port, { operationKey, today }, segments, cutoff, { byKey, copies }, plan) {
  const latest = segments.at(-1);
  const retired = await port.updateSeriesIfRevision(operationKey, latest.id, latest.revision, { retiredFrom: cutoff });
  if (retired.conflict) return conflict(operationKey);
  for (const row of segments.slice(0, -1)) {
    const key = retireKey(operationKey, row, latest);
    if ((await port.updateSeriesIfRevision(key, row.id, row.revision, { retiredFrom: cutoff })).conflict) return conflict(operationKey);
  }
  let next;
  if (plan) {
    const key = `split:${latest.seriesId}:${plan.next.generation}`;
    next = (await port.createSeriesOnce(key, plan.next)).series;
    if (next.supersedes !== plan.next.supersedes || next.ownerId !== latest.ownerId) return conflict(operationKey);
  }
  for (const b of copies) {
    if (b.state === "cancelled") continue;
    // Superseded rows keep their links and exceptions as history.
    const patch = plan ? { state: "cancelled" } : { state: "cancelled", recurrenceException: "cancelled" };
    const result = await port.updateTimeBlockIfRevision(`${operationKey}:${b.id}`, b.id, b.revision, patch, b);
    if (result.conflict) return conflict(operationKey);
  }
  const status = retired.duplicate ? "duplicate" : "committed";
  if (!plan) return receipt(status, { operationKey, series: retired.series });
  for (const { from, to, type } of plan.carryExceptions) {
    await createOccurrence(port, next, { ...byKey.get(from), occurrenceKey: to }, type);
  }
  const summary = await fillWindow(port, [next], today);
  return receipt(status, { operationKey, series: next, ...summary });
}

async function changeSeries(port, actor, input, block, editing) {
  const { scope, today, operationKey, changes } = input;
  const rows = await port.listSeries();
  const selected = rows.find((s) => s.id === block.seriesId);
  if (!selected || !owns(actor, selected)) return reject(operationKey, "forbidden");
  const date = originalDate(block.occurrenceKey);
  if (!validDate(date) || occurrenceKey(selected, date) !== block.occurrenceKey) return reject(operationKey, "invalid_series");
  const cutoff = scope === "all" ? today : date;
  const related = rows.filter((s) => s.seriesId === selected.seriesId).sort((a, b) => a.generation - b.generation);
  const retry = related.find((s) => s.lastOperationKey === operationKey && s.retiredFrom === cutoff);
  const latest = retry || related.at(-1);
  if (!retry && (block.state === "cancelled" || block.revision !== input.expectedRevision || snapshotMismatch(block, input.expected).length)) {
    return conflict(operationKey);
  }
  const segments = related.filter((s) => s.generation <= latest.generation &&
    (!s.retiredFrom || s.retiredFrom > cutoff || s.lastOperationKey === retireKey(operationKey, s, latest)));
  if (!segments.includes(latest)) return conflict(operationKey);
  if (segments.some((s) => !owns(actor, s))) return reject(operationKey, "forbidden");
  if (!segments.every(validRule)) return reject(operationKey, "invalid_series");
  const stored = scopedOccurrences(await port.listTimeBlocks({ allStored: true }), segments, cutoff);
  if (stored.copies.some((b) => !canEditTimeBlock(actor, b))) return reject(operationKey, "forbidden");
  const plan = editing ? planSplit(segments, cutoff, changes, [...stored.byKey.values()]) : null;
  if (plan?.conflicts.length) return conflict(operationKey, plan.conflicts);
  if (plan && !validRule(plan.next)) return reject(operationKey, "invalid_series");
  return guard(port, operationKey, () => applyChange(port, input, segments, cutoff, stored, plan));
}

async function changeOccurrence(port, actor, input, editing) {
  const { operationKey, expectedRevision, scope, today, changes } = input;
  if (!operationKey) return reject(operationKey, "operation_key_required");
  if (!Number.isInteger(expectedRevision)) return reject(operationKey, "expected_revision_required");
  if (!["this", "following", "all"].includes(scope) || !validDate(today)) return reject(operationKey, "invalid_scope");
  if (editing && (!validChanges(changes) || (scope === "this" && changes.frequency))) return reject(operationKey, "invalid_series");
  const block = await port.getTimeBlock(input.blockId);
  if (!canEditTimeBlock(actor, block)) return reject(operationKey, "forbidden");
  if (!block.occurrenceKey || !block.seriesId || block.allDay) return reject(operationKey, "invalid_series");
  if (scope === "this") return editing ? editOne(port, actor, input, block) : cancelBlock(port, actor, input);
  return changeSeries(port, actor, input, block, editing);
}

export function editOccurrence(port, actor, input) {
  return changeOccurrence(port, actor, input, true);
}

export function cancelOccurrence(port, actor, input) {
  return changeOccurrence(port, actor, input, false);
}
