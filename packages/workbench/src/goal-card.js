import { accessHint } from "./capabilities.js";

export const BUCKET_LABELS = { inbox: "收件箱", today: "今日", tomorrow: "明日", this_week: "本周", next_week: "下周", this_month: "本月", next_month: "下月", this_year: "今年", lifetime: "长期" };

export function markGoalReadOnly(document, card, viewer) {
  const chip = document.createElement("span");
  chip.className = "readOnly";
  chip.textContent = "只读";
  chip.title = accessHint(viewer, "board") || "工作台仅允许目标负责人、执行人和有管理权限的人安排或调整目标";
  chip.setAttribute("aria-label", `只读，${chip.title}`);
  card.title = chip.title;
  card.append(chip);
}

function bucketLabel(bucket) {
  return Object.hasOwn(BUCKET_LABELS, bucket) ? BUCKET_LABELS[bucket] : bucket;
}

export function createGoalDetails(document, goal) {
  const details = document.createElement("div");
  const title = document.createElement("div");
  title.className = "title";
  title.textContent = goal.title;

  const meta = document.createElement("div");
  meta.className = "meta";
  const tier = document.createElement("span");
  tier.className = "tier";
  tier.textContent = goal.tier;
  const displayHint = goal.visibility === "private" ? " · 工作台限制展示，源表权限不变" : "";
  meta.append(tier, ` 分 ${goal.score} · ${bucketLabel(goal.bucket)}${displayHint}`);
  details.append(title, meta);
  return details;
}

export function createBucketSection(document, bucket) {
  const section = document.createElement("div");
  section.className = "bucket";
  const heading = document.createElement("h4");
  heading.textContent = bucketLabel(bucket);
  section.append(heading);
  return section;
}
