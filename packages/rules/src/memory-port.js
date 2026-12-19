// Reference storage port for tests and the local workbench prototype.
// Implements the guarantees a production port must prove:
//   - createTimeBlockOnce is atomic per operationKey
//   - updateTimeBlockIfRevision is an atomic compare-and-set
// Fault injection reproduces the failure modes the plan must handle.
// Optional `store` ({ load(), save(snapshot) }) makes the port share state
// with other ports (e.g. browser tabs over localStorage): every call reloads
// first and every write saves in the same synchronous step as its check, so
// a stale tab gets a conflict instead of overwriting newer data.

import { OutcomeUnknownError, goalSnapshotChanged, snapshotMismatch } from "./commands.js";
import { projectRecord, reviewRecord, stakeholderRecord, uniqueByBusinessId } from "./project.js";
import { findSeries, seriesRecord, uniqueSeries } from "./series-record.js";
import { DEFAULT_TIMEZONE, toLocalDate, withBlockTimes } from "./time.js";

export function createMemoryPort(seed = {}, options = {}) {
  let auditEvents;
  let goals, goalOperations, projects, stakeholders, reviews, projectKeys, seriesRows, blocks, operations, seq;
  const load = (s) => {
    auditEvents = structuredClone(s.auditEvents || []);
    goals = new Map((s.goals || []).map((g) => [g.id, {
      revision: 1, ...g, lastShiftDate: toLocalDate(g.lastShiftDate, options.tz),
    }]));
    goalOperations = new Map(s.goalOperations || []); // operationKey -> goalId
    projects = new Map((s.projects || []).map((p) => [p.id, projectRecord(p, options.tz)]));
    stakeholders = new Map((s.stakeholders || []).map((s) => [s.id, stakeholderRecord(s, options.tz)]));
    reviews = new Map((s.reviews || []).map((r) => [r.id, reviewRecord(r, options.tz)]));
    projectKeys = new Map(s.projectKeys || []); // projectId -> last update key
    seriesRows = new Map((s.series || []).map((r) => [r.id, seriesRecord(r)]));
    blocks = new Map((s.timeBlocks || []).map((b) => [b.id, withBlockTimes({ revision: 1, ...b }, options.tz)]));
    operations = new Map(s.operations || []); // operationKey -> blockId
    seq = Math.max(blocks.size, ...[...blocks.keys()].map((id) => Number(id.split("_")[1]) || 0));
  };
  const { store } = options;
  const saved = store?.load();
  load(saved || seed);
  const refresh = () => { const s = store && store.load(); if (s) load(s); };
  const save = () => { if (store) store.save(snapshot()); };
  const faults = { loseNextResponse: false, failNextBeforeCommit: false, nonAtomicCreate: Boolean(options.nonAtomicCreate), latencyMs: 0, ...options.faults };
  const log = [];

  const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
  const clone = (x) => (x ? structuredClone(x) : x);

  function maybeFailBeforeCommit() {
    if (faults.failNextBeforeCommit) {
      faults.failNextBeforeCommit = false;
      throw new OutcomeUnknownError("request failed before commit");
    }
  }

  function snapshot() {
    return {
      auditEvents: structuredClone(auditEvents),
      projects: [...projects.values()].map(clone),
      stakeholders: [...stakeholders.values()].map(clone),
      reviews: [...reviews.values()].map(clone),
      projectKeys: [...projectKeys.entries()],
      goals: [...goals.values()].map(clone),
      goalOperations: [...goalOperations.entries()],
      series: [...seriesRows.values()].map(clone),
      timeBlocks: [...blocks.values()].map(clone),
      operations: [...operations.entries()],
    };
  }
  if (!saved) save();

  async function maybeLoseResponse(result) {
    if (faults.loseNextResponse) {
      faults.loseNextResponse = false;
      throw new OutcomeUnknownError("response lost after commit");
    }
    return result;
  }

  function createOnce(kind, records, normalize, operationKey, businessId, row) {
    const existing = uniqueByBusinessId([...records.values()]).find((r) => r.businessId === businessId);
    if (existing) return maybeLoseResponse({ created: false, [kind]: clone(existing) });
    let id;
    do id = `${kind}_${++seq}`; while (records.has(id));
    const record = normalize({ ...row, id, businessId, revision: 1 }, options.tz);
    records.set(id, record);
    save();
    log.push({ op: `create${kind[0].toUpperCase()}${kind.slice(1)}`, operationKey, id });
    return maybeLoseResponse({ created: true, [kind]: clone(record) });
  }

  return {
    faults, log, snapshot, timezone: options.tz || DEFAULT_TIMEZONE,
    async appendAudit(event) { refresh(); auditEvents.push(structuredClone(event)); save(); },
    async getGoal(id) { refresh(); return clone(goals.get(id)); },
    async getProject(id) { refresh(); return clone(projects.get(id)); },
    async listProjects() { refresh(); return uniqueByBusinessId([...projects.values()]).map(clone); },
    async listStakeholders() { refresh(); return uniqueByBusinessId([...stakeholders.values()]).map(clone); },
    async listReviews() { refresh(); return uniqueByBusinessId([...reviews.values()]).map(clone); },
    reviewerLabel(userId) { return options.reviewerLabels?.get(userId); },
    async createReviewOnce(operationKey, row) {
      maybeFailBeforeCommit();
      refresh();
      return createOnce("review", reviews, reviewRecord, operationKey, `r:${operationKey}`, row);
    },
    async createProjectOnce(operationKey, row) {
      maybeFailBeforeCommit();
      refresh();
      return createOnce("project", projects, projectRecord, operationKey, `p:${operationKey}`, row);
    },
    async createStakeholderOnce(operationKey, row) {
      maybeFailBeforeCommit();
      refresh();
      return createOnce("stakeholder", stakeholders, stakeholderRecord, operationKey, `s:${operationKey}`, row);
    },
    async updateProjectIfRevision(operationKey, id, expectedRevision, patch) {
      maybeFailBeforeCommit();
      refresh();
      const current = projects.get(id);
      if (!current) throw new Error(`project not found: ${id}`);
      if (projectKeys.get(id) === operationKey) return maybeLoseResponse({ duplicate: true, project: clone(current) });
      if (current.revision !== expectedRevision) return { conflict: true, project: clone(current) };
      const next = projectRecord({ ...current, ...patch, id, businessId: current.businessId, ownerId: current.ownerId, revision: current.revision + 1 }, options.tz);
      projects.set(id, next);
      projectKeys.set(id, operationKey);
      save();
      log.push({ op: "updateProject", operationKey, id, patch });
      return maybeLoseResponse({ duplicate: false, project: clone(next) });
    },
    async listSeries() { refresh(); return uniqueSeries(seriesRows.values()).map(clone); },
    async createSeriesOnce(operationKey, row) {
      maybeFailBeforeCommit();
      refresh();
      const existing = findSeries(uniqueSeries(seriesRows.values()), operationKey, row);
      if (existing) return maybeLoseResponse({ created: false, series: clone(existing) });
      let id;
      do id = `series_${++seq}`; while (seriesRows.has(id));
      const series = seriesRecord({ ...row, id, operationKey, lastOperationKey: "", revision: 1 });
      seriesRows.set(id, series);
      save();
      log.push({ op: "createSeries", operationKey, id });
      return maybeLoseResponse({ created: true, series: clone(series) });
    },
    async updateSeriesIfRevision(operationKey, id, expectedRevision, patch) {
      maybeFailBeforeCommit();
      refresh();
      const current = seriesRows.get(id);
      if (!current) throw new Error(`series not found: ${id}`);
      if (current.lastOperationKey === operationKey) return maybeLoseResponse({ duplicate: true, series: clone(current) });
      if (current.revision !== expectedRevision) return { conflict: true, series: clone(current) };
      const series = seriesRecord({
        ...current, ...patch, id, seriesId: current.seriesId, generation: current.generation,
        operationKey: current.operationKey, lastOperationKey: operationKey, revision: current.revision + 1,
      });
      seriesRows.set(id, series);
      save();
      log.push({ op: "updateSeries", operationKey, id, patch });
      return maybeLoseResponse({ duplicate: false, series: clone(series) });
    },
    async getTimeBlock(id) { refresh(); return clone(blocks.get(id)); },
    async listGoals() { refresh(); return [...goals.values()].map(clone); },
    async listTimeBlocks({ fromMs = -Infinity, toMs = Infinity, allStored = false } = {}) {
      refresh();
      return [...blocks.values()].filter((b) => allStored || (b.endMs > fromMs && b.startMs < toMs)).map(clone);
    },
    async findOperation(operationKey) {
      refresh();
      const id = operations.get(operationKey);
      if (id) return { block: clone(blocks.get(id)) };
      const goalId = goalOperations.get(operationKey);
      if (goalId) return { goal: clone(goals.get(goalId)) };
      const series = uniqueSeries(seriesRows.values()).find((s) => s.operationKey === operationKey || s.lastOperationKey === operationKey);
      if (series) return { series: clone(series) };
      const review = uniqueByBusinessId([...reviews.values()]).find((r) => r.businessId === `r:${operationKey}`);
      if (review) return { review: clone(review) };
      const project = uniqueByBusinessId([...projects.values()]).find((p) => p.businessId === `p:${operationKey}` || projectKeys.get(p.id) === operationKey);
      if (project) return { project: clone(project) };
      const stakeholder = uniqueByBusinessId([...stakeholders.values()]).find((s) => s.businessId === `s:${operationKey}`);
      return stakeholder ? { stakeholder: clone(stakeholder) } : null;
    },
    async createTimeBlockOnce(operationKey, row) {
      maybeFailBeforeCommit();
      refresh();
      if (faults.nonAtomicCreate) {
        // Simulates "query then insert" on a store without unique constraints.
        const seen = operations.has(operationKey);
        await sleep(faults.latencyMs || 5);
        if (seen) return maybeLoseResponse({ created: false, block: clone(blocks.get(operations.get(operationKey))) });
      } else if (operations.has(operationKey)) {
        return maybeLoseResponse({ created: false, block: clone(blocks.get(operations.get(operationKey))) });
      }
      const id = `tb_${++seq}`;
      const block = withBlockTimes({ id, ...row, operationKey, revision: 1 }, options.tz);
      blocks.set(id, block);
      operations.set(operationKey, id);
      save();
      log.push({ op: "create", operationKey, id });
      // The preview delay animates individual drops, not every row of a window.
      if (faults.latencyMs && !faults.nonAtomicCreate && row.source !== "generator") await sleep(faults.latencyMs);
      return maybeLoseResponse({ created: true, block: clone(block) });
    },
    async updateTimeBlockIfRevision(operationKey, id, expectedRevision, patch, expected) {
      maybeFailBeforeCommit();
      refresh();
      if (operations.has(operationKey)) {
        return maybeLoseResponse({ duplicate: true, block: clone(blocks.get(id)) });
      }
      const current = blocks.get(id);
      if (current.revision !== expectedRevision || snapshotMismatch(current, expected).length) return { conflict: true, block: clone(current) };
      const next = { ...current, ...patch, lastOperationKey: operationKey, revision: current.revision + 1 };
      blocks.set(id, next);
      operations.set(operationKey, id);
      save();
      log.push({ op: "update", operationKey, id, patch });
      return maybeLoseResponse({ duplicate: false, block: clone(next) });
    },
    async createGoalOnce(operationKey, row) {
      maybeFailBeforeCommit();
      refresh();
      const businessId = `g:${operationKey}`;
      const existing = [...goals.values()].find((g) => g.businessId === businessId);
      if (existing) return maybeLoseResponse({ created: false, goal: clone(existing) });
      const { owner, ...rest } = row;
      let id;
      do id = `goal_${++seq}`; while (goals.has(id));
      const lastShiftDate = toLocalDate(row.lastShiftDate ?? Date.now(), options.tz);
      const goal = { id, businessId, ...rest, lastShiftDate, revision: 1 };
      goals.set(goal.id, goal);
      save();
      log.push({ op: "createGoal", operationKey, id: goal.id });
      return maybeLoseResponse({ created: true, goal: clone(goal) });
    },
    async updateGoalIfRevision(operationKey, id, expectedRevision, patch, expected) {
      maybeFailBeforeCommit();
      refresh();
      const current = goals.get(id);
      if (!current) throw new Error(`goal not found: ${id}`);
      if (goalOperations.get(operationKey) === id) return maybeLoseResponse({ duplicate: true, goal: clone(current) });
      if (current.revision !== expectedRevision || goalSnapshotChanged(current, expected)) return { conflict: true, goal: clone(current) };
      const next = { ...current, revision: current.revision + 1 };
      for (const key of ["importanceManual", "urgencyManual", "bucket", "status", "firstCompletedAt", "completedAt"]) {
        if (key in patch) next[key] = patch[key];
      }
      if ("lastShiftDate" in patch) next.lastShiftDate = toLocalDate(patch.lastShiftDate, options.tz);
      goals.set(id, next);
      goalOperations.set(operationKey, id);
      save();
      log.push({ op: "updateGoal", operationKey, id, patch });
      return maybeLoseResponse({ duplicate: false, goal: clone(next) });
    },
  };
}
