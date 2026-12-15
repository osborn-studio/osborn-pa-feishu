// Both ports expose the same defaults, including older rows with empty cells.
import { addDays, toLocalDate } from "./time.js";

// Keep unkeyed legacy rows. When two SDK clients race, the lowest id wins.
export function uniqueByBusinessId(rows) {
  const first = new Map();
  for (const row of rows) {
    if (!row.businessId) continue;
    const current = first.get(row.businessId);
    if (!current || row.id < current.id) first.set(row.businessId, row);
  }
  return rows.filter((row) => !row.businessId || first.get(row.businessId) === row);
}

export function projectRecord(p, tz) {
  return {
    id: p.id, businessId: p.businessId ?? "", title: p.title ?? "", ownerId: p.ownerId ?? null,
    lifecycle: p.lifecycle ?? "not_started", attentionState: p.attentionState ?? "active",
    outcomeText: p.outcomeText ?? "", dueDate: toLocalDate(p.dueDate, tz),
    importanceManual: p.importanceManual ?? 50, urgencyManual: p.urgencyManual ?? 35,
    importanceReason: p.importanceReason ?? "", urgencyReason: p.urgencyReason ?? "",
    nextReview: toLocalDate(p.nextReview, tz), reviewCadenceDays: p.reviewCadenceDays ?? null,
    pinnedQuadrant: p.pinnedQuadrant ?? null, pinnedTier: p.pinnedTier ?? null,
    pinReason: p.pinReason ?? "", revision: p.revision ?? 1,
  };
}

export function stakeholderRecord(s, tz) {
  return {
    id: s.id, businessId: s.businessId ?? "", label: s.label ?? "", projectId: s.projectId ?? null,
    // Only an explicit neutral selection adds six points of heat.
    influence: s.influence ?? 40, sentiment: s.sentiment ?? null,
    nextTouchpoint: toLocalDate(s.nextTouchpoint, tz),
  };
}

export function reviewRecord(r, tz) {
  return {
    id: r.id, businessId: r.businessId ?? "", projectId: r.projectId ?? null,
    conclusion: r.conclusion ?? "", reviewedAt: r.reviewedAt ?? null,
    reviewerId: r.reviewerId ?? null, nextReview: toLocalDate(r.nextReview, tz),
  };
}

export function nextReviewFromCadence(project, date) {
  const days = project.reviewCadenceDays;
  return Number.isInteger(days) && days >= 1 && days <= 365 ? addDays(date, days) : null;
}

// Newest first. Use the same stable id ordering on every client for ties.
export function compareReviews(a, b) {
  return b.reviewedAt - a.reviewedAt || (a.id < b.id ? -1 : a.id > b.id ? 1 : 0);
}

export function latestReview(project, reviews) {
  let latest = null;
  for (const r of reviews) {
    if (r.projectId !== project.id || !Number.isFinite(r.reviewedAt)) continue;
    if (!latest || compareReviews(r, latest) < 0) latest = r;
  }
  return latest;
}

// A review survives a project write conflict. Only the most recent review
// can advance the date, and a later date on the project still wins.
export function effectiveNextReview(project, reviews) {
  const date = latestReview(project, reviews)?.nextReview;
  return date && (!project.nextReview || date > project.nextReview) ? date : project.nextReview ?? null;
}
