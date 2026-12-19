const conflict = "别人刚改过，已刷新，请重试";
const invalid = "输入不合法";

export const REASON_MESSAGES = Object.freeze({
  forbidden: "没有权限",
  no_user: "无法识别当前用户",
  member_inactive: "账号已停用，请联系管理员",
  revision_conflict: conflict,
  conflict,
  block_busy: "另一处正在保存，请稍后刷新再试。若保存中断，请等 30 秒再试",
  block_changed: "保存时安排有变动，请核对最新内容再操作",
  block_unconfirmed: "无法确认这次保存，请核对时间安排表中的最新记录",
  project_conflict: "项目版本冲突，未覆盖项目日期",
  project_update_unconfirmed: "项目日期更新未确认，请刷新查看",
  operation_key_required: "缺少操作标识，请刷新后重试",
  expected_revision_required: "缺少版本信息，请刷新后重试",
  goal_done: "目标已完成，请先重开",
  linked_forbidden: "目标或关联安排无法修改，请核对状态和权限",
  goal_changed: "目标或关联安排有变化，请刷新核对后再操作",
  goal_unconfirmed: "请刷新核对目标和关联安排，勿直接重试",
  goal_check_failed: "安排已完成，未能核对关联目标，请刷新查看",
  goal_not_found: "目标已不存在",
  goal_not_found_or_archived: "目标已不存在或已归档",
  block_not_found: "安排已不存在",
  block_cancelled: "安排已取消",
  block_done: "安排已完成",
  project_not_found: "项目已不存在",
  empty_title: "请填写名称",
  title_too_long: "名称最多 200 字",
  no_changes: "还没有修改",
  end_not_after_start: "结束时间要晚于开始时间",
  too_long: "安排不能超过 31 天",
  pin_reason_required: "置顶需要填写原因",
  pin_target_required: "请选择象限或等级",
  invalid_time: invalid,
  slot_day_changed: "日期已变，请关闭后重新选择今日焦点。",
  slot_incomplete: "本人的时间安排有缺失或无效的时间，请先在表中核对。",
  slot_forbidden: "没有读取所需数据的权限，请联系管理员。",
  slot_goal_changed: "目标已变化，请关闭后重新选择今日焦点。",
  slot_outside: "请在今日 07:00–22:00 内安排，不支持跨日。",
  slot_past: "开始时间已过，请重新查找空档。",
  slot_taken: "这段时间已有安排，请重新查找空档或修改时间。",
  slot_limit: "时间安排表已达 2000 行，请先整理历史记录。",
  slot_review: "已写入，但无法确认是否冲突。请核对今日安排，勿重复保存。",
  slot_withdrawn: "同时有其他安排写入，已取消本次新增的时间块。请重新查找空档。",
  invalid_bucket: invalid,
  invalid_visibility: invalid,
  invalid_priority: invalid,
  invalid_score: invalid,
  invalid_due_date: invalid,
  invalid_next_review: invalid,
  invalid_attention_state: invalid,
  invalid_quadrant: invalid,
  invalid_tier: invalid,
  invalid_label: invalid,
  invalid_influence: invalid,
  invalid_sentiment: invalid,
  invalid_next_touchpoint: invalid,
  invalid_conclusion: invalid,
  invalid_series: invalid,
  invalid_scope: invalid,
  catch_up_window_exceeded: "超过自动顺延期限，请核对",
  cadence_changed_exception_needs_user_decision: "例外与重复规则冲突，请先核对",
  read_failed: "读取失败，请检查数据表和权限",
  save_failed: "保存失败，请刷新后重试",
  viewer_changed: "身份已切换，请重试",
  unknown: "请先对账",
});

export function reasonMessage(reason) {
  if (Object.hasOwn(REASON_MESSAGES, reason)) return REASON_MESSAGES[reason];
  if (typeof reason === "string" && reason.startsWith("invalid_")) return invalid;
  return "请检查输入后重试";
}

export function detailedReceiptReason(r) {
  const message = ["goal_unconfirmed", "goal_changed"].includes(r.reason) ? reasonMessage(r.reason) : receiptReason(r);
  return [message, r.linked && `已联动完成 ${r.linked} 段`, r.auditMissing && "操作记录未确认，请核对表格历史和剩余容量"]
    .filter(Boolean).join("，");
}

// Keep the original receipt intact for reconciliation. SDK errors can include
// raw identifiers and should never be copied into a log or a dialog.
export function receiptReason(r) {
  if (r.status === "unknown") return reasonMessage(r.reason === "block_unconfirmed" ? r.reason : "unknown");
  if (r.conflicts?.length) return `${r.conflicts.length} 个${reasonMessage(r.conflicts[0].reason)}`;
  if (r.status === "conflict") return reasonMessage(["block_busy", "block_changed"].includes(r.reason) ? r.reason : "conflict");
  if (r.reason || r.status === "rejected") return reasonMessage(r.reason);
  if (r.failed) return "部分安排未生成，请刷新补齐";
  if (r.created) return `生成 ${r.created} 个安排`;
  return "";
}
