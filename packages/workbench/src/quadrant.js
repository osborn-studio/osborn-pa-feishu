import { compareGoals, deriveQuadrant, QUADRANTS, QUADRANT_THRESHOLD, scoreGoal } from "../../rules/src/priority.js";

const CELLS = {
  important_urgent: { title: "重要且紧急", hint: "先做", important: true, urgent: true },
  important_not_urgent: { title: "重要不紧急", hint: "排时间", important: true, urgent: false },
  not_important_urgent: { title: "紧急不重要", hint: "尽量委派或压缩", important: false, urgent: true },
  not_important_not_urgent: { title: "不重要不紧急", hint: "可以放下", important: false, urgent: false },
};

export function quadrantLabel(key) {
  return CELLS[key].title;
}

// The caller supplies readable goals and the same card renderer as the board.
export function createQuadrantMatrix(document, goals, { renderCard }) {
  const groups = new Map(QUADRANTS.map((key) => [key, []]));
  for (const goal of goals) {
    if (goal.archived || goal.done || goal.status === "done") continue;
    const scored = { ...goal, ...scoreGoal(goal) };
    groups.get(scored.quadrant).push(scored);
  }
  const matrix = document.createElement("div");
  matrix.className = "quadrantMatrix";
  for (const [key, items] of groups) {
    const section = document.createElement("section");
    section.className = "quadrantCell";
    const heading = document.createElement("h2");
    heading.textContent = `${quadrantLabel(key)}（${items.length}）`;
    const hint = document.createElement("p");
    hint.className = "quadrantHint";
    hint.textContent = CELLS[key].hint;
    section.append(heading, hint);
    if (!items.length) {
      const empty = document.createElement("p");
      empty.className = "quadrantEmpty";
      empty.textContent = "（空）";
      section.append(empty);
    }
    for (const goal of items.sort(compareGoals)) section.append(renderCard(goal));
    matrix.append(section);
  }
  return matrix;
}

// Move only as far as needed to enter the chosen quadrant.
function adjustedScore(value, high) {
  return high ? Math.max(value, QUADRANT_THRESHOLD) : Math.min(value, QUADRANT_THRESHOLD - 1);
}

function priorityForm(document, goal, onSave, toggle) {
  const form = document.createElement("form");
  form.className = "priorityForm";
  const field = (caption, control) => {
    const label = document.createElement("label");
    label.textContent = caption;
    label.append(control);
    form.append(label);
    return control;
  };
  const quadrant = field("象限", document.createElement("select"));
  for (const key of QUADRANTS) {
    const option = document.createElement("option");
    option.value = key;
    option.textContent = quadrantLabel(key);
    quadrant.append(option);
  }
  quadrant.value = goal.quadrant;
  const number = (caption, name, value) => {
    const input = field(caption, document.createElement("input"));
    Object.assign(input, { type: "number", name, min: "0", max: "100", step: "1", required: true, value: String(value) });
    return input;
  };
  const importance = number("重要度", "importanceManual", goal.importance);
  const urgency = number("紧急度", "urgencyManual", goal.urgency);
  // Keep the last valid manual choices when the user previews several quadrants.
  let preferredImportance = goal.importance;
  let preferredUrgency = goal.urgency;
  quadrant.onchange = () => {
    const target = CELLS[quadrant.value];
    importance.value = String(adjustedScore(preferredImportance, target.important));
    urgency.value = String(adjustedScore(preferredUrgency, target.urgent));
  };
  form.oninput = (event) => {
    if (event.target === quadrant || !event.target.validity.valid) return;
    if (event.target === importance) preferredImportance = importance.valueAsNumber;
    if (event.target === urgency) preferredUrgency = urgency.valueAsNumber;
    quadrant.value = deriveQuadrant(importance.value, urgency.value);
  };
  const save = document.createElement("button");
  save.type = "submit";
  save.textContent = "保存";
  form.append(save);
  form.onkeydown = (event) => { if (event.key === "Escape") toggle.click(); };
  form.onsubmit = async (event) => {
    event.preventDefault();
    if (save.disabled) return;
    const controls = [toggle, quadrant, importance, urgency, save];
    for (const control of controls) control.disabled = true;
    try {
      await onSave({ importanceManual: importance.valueAsNumber, urgencyManual: urgency.valueAsNumber });
    } finally {
      for (const control of controls) control.disabled = false;
    }
  };
  return form;
}

export function appendPriorityControl(document, card, goal, onSave) {
  const toggle = document.createElement("button");
  toggle.type = "button";
  toggle.textContent = "调整…";
  toggle.setAttribute("aria-expanded", "false");
  let form;
  const close = () => {
    form.remove();
    form = null;
    toggle.textContent = "调整…";
    toggle.setAttribute("aria-expanded", "false");
    toggle.focus();
  };
  toggle.onclick = () => {
    if (form) return close();
    form = priorityForm(document, goal, onSave, toggle);
    card.append(form);
    toggle.textContent = "取消";
    toggle.setAttribute("aria-expanded", "true");
    form.querySelector("select").focus();
  };
  card.append(toggle);
}
