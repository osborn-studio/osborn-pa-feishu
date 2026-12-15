import { createProjectReview, visibleReviewProjects } from "./review-view.js";
import { scoreProject, compareProjects, deriveTier, TIERS } from "../../rules/src/priority.js";

const QUADRANT = {
  important_urgent: "重要紧急", important_not_urgent: "重要不紧急",
  not_important_urgent: "不重要紧急", not_important_not_urgent: "不重要不紧急",
};
const ATTENTION = { active: "推进中", watch: "关注", parked: "搁置", archived: "已归档" };
const SENTIMENT = { supportive: "支持", neutral: "中立", blocked: "受阻" };
const label = (labels, key) => Object.hasOwn(labels, key) ? labels[key] : "未设置";

export function rankProjects(projects, stakeholders, actor, now, tz, reviews = []) {
  const groups = new Map();
  for (const s of stakeholders) {
    if (!groups.has(s.projectId)) groups.set(s.projectId, []);
    groups.get(s.projectId).push(s);
  }
  return visibleReviewProjects(projects, reviews, actor).map((project) => {
    const p = { ...project, stakeholders: groups.get(project.id) || [] };
    return { ...p, ...scoreProject(p, now, tz) };
  }).sort(compareProjects);
}

function element(document, tag, className, text) {
  const el = document.createElement(tag);
  if (className) el.className = className;
  if (text != null) el.textContent = text;
  return el;
}

function disclosure(document, key, title) {
  const details = element(document, "details", key);
  details.append(element(document, "summary", "", title));
  return details;
}

// The same labelled controls and submit guard are used for each card action.
function editor(document, title, action, submitLabel, onAction) {
  const section = disclosure(document, action, title);
  const form = element(document, "form", "projectForm");
  const submit = element(document, "button", "", submitLabel);
  submit.type = "submit";
  const fields = {};
  function field(name, caption, type, value, options) {
    const wrapper = element(document, "label", "", caption);
    const input = element(document, options ? "select" : "input");
    input.name = name;
    if (options) {
      for (const [key, text] of Object.entries(options)) {
        const option = element(document, "option", "", text);
        option.value = key;
        input.append(option);
      }
    } else {
      input.type = type;
      if (type === "number") Object.assign(input, { min: "0", max: "100", required: true });
    }
    input.value = value ?? "";
    fields[name] = input;
    wrapper.append(input);
    form.append(wrapper);
    return input;
  }
  function finish(valid = () => true) {
    let pending = false;
    const check = () => { submit.disabled = pending || !valid(); };
    form.oninput = form.onchange = check;
    check();
    form.onsubmit = async (event) => {
      event.preventDefault();
      if (pending || !valid()) return;
      const values = {};
      for (const [name, input] of Object.entries(fields)) {
        if (input.type === "number") values[name] = Number(input.value);
        else if (input.type === "date" || input.tagName === "SELECT") values[name] = input.value || null;
        else values[name] = input.value.trim();
      }
      pending = true;
      check();
      try { await onAction(action, values); }
      finally { pending = false; check(); }
    };
    form.append(submit);
    section.append(form);
    return section;
  }
  return { field, finish };
}

function addPersonForm(document, onAction) {
  const { field, finish } = editor(document, "添加相关人", "addStakeholder", "添加相关人", onAction);
  const name = field("label", "称呼", "text", "");
  name.required = true;
  name.maxLength = 200;
  field("influence", "影响力（0–100）", "number", 40);
  field("sentiment", "态度", "select", "neutral", SENTIMENT);
  field("nextTouchpoint", "下次联系", "date", null);
  return finish(() => name.value.trim());
}

function adjustmentForm(document, p, onAction) {
  const { field, finish } = editor(document, "调整", "updateProjectInputs", "保存调整", onAction);
  field("importanceManual", "重要性（0–100）", "number", p.importance);
  field("importanceReason", "重要性理由（选填）", "text", p.importanceReason);
  field("urgencyManual", "紧急度（0–100）", "number", p.urgency);
  field("urgencyReason", "紧急度理由（选填）", "text", p.urgencyReason);
  field("dueDate", "截止日期", "date", p.dueDate);
  field("nextReview", "下次复盘", "date", p.nextReview);
  field("attentionState", "关注状态", "select", p.attentionState, ATTENTION);
  return finish();
}

function pinForm(document, p, onAction) {
  const { field, finish } = editor(document, "置顶", "pinProject", "置顶", onAction);
  const quadrant = field("quadrant", "象限", "select", p.pinnedQuadrant, { "": "自动计算", ...QUADRANT });
  const tiers = Object.fromEntries(TIERS.map((tier) => [tier, tier]));
  const tier = field("tier", "等级", "select", p.pinnedTier, { "": "自动计算", ...tiers });
  const reason = field("reason", "置顶理由（必填）", "text", p.pinReason);
  reason.required = true;
  return finish(() => reason.value.trim() && (quadrant.value || tier.value));
}

