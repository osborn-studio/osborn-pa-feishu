import { accessHint, uiCapabilities } from "./capabilities.js";
import { receiptReason } from "./reasons.js";
import { compareReviews, effectiveNextReview, latestReview, nextReviewFromCadence } from "../../rules/src/project.js";
import { addDays, diffDays, toLocalDate } from "../../rules/src/time.js";

// Both the queue and the project score use the full history, before the
// 20-row display limit. Group once to avoid scanning all rows per project.
export function visibleReviewProjects(projects, reviews, viewer) {
  const groups = new Map();
  for (const r of reviews) {
    if (!groups.has(r.projectId)) groups.set(r.projectId, []);
    groups.get(r.projectId).push(r);
  }
  return projects.flatMap((p) => {
    const access = uiCapabilities(viewer, { project: p });
    if (!access.canReadProject) return [];
    const history = groups.get(p.id) || [];
    return {
      ...p, editable: access.canEditProject,
      lastReview: latestReview(p, history), nextReview: effectiveNextReview(p, history),
    };
  });
}

function element(document, tag, className, text) {
  const el = document.createElement(tag);
  if (className) el.className = className;
  if (text != null) el.textContent = text;
  return el;
}

function recordButton(document, project, onRecord) {
  const button = element(document, "button", "recordReview", "记录复盘");
  button.type = "button";
  button.onclick = () => onRecord(project);
  return button;
}

const upgradeHint = "请在上方升级数据表，再记录复盘。";

export function createProjectReview(document, project, { tz, reviewsAvailable = true, canRecordReviews = true, onRecord }) {
  const row = element(document, "div", "projectReview");
  const last = project.lastReview;
  const summary = last ? `上次复盘 ${toLocalDate(last.reviewedAt, tz)} · ${last.conclusion.split(/[\r\n]/, 1)[0]}` : "还没有复盘记录";
  row.append(element(document, "span", "", reviewsAvailable ? summary : project.editable ? upgradeHint : "复盘功能尚未启用"));
  if (project.editable && reviewsAvailable) {
    if (canRecordReviews && onRecord) row.append(recordButton(document, project, onRecord));
    if (!canRecordReviews) row.append(element(document, "span", "hint", upgradeHint));
  }
  return row;
}

export function createReviewQueue(document, projects, due, today, onRecord) {
  const section = element(document, "section", due ? "reviewDue" : "reviewSoon");
  const heading = element(document, "h2", "", due ? "待复盘" : "即将复盘");
  heading.append(element(document, "span", "reviewCount", projects.length));
  section.append(heading);
  if (!projects.length) {
    section.append(element(document, "p", "hint", due ? "没有待复盘的项目" : "未来 7 天没有复盘安排"));
    return section;
  }
  const list = element(document, "ul", "reviewQueue");
  for (const project of projects) {
    const item = element(document, "li");
    const info = element(document, "div");
    const days = diffDays(today, project.nextReview);
    const when = days < 0 ? `逾期 ${-days} 天` : days === 0 ? "今天" : `${days} 天后`;
    const date = element(document, "div", "reviewDate", project.nextReview);
    date.append(element(document, "span", days < 0 ? "overdue" : "", when));
    info.append(element(document, "strong", "", project.title || "未命名项目"), date);
    item.append(info);
    if (project.editable && onRecord) item.append(recordButton(document, project, onRecord));
    if (!project.editable) item.append(element(document, "span", "readOnly", "只读"));
    list.append(item);
  }
  section.append(list);
  return section;
}

