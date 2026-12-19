# 日结清单与明日安排

Since PR #7 (a2d24b1). 今日 header -> 日结清单 replaces 今日 with
`MM-DD 日结清单`, 返回今日, 还有 N 项待决定 / 今天的清单已核对完, and groups 未排目标,
待处理目标, 待处理时间块, 明日安排 MM-DD, 明日目标, 今日完成目标, 已完成时间块.

## Sub-features

- 留在今天 / 撤销保留: no write; kept per tab in `sessionStorage`
  (`["day-close", instance, user]`).
- 挪到明天 on a block: moves the same block to tomorrow's earliest free slot
  (previewed as 明日 HH:MM–HH:MM), duration kept; status 已挪到明天，请查看明日安排。
  Its goal then has no block today and moves to 未排目标.
- 挪到明天 on a goal: bucket tomorrow, `lastShiftDate` today, status unchanged;
  明日目标 marks it 已排时间 when a linked block is tomorrow.
- 返回今日 returns to 今日.

## Driving it with drive.py

`drive.py dayclose`: schedules g1 today 13:00-14:00, opens 日结清单, checks the
groups and the tomorrow preview, 留在今天 / 撤销保留, moves the block and then the
goal to tomorrow, checks stored state, 返回今日. Day-close moves do not add
保存回执 entries; the status line and stored state are the evidence.

## Gotchas

- Seed blocks are on Tuesday, so on other days the list starts with g1 only.
- All-day, cross-midnight, series blocks, 明日无可用空档 and conflict paths: not driven.
