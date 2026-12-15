// Synthetic demo data only. Names are fictional; no real people or records.
import { addDays, wallToInstant } from "../../rules/src/time.js";
import { slotToRange } from "./slots.js";

export const ACTORS = Object.freeze({
  alice: { userId: "u_alice", label: "林晓（成员）", role: "member", projectIds: ["p_launch", "p_ops", "p_library", "p_support"] },
  bob: { userId: "u_bob", label: "周航（成员）", role: "member", projectIds: ["p_launch"] },
  lead: { userId: "u_lead", label: "陈一（项目负责人）", role: "project_admin", projectIds: ["p_launch", "p_ops"], adminProjectIds: ["p_launch"] },
  guest: { userId: "u_guest", label: "访客", role: "guest" },
  admin: { userId: "u_admin", label: "实例管理员", role: "admin" },
});

// Older previews saved only project ids and titles. Fill in the synthetic
// details once without resetting goals, calendar edits or operation keys.
export function upgradePreview(saved, seed) {
  if (!saved) return saved;
  if (!saved.stakeholders) {
    const projects = new Map(seed.projects.map((p) => [p.id, p]));
    for (const p of saved.projects || []) projects.set(p.id, { ...projects.get(p.id), ...p });
    saved = { ...saved, projects: [...projects.values()], stakeholders: seed.stakeholders };
  }
  if (saved.reviews) return saved;
  // Demo history must not move a date the viewer has already adjusted.
  const dates = new Map(saved.projects.map((p) => [p.id, p.nextReview]));
  const reviews = seed.reviews.filter((r) => dates.has(r.projectId)).map((r) => ({ ...r, nextReview: dates.get(r.projectId) }));
  return { ...saved, reviews };
}

export function buildSeed(monday, tz, today = monday) {
  const day = (offset) => addDays(monday, offset);
  const review = (id, projectId, reviewerId, daysAgo, conclusion, nextReview) => ({
    id, businessId: `r:${id}`, projectId, reviewerId, conclusion, nextReview,
    reviewedAt: wallToInstant(`${addDays(today, -daysAgo)}T10:00`, tz),
  });
  const launchReview = addDays(today, -2);
  const opsReview = addDays(today, 4);
  const goal = (id, title, extra) => ({
    id, title, ownerId: "u_alice", visibility: "project", bucket: "this_week", lastShiftDate: today,
    importanceManual: 50, urgencyManual: 35, sampleKey: "demo-v1", ...extra,
  });
  const block = (id, goalId, title, ownerId, day, slot, minutes = 60) => {
    const { startMs } = slotToRange(addDays(monday, day), slot, tz);
    return { id, goalId, title, ownerId, startMs, endMs: startMs + minutes * 60_000, allDay: false, timezone: tz, state: "planned", operationKey: `seed-${id}`, sampleKey: "demo-v1" };
  };
  return {
    projects: [
      { id: "p_launch", businessId: "p_launch", title: "新品试点", ownerId: "u_alice", lifecycle: "in_progress",
        importanceManual: 88, urgencyManual: 42, importanceReason: "验证首批反馈", dueDate: day(3), nextReview: launchReview, reviewCadenceDays: 7, attentionState: "active" },
      { id: "p_ops", businessId: "p_ops", title: "内部流程改进", ownerId: "u_alice", lifecycle: "in_progress",
        importanceManual: 74, urgencyManual: 18, dueDate: day(21), nextReview: opsReview, reviewCadenceDays: 14, attentionState: "watch" },
      { id: "p_library", businessId: "p_library", title: "培训资料整理", ownerId: "u_alice",
        importanceManual: 37, urgencyManual: 15, dueDate: day(42), nextReview: day(14), attentionState: "parked" },
      { id: "p_support", businessId: "p_support", title: "试用反馈回访", ownerId: "u_bob",
        importanceManual: 46, urgencyManual: 28, dueDate: day(-1), nextReview: today, reviewCadenceDays: 7, attentionState: "active",
        pinnedTier: "P1", pinReason: "本周集中处理反馈" },
    ],
    reviews: [
      review("r1", "p_ops", "u_alice", 10, "审批步骤已合并，接下来统计处理时长。", opsReview),
      review("r2", "p_launch", "u_lead", 9, "保留第一批试点名额。\n下次核对访谈结果。", launchReview),
      review("r3", "p_support", "u_bob", 7, "已整理常见问题，下一轮回访核对解决情况。", today),
    ],
    stakeholders: [
      { id: "s1", businessId: "s1", label: "试点团队", projectId: "p_launch", influence: 90, sentiment: "blocked", nextTouchpoint: day(-1) },
      { id: "s2", businessId: "s2", label: "渠道代表", projectId: "p_launch", influence: 60, sentiment: "supportive", nextTouchpoint: day(8) },
      { id: "s3", businessId: "s3", label: "运营组", projectId: "p_ops", influence: 50, sentiment: "neutral", nextTouchpoint: day(10) },
      { id: "s4", businessId: "s4", label: "体验组", projectId: "p_support", influence: 40, sentiment: "supportive", nextTouchpoint: day(2) },
    ],
    goals: [
      goal("g1", "完成试点方案初稿", { projectId: "p_launch", bucket: "today", importanceManual: 85, urgencyManual: 70 }),
      goal("g2", "约三位种子用户访谈", { projectId: "p_launch", bucket: "this_week", importanceManual: 70, urgencyManual: 45 }),
      goal("g3", "整理周复盘模板", { projectId: "p_ops", bucket: "next_week", importanceManual: 40, urgencyManual: 30 }),
      goal("g4", "个人：读完一本书", { visibility: "private", bucket: "this_month", importanceManual: 60, urgencyManual: 10 }),
      goal("g5", "评审定价假设", { projectId: "p_launch", ownerId: "u_bob", bucket: "today", importanceManual: 75, urgencyManual: 55 }),
      goal("g6", "清理过期任务", { bucket: "inbox", importanceManual: 30, urgencyManual: 60 }),
    ],
    timeBlocks: [
      block("tb_1", "g2", "约三位种子用户访谈", "u_alice", 1, 6, 90),
      block("tb_2", "g5", "评审定价假设", "u_bob", 1, 6, 60),
    ],
    operations: [["seed-tb_1", "tb_1"], ["seed-tb_2", "tb_2"]],
  };
}
