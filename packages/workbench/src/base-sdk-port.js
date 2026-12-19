// Storage port backed by the current Base, through the Base JS SDK, as the
// viewing user. Same interface as rules/src/memory-port.js.
//
// Declared guarantees (the SDK has no idempotent create and no conditional
// update, see docs/plan §10 and decision D-3):
//   atomicCreate: false       two clients racing on one operation_key can both
//                             insert; reads collapse them to one canonical row
//                             (lowest record id). A writer that loses on
//                             read-back cancels its own row and returns "duplicate".
//   conditionalUpdate: false  F1 block updates use cooperative intent/lease
//                             checks and verify the resulting snapshot. Legacy
//                             tables only coordinate within one browser.
//                             Stale SDK reads, non-participants and a write
//                             outliving its lease can still race.
//
// Physical names: tables use the manifest labels, fields use the logical names
// (see packages/installer/src/plan.js). Domain ids are Base record ids.

import { editBlock } from "./block-write.js";
import { OutcomeUnknownError, goalSnapshotChanged } from "../../rules/src/commands.js";
import { DEFAULT_TIMEZONE, wallParts, wallToInstant, withBlockTimes } from "../../rules/src/time.js";
import { projectRecord, reviewRecord, stakeholderRecord, uniqueByBusinessId } from "../../rules/src/project.js";
import { findSeries, seriesRecord, uniqueSeries } from "../../rules/src/series-record.js";

export const TABLES = { members: "成员", projects: "项目", goals: "目标任务", timeBlocks: "时间安排", stakeholders: "相关人", reviews: "复盘", series: "重复系列", audit: "操作记录" };
export const CAPABILITIES = Object.freeze({ atomicCreate: false, conditionalUpdate: false });

// ---- cell codec (pure) ----

export function readText(v) {
  if (v == null) return "";
  if (typeof v === "string") return v;
  if (Array.isArray(v)) return v.map((s) => (s && typeof s === "object" ? s.text ?? "" : String(s))).join("");
  return String(v);
}
export const writeText = (s) => [{ type: "text", text: String(s ?? "") }];
export const readSelect = (v) => (v && typeof v === "object" && !Array.isArray(v) ? v.text ?? null : Array.isArray(v) ? v[0]?.text ?? null : null);
export const readUsers = (v) => (Array.isArray(v) ? v.filter((u) => u && u.id) : []);
export const readLinkIds = (v) => (v && typeof v === "object" ? v.recordIds || v.record_ids || [] : []);
export const writeLink = (tableId, ids) => ({ text: "", type: "text", recordIds: ids, tableId });
export const readNumber = (v) => (typeof v === "number" ? v : v == null || v === "" ? null : Number(v));
export const readTimestamp = (v) => (typeof v === "number" ? v : null);
export const readDate = (v, tz) => (typeof v === "number" ? wallParts(v, tz).date : null);

/** Lowest record id wins, so every client picks the same row. */
export function canonicalByOperation(rows) {
  const byKey = new Map();
  for (const r of rows) {
    const cur = byKey.get(r.operationKey);
    if (!cur || r.id < cur.id) byKey.set(r.operationKey, r);
  }
  return byKey;
}

// ---- port ----

/** Reject after ms with a message naming the call, so a hung SDK call is identifiable. */
export function withTimeout(promise, ms, what) {
  if (!ms) return promise;
  let timer;
  return Promise.race([
    promise,
    new Promise((_, no) => { timer = setTimeout(() => no(new Error(`${what} 超时（${ms / 1000} 秒无响应）`)), ms); }),
  ]).finally(() => clearTimeout(timer));
}

// The sidebar and table-view entries both inject their bundled SDK.
export function embeddedBitable() {
  return globalThis.__osbornBitable || null;
}
export async function loadBitable() {
  const injected = embeddedBitable();
  if (!injected) throw new Error("请在多维表格插件中打开工作台");
  return injected;
}

