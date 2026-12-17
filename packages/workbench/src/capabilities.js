import { canCreateGoal, canCreateProject, canEditProject, canEditTimeBlock, canReadGoal, canReadProject, canScheduleGoal, canWriteWorkspace } from "../../rules/src/policy.js";
import { reasonMessage } from "./reasons.js";

// A missing registration flag is normal in the local preview.
export function uiCapabilities(actor, { goal = null, project = null, block = null, seriesAvailable = true } = {}) {
  const notJoined = !actor?.userId || actor.registered === false;
  const inactive = notJoined && actor?.canJoin === false;
  const guest = !notJoined && actor.role === "guest";
  // An upgrade block suspends writes without changing project visibility or
  // redacting a member's own calendar as if they had become a guest.
  const canWrite = !actor?.readOnly && canWriteWorkspace(actor);
  const editable = canWrite && canEditTimeBlock(actor, block) && !block.busy && !block.pending && block.state !== "cancelled"
    && (!block.occurrenceKey || (seriesAvailable && block.state !== "done"));
  const editableGoal = canWrite && canScheduleGoal(actor, goal, project) && !goal.archived;
  return {
    notJoined, inactive, guest, canWrite,
    canUseDiagnostics: canWrite && actor.role === "admin",
    canCreateGoal: canWrite && canCreateGoal(actor),
    canCreateProject: canWrite && canCreateProject(actor),
    canReadProject: canReadProject(actor, project),
    canEditProject: canWrite && canEditProject(actor, project),
    canReadGoal: canReadGoal(actor, goal, project),
    canScheduleGoal: editableGoal && goal.status !== "done" && !goal.done,
    canReopenGoal: editableGoal && goal.status === "done",
    canEditTimeBlock: editable,
    canMoveBlock: editable && !block.allDay,
    canEditSeries: editable && Boolean(block.occurrenceKey && block.seriesId) && !block.allDay,
  };
}

// Count across the board before personal, date or quadrant filters. Never
// include metadata from unreadable goals in the result.
export function visibleGoals(actor, goals, projects) {
  const byId = new Map(projects.map((p) => [p.id, p]));
  const visible = [];
  let hiddenCount = 0;
  for (const goal of goals) {
    if (goal.archived) continue;
    const project = byId.get(goal.projectId) ?? null;
    const access = uiCapabilities(actor, { goal, project });
    if (access.canReadGoal) visible.push({ ...goal, schedulable: access.canScheduleGoal, ...(goal.status === "done" && { canReopen: access.canReopenGoal }) });
    else hiddenCount++;
  }
  return { visible, hiddenCount };
}

const afterJoining = {
  today: "查看今日目标和安排",
  calendar: "在日历里安排和修改时间",
  board: "新建目标、安排时间",
  priority: "调整目标的轻重缓急",
  projects: "新建和管理项目",
  reviews: "查看和记录项目复盘",
};

export function accessHint(viewer, view) {
  if (viewer?.readOnly) return "数据表需要修复，当前只能查看。";
  const { inactive, notJoined, guest } = uiCapabilities(viewer);
  if (inactive) return reasonMessage("member_inactive");
  if (notJoined) return `加入工作台后可以${afterJoining[view]}`;
  if (guest) return "访客只能查看共享给你的内容";
  return "";
}

export function hiddenGoalsHint(count) {
  return count ? `有 ${count} 个目标你没有查看权限（私有或不在你的项目里）` : "";
}