export function createProjectCard(document, p, options = {}) {
  const { onAction, stakeholdersAvailable = true, canAddStakeholders = true, updatesAvailable = true } = options;
  const node = (tag, cls, text) => element(document, tag, cls, text);
  const card = node("article", "projectCard");
  card.dataset.projectId = p.id;
  const heading = node("div", "projectHeading");
  heading.append(node("h2", "", p.title || "未命名项目"), node("strong", "projectScore", `${p.score} 分`));
  const priority = node("div", "projectPriority");
  priority.append(node("strong", "tier", p.tier), node("span", "", label(QUADRANT, p.quadrant)), node("span", "hint", label(ATTENTION, p.attentionState)));
  if (!p.editable) priority.append(node("span", "readOnly", "只读"));
  card.append(heading, priority);
  const pinned = p.tierPinned || p.quadrantPinned;
  if (pinned) {
    card.append(node("p", "pinNote", `已置顶：${p.pinReason || "未填写理由"}`));
    // The rule derives the tier after applying a quadrant pin. Also show
    // the original tier so a quadrant-only override can be understood.
    const original = deriveTier(p.score, p.derivedQuadrant);
    const effective = original === p.derivedTier ? "" : ` · 按置顶象限推算 ${p.derivedTier}`;
    card.append(node("p", "hint", `自动推算：${label(QUADRANT, p.derivedQuadrant)} · ${original}${effective}`));
  }
  card.append(node("p", "projectDates", `截止 ${p.dueDate || "未设置"} · 下次复盘 ${p.nextReview || "未设置"}`));
  const scores = node("dl", "projectMetrics");
  const heat = p.stakeholderHeatSum > p.stakeholderHeat ? `${p.stakeholderHeat}（合计 ${p.stakeholderHeatSum}）` : p.stakeholderHeat;
  for (const [name, value] of [
    ["截止压力", p.deadlinePressure], ["复盘逾期压力", p.staleReviewPressure],
    ["相关人热度", stakeholdersAvailable ? heat : "待升级"], ["冷却", p.cooldown], ["动态紧急度", p.dynamicUrgency],
  ]) {
    const metric = node("div");
    metric.append(node("dt", "", name), node("dd", "", value));
    scores.append(metric);
  }
  card.append(scores);
  const details = disclosure(document, "projectDetails", `项目详情 · 相关人 ${stakeholdersAvailable ? p.stakeholders.length : "待升级"}`);
  details.append(node("p", "", `重要性 ${p.importance} · 手动紧急度 ${p.urgency}`));
  if (p.importanceReason) details.append(node("p", "hint", `重要性理由：${p.importanceReason}`));
  if (p.urgencyReason) details.append(node("p", "hint", `紧急度理由：${p.urgencyReason}`));
  details.append(createProjectReview(document, p, options));
  if (!stakeholdersAvailable) {
    details.append(node("p", "hint", p.editable ? "请在上方升级数据表，启用相关人。" : "相关人功能尚未启用"));
  } else {
    const people = node("ul", "projectPeople");
    p.stakeholders.forEach((s, i) => {
      const li = node("li");
      li.append(node("strong", "", s.label), node("span", "", `影响力 ${s.influence} · ${label(SENTIMENT, s.sentiment)} · 热度 ${p.stakeholderHeatPerPerson[i]}`),
        node("span", "hint", `下次联系 ${s.nextTouchpoint || "未设置"}`));
      people.append(li);
    });
    details.append(p.stakeholders.length ? people : node("p", "hint", "还没有相关人。"));
    if (p.editable) details.append(canAddStakeholders ? addPersonForm(document, onAction) : node("p", "hint", "请在上方升级数据表，再添加相关人。"));
  }
  if (!p.editable) details.append(node("p", "hint", "你对这个项目只有查看权限。"));
  else if (!updatesAvailable) details.append(node("p", "hint", "请在上方升级数据表，启用调整和置顶。"));
  else {
    details.append(adjustmentForm(document, p, onAction), pinForm(document, p, onAction));
    if (pinned) {
      const clear = node("button", "", "取消置顶");
      clear.type = "button";
      clear.onclick = async () => {
        clear.disabled = true;
        try { await onAction("unpinProject", {}); } finally { clear.disabled = false; }
      };
      details.append(clear);
    }
  }
  card.append(details);
  return card;
}