function historySection(document, projects, reviews, tz, reviewerLabel) {
  const section = element(document, "section", "reviewHistory");
  section.append(element(document, "h2", "", "最近复盘"));
  const visible = new Map(projects.map((p) => [p.id, p]));
  const recent = reviews.filter((r) => visible.has(r.projectId) && Number.isFinite(r.reviewedAt))
    .sort(compareReviews).slice(0, 20);
  if (!recent.length) {
    const hidden = reviews.some((r) => !visible.has(r.projectId));
    section.append(element(document, "p", "hint", hidden ? "没有可查看的复盘记录" : "还没有复盘记录"));
    return section;
  }
  const list = element(document, "ol");
  for (const r of recent) {
    const item = element(document, "li");
    const meta = element(document, "div", "reviewMeta");
    const title = visible.get(r.projectId).title || "未命名项目";
    meta.append(element(document, "span", "", toLocalDate(r.reviewedAt, tz)), element(document, "strong", "", title));
    const label = r.reviewerId && reviewerLabel?.(r.reviewerId);
    if (label) meta.append(element(document, "span", "", label));
    item.append(meta, element(document, "p", "reviewConclusion", r.conclusion));
    list.append(item);
  }
  section.append(list);
  return section;
}

export function createReviewView(document, {
  projects, reviews, viewer, today, tz, reviewerLabel, reviewsAvailable = true, canRecordReviews = true, onRecord, onProjects,
}) {
  const view = element(document, "div", "viewSections");
  const hint = accessHint(viewer, "reviews");
  if (hint) view.append(element(document, "p", "hint", hint));
  if (!reviewsAvailable) {
    view.append(element(document, "p", "hint", hint ? "复盘功能尚未启用" : upgradeHint));
    return view;
  }
  const visible = visibleReviewProjects(projects, reviews, viewer);
  if (!visible.length) {
    const empty = element(document, "p", "", projects.length ? "工作台未向你展示这些项目的复盘。" : "还没有项目，请前往项目中心查看。");
    if (onProjects) {
      const go = element(document, "button", "", "打开项目中心");
      go.type = "button";
      go.onclick = onProjects;
      empty.append(go);
    }
    view.append(empty);
    return view;
  }
  if (!canRecordReviews && !hint) view.append(element(document, "p", "hint", upgradeHint));
  const through = addDays(today, 7);
  const queue = visible.filter((p) => p.nextReview && p.nextReview <= through)
    .sort((a, b) => a.nextReview.localeCompare(b.nextReview));
  const record = canRecordReviews ? onRecord : null;
  view.append(
    createReviewQueue(document, queue.filter((p) => p.nextReview <= today), true, today, record),
    createReviewQueue(document, queue.filter((p) => p.nextReview > today), false, today, record),
    historySection(document, visible, reviews, tz, reviewerLabel),
  );
  return view;
}

export function createReviewForm(document, project, { today, onSave, onClose }) {
  const form = element(document, "form", "reviewForm");
  const heading = element(document, "h3", "", `记录复盘「${project.title || "未命名项目"}」`);
  heading.id = "reviewHeading";
  const label = element(document, "label", "conclusionLabel", "复盘结论（最多 2000 字）");
  const conclusion = element(document, "textarea");
  Object.assign(conclusion, { name: "conclusion", required: true, maxLength: 2000, rows: 5 });
  label.append(conclusion);
  const next = element(document, "label", "", "下次复盘");
  const date = element(document, "input");
  Object.assign(date, { type: "date", name: "nextReview", value: nextReviewFromCadence(project, today) || addDays(today, 14) });
  next.append(date);
  const error = element(document, "p", "formError");
  error.setAttribute("role", "alert");
  const menu = element(document, "menu");
  const cancel = element(document, "button", "", "取消");
  cancel.type = "button";
  cancel.onclick = onClose;
  const submit = element(document, "button", "", "保存");
  submit.type = "submit";
  submit.value = "ok";
  menu.append(cancel, submit);
  form.append(heading, label, next, error, menu);
  form.onsubmit = async (event) => {
    event.preventDefault();
    if (submit.disabled) return;
    const text = conclusion.value.trim();
    if (!text || text.length > 2000) {
      error.textContent = "请填写 1 到 2000 字的复盘结论。";
      return;
    }
    error.textContent = "";
    submit.disabled = cancel.disabled = true;
    submit.textContent = "正在保存…";
    try {
      const receipt = await onSave({ conclusion: text, nextReview: date.value || null });
      if (receipt.status === "rejected" || receipt.status === "conflict") error.textContent = receiptReason(receipt);
      else onClose();
    } finally {
      submit.disabled = cancel.disabled = false;
      submit.textContent = "保存";
    }
  };
  return form;
}
