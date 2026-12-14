export const BUCKET_LABELS = { inbox: "Inbox", today: "今日", tomorrow: "明日", this_week: "本周", next_week: "下周", this_month: "本月", next_month: "下月", this_year: "今年", lifetime: "长期" };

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
  const privacy = goal.visibility === "private" ? " · 私有" : "";
  meta.append(tier, ` 分 ${goal.score} · ${bucketLabel(goal.bucket)}${privacy}`);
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
