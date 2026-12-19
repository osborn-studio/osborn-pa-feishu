import { toLocalDate } from "../../rules/src/time.js";
import { dayClose, moveToTomorrow, tomorrowRange } from "./day-close.js";
import { blockTime } from "./today-view.js";
import { uiCapabilities } from "./capabilities.js";

export function openDayClose(instance, viewerId, today) {
  const key = JSON.stringify(["day-close", instance, viewerId]);
  let kept = new Set();
  try {
    const saved = JSON.parse(sessionStorage.getItem(key));
    if (saved?.today === today) kept = new Set(saved.kept);
  } catch { /* Storage can be disabled in an embedded view. */ }
  return {
    viewerId, today, kept, pending: false, message: "",
    toggle(id) {
      if (kept.has(id)) kept.delete(id);
      else kept.add(id);
      try { sessionStorage.setItem(key, JSON.stringify({ today, kept: [...kept] })); }
      catch { this.message = "本页关闭或重新加载后，留在今天的标记会失效。"; }
    },
  };
}

export function createDayCloseView(document, options) {
  const { today, viewer, tz, blocks, state, port, active, refresh, back, seriesAvailable, goalUpdatesAvailable } = options;
  const model = dayClose(options);
  const { tomorrow, nextBlocks, nextGoals, pendingBlocks, pendingGoals, unscheduled, doneBlocks, doneGoals } = model;
  const node = (tag, text, className) => {
    const el = document.createElement(tag);
    if (text != null) el.textContent = text;
    if (className) el.className = className;
    return el;
  };
  const button = (label, action) => {
    const el = node("button", label);
    el.type = "button";
    el.disabled = state.pending;
    el.onclick = action;
    return el;
  };
  const decisionId = (kind, row) => [kind, row.id, row.revision].join(":");
  const remaining = (kind, rows) => rows.filter((r) => !state.kept.has(decisionId(kind, r))).length;
  const count = remaining("goal", [...pendingGoals, ...unscheduled]) + remaining("block", pendingBlocks);
  const view = node("div", null, "todayView");
  const header = node("header", null, "todayHeader");
  header.append(node("h1", today.slice(5) + " 日结清单"), button("返回今日", () => {
    if (!state.pending && active()) return back();
  }));
  const status = node("p", state.pending ? "正在核对安排…" : state.message, "todayMeta");
  status.setAttribute("role", "status");
  const sections = node("div", null, "viewSections");
  view.append(header, node("strong", count ? "还有 " + count + " 项待决定" : "今天的清单已核对完"),
    node("p", "目标与时间块分开处理。留在今天的标记仅在本标签页有效。", "hint"), status, sections);

  function group(label, rows, renderRow) {
    const section = node("section", null, "todaySchedule");
    section.append(node("h2", label + " · " + rows.length));
    const list = node("ul");
    for (const row of rows) list.append(renderRow(row));
    section.append(list);
    sections.append(section);
  }
  function item(row, meta) {
    const li = node("li");
    const info = node("div");
    info.append(node("strong", row.title || "未命名事项"));
    if (meta) info.append(node("div", meta, "todayMeta"));
    li.append(info);
    return li;
  }
  const time = (b, date) => blockTime(b, date, tz) + (b.occurrenceKey ? " · 重复" : "");
  function decision(kind, row) {
    const id = decisionId(kind, row);
    const kept = state.kept.has(id);
    const block = kind === "block";
    const meta = [block ? time(row, today) : "目标"];
    const editable = block ? uiCapabilities(viewer, { block: row, seriesAvailable }).canEditTimeBlock
      : goalUpdatesAvailable && row.schedulable;
    const inactiveLink = block && row.goalId && !model.activeLinks.has(row.goalId);
    const range = block && editable && !kept && !inactiveLink && tomorrowRange(row, blocks, tomorrow, tz);
    if (kept) meta.push("已留在今天");
    else if (!editable) meta.push("请先升级数据表");
    else if (inactiveLink) meta.push("请先核对关联目标");
    else if (block) meta.push(range ? "明日 " + blockTime({ ...row, ...range }, tomorrow, tz) : "明日无可用空档，请核对安排");
    else meta.push("只移目标，时间块不变");
    const li = item(row, meta.join(" · "));
    li.append(button(kept ? "撤销保留" : "留在今天", () => {
      if (state.pending || !active()) return;
      state.message = "";
      if (toLocalDate(Date.now(), tz) === today) state.toggle(id);
      return refresh();
    }));
    if (kept || !editable || inactiveLink || (block && !range)) return li;
    li.append(button("挪到明天", async () => {
      if (state.pending || !active()) return;
      state.pending = true;
      status.textContent = "正在核对安排…";
      try {
        const result = await moveToTomorrow(port, viewer, {
          kind, expected: row, range, today, operationKey: "day-close:" + crypto.randomUUID(),
        });
        if (result.status === "committed" || result.status === "duplicate") {
          state.message = "已挪到明天，请查看明日安排。";
        } else if (result.status === "unknown") {
          state.message = "结果待确认，请核对源表和明日安排，避免重复移动。";
        } else {
          state.message = "事项、权限或空档已变化，请核对刷新后的清单。";
        }
      } catch { state.message = "无法确认结果，请核对源表。"; }
      finally { state.pending = false; }
      return refresh();
    }));
    return li;
  }
  group("未排目标", unscheduled, (g) => decision("goal", g));
  group("待处理目标", pendingGoals, (g) => decision("goal", g));
  group("待处理时间块", pendingBlocks, (b) => decision("block", b));
  group("明日安排 " + tomorrow.slice(5), nextBlocks, (b) => item(b, time(b, tomorrow)));
  const linked = new Set(nextBlocks.map((b) => b.goalId));
  group("明日目标", nextGoals, (g) => item(g, linked.has(g.id) ? "已排时间" : "待排时间"));
  group("今日完成目标", doneGoals, (g) => item(g));
  group("已完成时间块", doneBlocks, (b) => item(b, time(b, today)));
  return view;
}
