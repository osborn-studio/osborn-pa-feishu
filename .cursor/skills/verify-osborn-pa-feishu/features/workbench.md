# 排程：拖入、改时间、表单安排、新建目标

The 工作台: goals on the right (目标看板 / 轻重缓急), a Monday-first week
calendar on the left (07:00-22:00, 30-minute slots, Asia/Shanghai), a 保存回执
log below. Three scheduling interactions that must never substitute for each
other, plus quick-add.

## Sub-features

- Drag a goal into a slot -> new 60-minute block (`workbench_drag`); the goal stays.
- Drag an existing block to another slot -> reschedule, same duration; receipt 改时间…已保存 (called 改期 before 2e835cb).
- `安排…` dialog (date, start, end) -> block (`workbench_form`); validation
  (结束时间要晚于开始时间; reasons are shown in Chinese since 2e835cb), 取消, double submit reuses one operation key.
- 新建目标 form: title (required), bucket. The 私有 checkbox was removed by D-11
  (PR #4, ba98ab1): new goals get the default visibility `project`.
- D-11 sharing guide above the views (PR #4): collapsed
  共享表只录可共享事项 · 私密事项另建个人 Base, expands to the reason and 3 steps for a
  personal Base. The seeded private goal shows 工作台限制展示，源表权限不变.
- 目标看板 (grouped by bucket) vs 轻重缓急 (2x2 quadrant matrix since 75b3be8, see [planning.md](planning.md)); 上一周 / 下一周.
- Goals the viewer may not schedule show 只读 and cannot be dragged or arranged (since 2e835cb).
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