// CLI installs may choose another timezone. Older instances and viewers
// without settings access keep the original workbench default.
async function instanceTimezone(base, tables) {
  const settings = tables.find((t) => t.name === "实例设置");
  if (!settings) return DEFAULT_TIMEZONE;
  const table = await base.getTableById(settings.id);
  const ids = new Map((await table.getFieldMetaList()).map((f) => [f.name, f.id]));
  const { records } = await table.getRecords({ pageSize: 200 });
  const row = records.find((r) => readText(r.fields?.[ids.get("key")]) === "timezone");
  const zone = readText(row?.fields?.[ids.get("value")]).trim();
  if (!zone) return DEFAULT_TIMEZONE;
  return new Intl.DateTimeFormat("en-US", { timeZone: zone }).resolvedOptions().timeZone;
}

export function createBaseSdkPort(base, { tz, faults: initialFaults, callTimeoutMs = 0, onStep } = {}) {
  const faults = { loseNextResponse: false, failNextBeforeCommit: false, ...initialFaults };
  let schema = null;
  // Each schema call is timed on its own and reported, so a hang names its call.
  async function step(what, fn) {
    const t0 = Date.now();
    try {
      const v = await withTimeout(fn(), callTimeoutMs, what);
      onStep?.({ what, ok: true, ms: Date.now() - t0 });
      return v;
    } catch (err) {
      onStep?.({ what, ok: false, ms: Date.now() - t0, error: err?.message || String(err) });
      throw err;
    }
  }

  // Uses getTableMetaList (verified in the in-plugin probe) and resolves tables by id.
  async function loadSchema() {
    if (schema) return schema;
    const list = await step("读取表列表 getTableMetaList", () => base.getTableMetaList());
    if (!tz) {
      tz = await withTimeout(instanceTimezone(base, list), callTimeoutMs, "读取实例时区").catch(() => DEFAULT_TIMEZONE);
    }
    const out = {};
    for (const [key, name] of Object.entries(TABLES)) {
      const meta = list.find((t) => t.name === name);
      if (!meta && ["stakeholders", "reviews", "series", "audit"].includes(key)) continue; // F0
      if (!meta) throw new Error(`Base 中缺少数据表：${name}（现有：${list.map((t) => t.name).join("、")}）`);
      const table = await step(`打开表 ${name} getTableById`, () => base.getTableById(meta.id));
      const metas = await step(`读取字段 ${name} getFieldMetaList`, () => table.getFieldMetaList());
      out[key] = { table, id: meta.id, fields: new Map(metas.map((m) => [m.name, m])) };
    }
    return (schema = out);
  }

  async function scan(key) {
    const s = await loadSchema();
    const { table, fields } = s[key];
    const byId = new Map([...fields.values()].map((m) => [m.id, m.name]));
    const rows = [];
    const seenTokens = new Set();
    let pageToken;
    while (true) {
      const res = await table.getRecords({ pageSize: 200, pageToken });
      for (const r of res.records) {
        const named = {};
        for (const [fid, v] of Object.entries(r.fields || {})) if (byId.has(fid)) named[byId.get(fid)] = v;
        rows.push({ recordId: r.recordId, cells: named });
      }
      if (!res.hasMore) return rows;
      pageToken = res.pageToken;
      if (!pageToken || seenTokens.has(pageToken)) throw new Error(`${TABLES[key]}未读完，请重试。`);
      seenTokens.add(pageToken);
    }
  }

  function encode(key, values) {
    const { fields } = schema[key];
    const out = {};
    for (const [name, v] of Object.entries(values)) {
      const meta = fields.get(name);
      if (!meta) throw new Error(`field missing in Base: ${TABLES[key]}.${name}`);
      out[meta.id] = v;
    }
    return { fields: out };
  }

  function selectValue(key, name, text) {
    const opt = (schema[key].fields.get(name)?.property?.options || []).find((o) => o.name === text);
    if (!opt) throw new Error(`select option missing: ${TABLES[key]}.${name}=${text}`);
    return { id: opt.id, text: opt.name };
  }

  const toGoal = ({ recordId, cells: c }) => ({
    id: recordId,
    businessId: readText(c.business_id),
    title: readText(c.title),
    ownerId: readUsers(c.accountable_owner)[0]?.id ?? null,
    assigneeIds: readUsers(c.assignees).map((u) => u.id),
    projectId: readLinkIds(c.project)[0] ?? null,
    visibility: readSelect(c.visibility) || "project",
    status: readSelect(c.status) || "not_started",
    bucket: readSelect(c.bucket) || "inbox",
    lastShiftDate: readDate(c.last_shift_date, tz),
    firstCompletedAt: readTimestamp(c.first_completed_at),
    completedAt: readTimestamp(c.completed_at),
    dueDate: readDate(c.due_date, tz),
    archived: c.archived === true,
    importanceManual: readNumber(c.importance_manual) ?? undefined,
    urgencyManual: readNumber(c.urgency_manual) ?? undefined,
    revision: readNumber(c.revision) ?? 1,
  });
  const toProject = ({ recordId, cells: c }) => projectRecord({
    id: recordId,
    businessId: readText(c.business_id),
    title: readText(c.title),
    ownerId: readUsers(c.owner)[0]?.id ?? null,
    lifecycle: readSelect(c.lifecycle),
    attentionState: readSelect(c.attention_state),
    outcomeText: readText(c.outcome_text),
    dueDate: readTimestamp(c.due_date),
    importanceManual: readNumber(c.importance_manual),
    urgencyManual: readNumber(c.urgency_manual),
    importanceReason: readText(c.importance_reason),
    urgencyReason: readText(c.urgency_reason),
    nextReview: readTimestamp(c.next_review),
    reviewCadenceDays: readNumber(c.review_cadence_days),
    pinnedQuadrant: readSelect(c.pinned_quadrant),
    pinnedTier: readSelect(c.pinned_tier),
    pinReason: readText(c.pin_reason),
    revision: readNumber(c.revision),
  }, tz);
  const toStakeholder = ({ recordId, cells: c }) => stakeholderRecord({
    id: recordId,
    businessId: readText(c.business_id),
    label: readText(c.label),
    projectId: readLinkIds(c.project)[0] ?? null,
    influence: readNumber(c.influence),
    sentiment: readSelect(c.sentiment),
    nextTouchpoint: readTimestamp(c.next_touchpoint),
  }, tz);

  function priorityValues(p) {
    const values = {};
    if ("importanceManual" in p) values.importance_manual = p.importanceManual;
    if ("urgencyManual" in p) values.urgency_manual = p.urgencyManual;
    return values;
  }

  const writeDate = (date) => date ? wallToInstant(`${date}T00:00`, tz) : null;
  function goalValues(p) {
    const values = priorityValues(p);
    if ("status" in p) values.status = selectValue("goals", "status", p.status);
    if ("firstCompletedAt" in p) values.first_completed_at = p.firstCompletedAt;
    if ("completedAt" in p) values.completed_at = p.completedAt;
    if ("bucket" in p) values.bucket = selectValue("goals", "bucket", p.bucket);
    if ("lastShiftDate" in p) values.last_shift_date = writeDate(p.lastShiftDate);
    return values;
  }

  function projectValues(p) {
    const values = priorityValues(p);
    const names = {
      title: "title", outcomeText: "outcome_text", importanceReason: "importance_reason",
      urgencyReason: "urgency_reason", pinReason: "pin_reason",
    };
    for (const [key, name] of Object.entries(names)) {
      if (key in p) values[name] = writeText(p[key]);
    }
    const selects = { lifecycle: "lifecycle", attentionState: "attention_state", pinnedQuadrant: "pinned_quadrant", pinnedTier: "pinned_tier" };
    for (const [key, name] of Object.entries(selects)) {
      if (key in p) values[name] = p[key] ? selectValue("projects", name, p[key]) : null;
    }
    if ("reviewCadenceDays" in p) values.review_cadence_days = p.reviewCadenceDays;
    if ("dueDate" in p) values.due_date = writeDate(p.dueDate);
    if ("nextReview" in p) values.next_review = writeDate(p.nextReview);
    return values;
  }

  const listProjects = async () => uniqueByBusinessId((await scan("projects")).map(toProject));
  async function listStakeholders() {
    if (!(await loadSchema()).stakeholders) return [];
    return uniqueByBusinessId((await scan("stakeholders")).map(toStakeholder));
  }
  // Resolve display names from already-read cells, without a lookup per review.
  const memberLabels = new Map();
  const reviewerNames = new Map();
  async function listReviews() {
    if (!(await loadSchema()).reviews) return [];
    const rows = await scan("reviews");
    reviewerNames.clear();
    return uniqueByBusinessId(rows.map(({ recordId, cells: c }) => {
      const reviewer = readUsers(c.reviewer)[0];
      if (reviewer?.name) reviewerNames.set(reviewer.id, reviewer.name);
      return reviewRecord({
        id: recordId, businessId: readText(c.business_id), projectId: readLinkIds(c.project)[0],
        conclusion: readText(c.conclusion), reviewedAt: readTimestamp(c.reviewed_at),
        reviewerId: reviewer?.id, nextReview: readTimestamp(c.next_review),
      }, tz);
    }));
  }
  const toSeries = ({ recordId, cells: c }) => seriesRecord({
    id: recordId, seriesId: readText(c.series_id), generation: readNumber(c.generation),
    title: readText(c.title), goalId: readLinkIds(c.goal)[0], ownerId: readUsers(c.owner)[0]?.id,
    frequency: readSelect(c.frequency), timezone: readText(c.timezone) || tz, startLocal: readText(c.start_local),
    allDay: c.all_day === true, durationMinutes: readNumber(c.duration_minutes), allDaySpanDays: readNumber(c.all_day_span_days),
    endMode: readSelect(c.end_mode), until: readDate(c.until, tz), retiredFrom: readDate(c.retired_from, tz),
    supersedes: readText(c.supersedes), generatedUntil: readDate(c.generated_until, tz), revision: readNumber(c.revision),
    operationKey: readText(c.operation_key), lastOperationKey: readText(c.last_operation_key),
  });
  async function listSeries() {
    if (!(await loadSchema()).series) return [];
    return uniqueSeries((await scan("series")).map(toSeries));
  }
  function seriesValues(p) {
    const values = {};
    if ("title" in p) values.title = writeText(p.title);
    if ("goalId" in p) values.goal = p.goalId ? writeLink(schema.goals.id, [p.goalId]) : null;
    if ("ownerId" in p) values.owner = [{ id: p.ownerId }];
    if ("frequency" in p) values.frequency = selectValue("series", "frequency", p.frequency);
    if ("timezone" in p) values.timezone = writeText(p.timezone);
    if ("startLocal" in p) values.start_local = writeText(p.startLocal);
    if ("allDay" in p) values.all_day = Boolean(p.allDay);
    if ("durationMinutes" in p) values.duration_minutes = p.durationMinutes;
    if ("allDaySpanDays" in p) values.all_day_span_days = p.allDaySpanDays;
    if ("endMode" in p) values.end_mode = selectValue("series", "end_mode", p.endMode);
    if ("until" in p) values.until = writeDate(p.until);
    if ("retiredFrom" in p) values.retired_from = writeDate(p.retiredFrom);
    if ("supersedes" in p) values.supersedes = writeText(p.supersedes);
    if ("generatedUntil" in p) values.generated_until = writeDate(p.generatedUntil);
    return values;
  }
  function recurrenceValues(p) {
    const values = {};
    if ("allDayStart" in p) values.all_day_start = writeDate(p.allDayStart);
    if ("allDayEnd" in p) values.all_day_end = writeDate(p.allDayEnd);
    if ("seriesId" in p) values.series = p.seriesId ? writeLink(schema.series.id, [p.seriesId]) : null;
    if ("occurrenceKey" in p) values.occurrence_key = writeText(p.occurrenceKey);
    if ("recurrenceException" in p) {
      values.recurrence_exception = p.recurrenceException ? selectValue("timeBlocks", "recurrence_exception", p.recurrenceException) : null;
    }
    return values;
  }
  const toBlock = ({ recordId, cells: c }) => withBlockTimes({
    id: recordId,
    businessId: readText(c.business_id),
    title: readText(c.title),
    goalId: readLinkIds(c.goal)[0] ?? null,
    ownerId: readUsers(c.owner)[0]?.id ?? null,
    owner: readUsers(c.owner)[0] ?? null,
    startMs: readTimestamp(c.start_at),
    endMs: readTimestamp(c.end_at),
    allDay: c.all_day === true,
    ...(c.all_day === true && { allDayStart: readDate(c.all_day_start, tz), allDayEnd: readDate(c.all_day_end, tz) }),
    timezone: readText(c.timezone) || tz,
    state: readSelect(c.state) || "planned",
    seriesId: readLinkIds(c.series)[0] ?? null,
    occurrenceKey: readText(c.occurrence_key),
    recurrenceException: readSelect(c.recurrence_exception),
    source: readSelect(c.source),
    operationKey: readText(c.operation_key),
    lastOperationKey: readText(c.last_operation_key),
    revision: readNumber(c.revision) ?? 1,
  }, tz);

  async function readBlock(id) {
    const { timeBlocks: { table, fields } } = await loadSchema();
    let row;
    if (table.getRecordById) {
      const record = await table.getRecordById(id);
      if (record) {
        const cells = {};
        for (const [name, meta] of fields) cells[name] = record.fields[meta.id];
        row = { recordId: id, cells };
      }
    } else {
      row = (await scan("timeBlocks")).find((r) => r.recordId === id);
    }
    if (!row) return {};
    return { block: toBlock(row), intent: readText(row.cells.edit_intent), lease: readText(row.cells.edit_lease) };
  }

  function blockValues(p) {
    const values = recurrenceValues(p);
    if ("startMs" in p) values.start_at = p.startMs;
    if ("endMs" in p) values.end_at = p.endMs;
    if ("state" in p) values.state = selectValue("timeBlocks", "state", p.state);
    if ("title" in p) values.title = writeText(p.title);
    if ("revision" in p) values.revision = p.revision;
    for (const key of ["last_operation_key", "edit_intent", "edit_lease"]) {
      if (key in p) values[key] = p[key] == null ? null : writeText(p[key]);
    }
    return values;
  }

  /** All blocks with duplicates (same operation_key) collapsed to the canonical row. */
  async function blocks() {
    const all = (await scan("timeBlocks")).map(toBlock).filter((b) => Number.isFinite(b.startMs) && Number.isFinite(b.endMs));
    const canon = canonicalByOperation(all.filter((b) => b.operationKey));
    return all.filter((b) => !b.operationKey || canon.get(b.operationKey) === b);
  }
  const blocksByOperation = async (key) => (await scan("timeBlocks")).map(toBlock).filter((b) => b.operationKey === key);

  function maybeFailBeforeCommit() {
    if (faults.failNextBeforeCommit) {
      faults.failNextBeforeCommit = false;
      throw new OutcomeUnknownError("request failed before commit");
    }
  }
  function maybeLoseResponse(result) {
    if (faults.loseNextResponse) {
      faults.loseNextResponse = false;
      throw new OutcomeUnknownError("response lost after commit");
    }
    return result;
  }
  // A thrown SDK call may or may not have been applied.
  async function sdkWrite(fn) {
    try { return await fn(); } catch (err) { throw new OutcomeUnknownError(`sdk write failed: ${err?.message || err}`); }
  }

  async function insertOnce(table, kind, byKey, values) {
    maybeFailBeforeCommit();
    const existing = await byKey();
    if (existing) return maybeLoseResponse({ created: false, [kind]: existing });
    const data = encode(table, Object.fromEntries(Object.entries(values()).filter(([, v]) => v != null)));
    const id = await sdkWrite(() => schema[table].table.addRecord(data));
    const record = await sdkWrite(byKey);
    if (!record) throw new OutcomeUnknownError(`created ${kind} not found on read-back`);
    return maybeLoseResponse({ created: record.id === id, [kind]: record });
  }

  function createOnce(table, kind, list, businessId, values) {
    const byKey = async () => (await list()).find((r) => r.businessId === businessId);
    return insertOnce(table, kind, byKey, () => ({ ...values(), business_id: writeText(businessId) }));
  }

  // Check the last key before the revision so a lost response can be retried.
  function revisionWriter(table, kind, decode, patchValues, snapshotChanged) {
    return async (operationKey, id, expectedRevision, patch, expected) => {
      maybeFailBeforeCommit();
      const read = async () => (await scan(table)).find((r) => r.recordId === id);
      const row = await read();
      if (!row) throw new Error(`${kind} not found: ${id}`);
      const current = decode(row);
      if (readText(row.cells.last_operation_key) === operationKey) return maybeLoseResponse({ duplicate: true, [kind]: current });
      if (current.revision !== expectedRevision || snapshotChanged?.(current, expected)) return { conflict: true, [kind]: current };
      const data = encode(table, {
        ...patchValues(patch), revision: current.revision + 1, last_operation_key: writeText(operationKey),
      });
      await sdkWrite(() => schema[table].table.setRecord(id, data));
      const after = await sdkWrite(read);
      const updated = after && decode(after);
      if (!updated || readText(after.cells.last_operation_key) !== operationKey || updated.revision !== current.revision + 1) {
        return { conflict: true, [kind]: updated };
      }
      return maybeLoseResponse({ duplicate: false, [kind]: updated });
    };
  }

  return {
    kind: "base-sdk",
    get timezone() { return tz || DEFAULT_TIMEZONE; },
    capabilities: CAPABILITIES,
    faults,
    loadSchema,

    /**
     * Resolve the viewing user against the members table. F0 has no project
     * membership table, so projectIds are the projects the user owns.
     */
    async resolveActor(userId) {
      const members = await scan("members");
      memberLabels.clear();
      for (const { cells } of members) {
        const account = readUsers(cells.account)[0];
        if (account) memberLabels.set(account.id, readText(cells.display_label) || account.name);
      }
      const row = members.find((m) => readUsers(m.cells.account).some((u) => u.id === userId));
      if (!row) return { userId, role: "guest", label: "未加入（只读）", registered: false, canJoin: true };
      if (row.cells.active === false) return { userId, role: "guest", label: "成员已停用（只读）", registered: false, canJoin: false };
      const account = readUsers(row.cells.account).find((u) => u.id === userId);
      const projects = (await scan("projects")).map(toProject);
      const own = projects.filter((p) => p.ownerId === userId).map((p) => p.id);
      return {
        userId, account, registered: true,
        label: readText(row.cells.display_label) || account.name || "我",
        role: readSelect(row.cells.product_role) || "member",
        projectIds: own, adminProjectIds: own,
      };
    },

    async getGoal(id) { return (await scan("goals")).map(toGoal).find((g) => g.id === id); },
    async getProject(id) { return (await scan("projects")).map(toProject).find((p) => p.id === id); },
    listProjects,
    listStakeholders,
    listReviews,
    reviewerLabel(userId) { return memberLabels.get(userId) || reviewerNames.get(userId); },
    async createReviewOnce(operationKey, row) {
      return createOnce("reviews", "review", listReviews, `r:${operationKey}`, () => ({
        conclusion: writeText(row.conclusion), project: writeLink(schema.projects.id, [row.projectId]),
        reviewed_at: row.reviewedAt, reviewer: row.reviewerId ? [{ id: row.reviewerId }] : null,
        next_review: writeDate(row.nextReview),
      }));
    },
    async createProjectOnce(operationKey, row) {
      return createOnce("projects", "project", listProjects, `p:${operationKey}`, () => ({
        ...projectValues(projectRecord(row, tz)), owner: [{ id: row.ownerId }], revision: 1,
      }));
    },
    async createStakeholderOnce(operationKey, row) {
      return createOnce("stakeholders", "stakeholder", listStakeholders, `s:${operationKey}`, () => {
        const s = stakeholderRecord(row, tz);
        return {
          label: writeText(s.label), project: writeLink(schema.projects.id, [s.projectId]),
          influence: s.influence, sentiment: s.sentiment ? selectValue("stakeholders", "sentiment", s.sentiment) : null,
          next_touchpoint: writeDate(s.nextTouchpoint),
        };
      });
    },
    updateProjectIfRevision: revisionWriter("projects", "project", toProject, projectValues),
    updateGoalIfRevision: revisionWriter("goals", "goal", toGoal, goalValues, goalSnapshotChanged),
    // Append only. Never scan other users' audit events or copy titles into this table.
    async appendAudit({ operationKey, entity, businessId, action, at }) {
      const { audit } = await loadSchema();
      if (!audit) throw new Error("Missing audit table");
      await sdkWrite(() => audit.table.addRecord(encode("audit", {
        operation_key: writeText(operationKey), entity: writeText(entity),
        business_id: writeText(businessId), action: writeText(action), at,
        actor_type: selectValue("audit", "actor_type", "human"),
        result: selectValue("audit", "result", "committed"), rule_version: writeText("goal-completion@1"),
      })));
    },
    async listGoals() { return (await scan("goals")).map(toGoal); },
    async getTimeBlock(id) { return (await readBlock(id)).block; },
    async listTimeBlocks({ fromMs = -Infinity, toMs = Infinity, allStored = false } = {}) {
      if (allStored) return (await scan("timeBlocks")).map(toBlock);
      return (await blocks()).filter((b) => b.endMs > fromMs && b.startMs < toMs);
    },
    listSeries,
    async createSeriesOnce(operationKey, row) {
      const byKey = async () => findSeries(await listSeries(), operationKey, row);
      return insertOnce("series", "series", byKey, () => ({
        ...seriesValues(row), series_id: writeText(row.seriesId), generation: row.generation ?? 1,
        operation_key: writeText(operationKey), revision: 1,
      }));
    },
    updateSeriesIfRevision: revisionWriter("series", "series", toSeries, seriesValues),

    /** Raw rows for one operation key, duplicates included (diagnostics only). */
    rowsForOperation: blocksByOperation,

    async findOperation(operationKey) {
      const rows = (await scan("timeBlocks")).map(toBlock);
      const created = canonicalByOperation(rows.filter((b) => b.operationKey === operationKey)).get(operationKey);
      const updated = rows.find((b) => b.lastOperationKey === operationKey);
      const block = created || updated;
      if (block) return { block };
      const goal = (await scan("goals")).find((r) => readText(r.cells.last_operation_key) === operationKey);
      if (goal) return { goal: toGoal(goal) };
      const series = (await listSeries()).find((s) => s.operationKey === operationKey || s.lastOperationKey === operationKey);
      if (series) return { series };
      const review = (await listReviews()).find((r) => r.businessId === `r:${operationKey}`);
      if (review) return { review };
      const projects = await scan("projects");
      const update = projects.find((r) => readText(r.cells.last_operation_key) === operationKey);
      if (update) return { project: toProject(update) };
      const project = uniqueByBusinessId(projects.map(toProject)).find((p) => p.businessId === `p:${operationKey}`);
      if (project) return { project };
      const stakeholder = (await listStakeholders()).find((s) => s.businessId === `s:${operationKey}`);
      return stakeholder ? { stakeholder } : null;
    },

    async createTimeBlockOnce(operationKey, row) {
      maybeFailBeforeCommit();
      await loadSchema();
      const existing = canonicalByOperation(await blocksByOperation(operationKey)).get(operationKey);
      if (existing) return maybeLoseResponse({ created: false, block: existing });
      const owner = row.owner || { id: row.ownerId };
      const firstDay = row.allDay && (row.allDayStart ?? row.date);
      const times = firstDay
        ? { all_day_start: writeDate(firstDay), all_day_end: writeDate(row.allDayEnd ?? row.endDate ?? firstDay) }
        : { start_at: row.startMs, end_at: row.endMs };
      const values = {
        ...recurrenceValues(row),
        ...times,
        title: writeText(row.title),
        business_id: writeText(`tb:${operationKey}`),
        owner: [owner],
        all_day: Boolean(row.allDay),
        timezone: writeText(row.timezone || tz),
        state: selectValue("timeBlocks", "state", row.state || "planned"),
        operation_key: writeText(operationKey),
        revision: 1,
      };
      if (row.goalId) values.goal = writeLink(schema.goals.id, [row.goalId]);
      if (row.source && schema.timeBlocks.fields.get("source")?.property?.options?.some((o) => o.name === row.source)) {
        values.source = selectValue("timeBlocks", "source", row.source);
      }
      const recordId = await sdkWrite(() => schema.timeBlocks.table.addRecord(encode("timeBlocks", values)));
      // Read back: another client may have inserted the same key concurrently.
      const canon = canonicalByOperation(await sdkWrite(() => blocksByOperation(operationKey))).get(operationKey);
      if (!canon) throw new OutcomeUnknownError("created record not found on read-back");
      const created = canon.id === recordId;
      if (!created) {
        const cancelled = encode("timeBlocks", { state: selectValue("timeBlocks", "state", "cancelled") });
        await sdkWrite(() => schema.timeBlocks.table.setRecord(recordId, cancelled));
      }
      return maybeLoseResponse({ created, block: canon });
    },

    // ---- members (self-service join) ----
    async countActiveAdmins() {
      return (await scan("members")).filter((m) => m.cells.active !== false && readSelect(m.cells.product_role) === "admin" && readUsers(m.cells.account).length).length;
    },

    /** One member row per user (business_id m:<userId>); re-reads after writing. */
    async addMemberOnce(userId, role) {
      maybeFailBeforeCommit();
      await loadSchema();
      const businessId = `m:${userId}`;
      const mine = async () => (await scan("members")).filter((m) => readText(m.cells.business_id) === businessId || readUsers(m.cells.account).some((u) => u.id === userId))
        .sort((a, b) => (a.recordId < b.recordId ? -1 : a.recordId > b.recordId ? 1 : 0))[0];
      const existing = await mine();
      if (existing) return { created: false, recordId: existing.recordId };
      const recordId = await sdkWrite(() => schema.members.table.addRecord(encode("members", {
        display_label: writeText(""), // the workbench falls back to the account name
        business_id: writeText(businessId),
        account: [{ id: userId }],
        product_role: selectValue("members", "product_role", role),
        active: true,
      })));
      const row = await mine();
      if (!row) throw new OutcomeUnknownError("member row not found on read-back");
      // Use the account's display name once the Base has resolved it.
      const name = readUsers(row.cells.account)[0]?.name;
      if (name && row.recordId === recordId) {
        await sdkWrite(() => schema.members.table.setRecord(recordId, encode("members", { display_label: writeText(name) })));
      }
      return { created: row.recordId === recordId, recordId: row.recordId };
    },

    // Same idempotency scheme as time blocks: business_id carries the key,
    // re-read after writing, lowest record id wins if two clients raced.
    async createGoalOnce(operationKey, row) {
      maybeFailBeforeCommit();
      await loadSchema();
      const businessId = `g:${operationKey}`;
      const byKey = async () => (await scan("goals")).map(toGoal).filter((g) => g.businessId === businessId)
        .sort((a, b) => (a.id < b.id ? -1 : a.id > b.id ? 1 : 0))[0];
      const existing = await byKey();
      if (existing) return maybeLoseResponse({ created: false, goal: existing });
      const values = {
        title: writeText(row.title),
        business_id: writeText(businessId),
        accountable_owner: [row.owner?.id ? { id: row.owner.id } : { id: row.ownerId }],
        visibility: selectValue("goals", "visibility", row.visibility || "project"),
        status: selectValue("goals", "status", row.status || "not_started"),
        bucket: selectValue("goals", "bucket", row.bucket || "inbox"),
        last_shift_date: writeDate(row.lastShiftDate ?? wallParts(Date.now(), tz).date),
        archived: false,
        importance_manual: 50,
        urgency_manual: 35,
        revision: 1,
      };
      const recordId = await sdkWrite(() => schema.goals.table.addRecord(encode("goals", values)));
      const canon = await byKey();
      if (!canon) throw new OutcomeUnknownError("created goal not found on read-back");
      return maybeLoseResponse({ created: canon.id === recordId, goal: canon });
    },

    // `expected` catches edits made directly in the table, which keep revision.
    async updateTimeBlockIfRevision(operationKey, id, expectedRevision, patch, expected) {
      maybeFailBeforeCommit();
      const { timeBlocks: { table, fields, id: tableId } } = await loadSchema();
      const coordinated = fields.has("edit_intent") && fields.has("edit_lease");
      const run = () => editBlock({
        coordinated,
        read: () => sdkWrite(() => readBlock(id)),
        write: (values) => sdkWrite(() => table.setRecord(id, encode("timeBlocks", blockValues(values)))),
      }, { expectedRevision, expected, operationKey, patch });
      const result = coordinated ? await run() : await legacyEdit(tableId, id, run, () => readBlock(id));
      return result.conflict ? result : maybeLoseResponse(result);
    },
  };
}

// Older tables cannot publish a lease. Reject overlapping edits in this page
// and, where supported, other tabs sharing its origin and storage partition.
const editing = new Set();
async function legacyEdit(tableId, id, run, read) {
  const name = `osborn-pa:block:${tableId}:${id}`;
  const busy = async () => ({ conflict: true, reason: "block_busy", block: (await read()).block });
  if (editing.has(name)) return busy();
  editing.add(name);
  try {
    const locks = globalThis.navigator?.locks;
    if (!locks) return await run();
    return await locks.request(name, { ifAvailable: true }, (lock) => lock ? run() : busy());
  } finally { editing.delete(name); }
}
