# 排程：拖入、改期、表单安排、新建目标

The 工作台: goals on the right (目标看板 / 轻重缓急), a Monday-first week
calendar on the left (07:00-22:00, 30-minute slots, Asia/Shanghai), a 保存回执
log below. Three scheduling interactions that must never substitute for each
other, plus quick-add.

## Sub-features

- Drag a goal into a slot -> new 60-minute block (`workbench_drag`); the goal stays.
- Drag an existing block to another slot -> reschedule, same duration.
- `安排…` dialog (date, start, end) -> block (`workbench_form`); validation
  (`end_not_after_start`), 取消, double submit reuses one operation key.
- 新建目标 form: title (required), bucket, 私有 checkbox.
- 目标看板 (grouped by bucket) vs 轻重缓急 (flat, score descending); 上一周 / 下一周.
- 故障注入 -> 重置合成数据.

## How to get to it (user POV)

Open `/` (redirects to `/packages/workbench/index.html`). Local prototype, 身份
defaults to 林晓（成员）.

## Driving it with drive.py

`drive.py workbench` (Playwright, fresh context): `goal.drag_to(slot)` for goal
and block drags (slots via `.day:nth(d) .slot:nth(i)`), `安排…` button then
`#scheduleForm` inputs and `#formSubmit`, `#newGoal` form, tabs by role
`tab`, `#range` / 上一周 / 下一周, `#reset`. Each step checks the receipt
(`#log li`, newest first) and the stored document (`localStorage`
`osborn-pa-workbench:v1`: block count, `source`, duration).

## Gotchas

- The page's "today" is computed in Asia/Shanghai; the form default date is
  today and drive.py uses the same zone. Run near midnight Shanghai time and a
  week boundary can shift the calendar mid-run.
- Seed block tb_2 belongs to goal g5, so "no block stored for g5" is false from
  the start; compare against the count before acting.
- `docs/test/hosted-workbench-cases.md` (B1-B7, C, D) is the human version of
  this and the reliability / visibility features.
