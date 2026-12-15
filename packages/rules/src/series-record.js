// A series has a logical id shared across generations. Its record id is
// unique to one generation and is the link stored on a time block.
export function seriesRecord(s) {
  return {
    id: s.id, seriesId: s.seriesId, generation: s.generation ?? 1,
    title: s.title, goalId: s.goalId ?? null, ownerId: s.ownerId,
    frequency: s.frequency, timezone: s.timezone, startLocal: s.startLocal,
    allDay: Boolean(s.allDay), durationMinutes: s.durationMinutes ?? null,
    allDaySpanDays: s.allDaySpanDays ?? null, endMode: s.endMode, until: s.until ?? null,
    retiredFrom: s.retiredFrom ?? null, supersedes: s.supersedes || null, generatedUntil: s.generatedUntil ?? null,
    revision: s.revision ?? 1, operationKey: s.operationKey || "", lastOperationKey: s.lastOperationKey || "",
  };
}

export function findSeries(rows, operationKey, row) {
  return rows.find((s) => s.operationKey === operationKey ||
    (s.seriesId === row.seriesId && s.generation === (row.generation ?? 1)));
}

// Concurrent SDK inserts converge on the same row on every read.
export function uniqueSeries(rows) {
  const byGeneration = new Map();
  for (const s of rows) {
    if (!s.seriesId) continue;
    const key = `${s.seriesId}#g${s.generation}`;
    const current = byGeneration.get(key);
    if (!current || s.id < current.id) byGeneration.set(key, s);
  }
  return [...byGeneration.values()];
}
