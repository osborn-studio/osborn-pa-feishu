import { accessHint } from "./capabilities.js";

export const BUCKET_LABELS = { done: "已完成", inbox: "收件箱", today: "今日", tomorrow: "明日", this_week: "本周", next_week: "下周", this_month: "本月", next_month: "下月", this_year: "今年", lifetime: "长期" };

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

export function appendGoalActions(document, card, goal, onAction) {
  const button = (label, action) => {
    const el = document.createElement("button");
    el.type = "button";
    el.textContent = label;
    el.onclick = async () => {
      if (el.disabled) return;
      el.disabled = true;
      try { await onAction(action); }
      finally { el.disabled = false; }
    };
    card.append(el);
  };
  if (goal.status === "done") button("重开", "reopen");
  else {
    if (goal.bucket !== "today") button("移到今日", "today");
    button("完成目标", "complete");
  }
}

export function confirmGoal(document, dialog, goal, count, fromBlock, onConfirm) {
  const heading = document.createElement("h3");
  heading.id = "goalHeading";
  heading.textContent = fromBlock ? "安排已全部完成，也完成目标吗？" : "确认完成目标？";
  const detail = document.createElement("p");
  detail.textContent = `「${goal.title}」` + (count
    ? `还有 ${count} 段安排，将一并标为完成，包括未来的安排。重开目标时这些安排仍保持完成。`
    : "将移出待排列表。可以在目标看板的「已完成」中重开。");
  const menu = document.createElement("menu");
  const cancel = document.createElement("button");
  cancel.textContent = fromBlock ? "暂不完成" : "取消";
  cancel.onclick = () => dialog.close();
  const ok = document.createElement("button");
  ok.value = "ok";
  ok.textContent = "确认完成";
  ok.onclick = () => {
    if (ok.disabled) return;
    ok.disabled = true;
    dialog.close();
    return onConfirm();
  };
  menu.append(cancel, ok);
  dialog.replaceChildren(heading, detail, menu);
  dialog.showModal();
}
