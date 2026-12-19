# 移到今日、完成目标、联动完成、重开

Since PR #5 (63e0055). Goal cards in 目标看板 / 轻重缓急 offer 移到今日 (when not
already 今日) and 完成目标; 今日焦点 rows offer 完成目标. Done goals leave the
schedulable lists and sit in a 已完成 group at the bottom of 目标看板 with 重开.

## Sub-features

- 移到今日 -> receipt 移到今日「…」 已保存, bucket today; the goal joins 今日焦点.
- 完成目标 -> 确认完成目标？ dialog. With linked planned blocks it says 还有 N 段安排，
  将一并标为完成，包括未来的安排。重开目标时这些安排仍保持完成. 取消 writes nothing.
- 确认完成 -> receipt 完成目标「…」 已保存（已联动完成 N 段）; goal `status` done with
  `completedAt`; linked blocks done with `lastOperationKey` `goal-complete:…`.
- Completing the last planned block (calendar menu 完成 or 今日安排 完成) asks
  安排已全部完成，也完成目标吗？ with 暂不完成 / 确认完成.
- 重开 -> 重开目标 已保存; goal in_progress, keeps bucket and `firstCompletedAt`,
  clears `completedAt`; historical blocks stay done.
- 周航's 只读 goal shows no goal actions for 林晓.

## How to get to it (user POV)

工作台 goal card buttons; 今日 -> 今日焦点 -> 完成目标; block 完成 from the calendar
menu or 今日安排; 重开 in 目标看板 已完成.

## Driving it with drive.py

`drive.py goals`: checks card buttons, 移到今日 on g6, 完成目标 on g2 (cancel, then
confirm, checks linked tb_1 and the 已完成 group and 轻重缓急), 重开, then after a
reset completes tb_1 from the calendar menu and picks 暂不完成, then completes
g1's only block from 今日安排 and confirms the goal.

## Gotchas

- A done block's calendar menu has no 完成 (改时间… / 取消安排 / 关闭).
- Done goals are not draggable and have no 安排….
- Interrupted linked completion and permission refusal need faults / a second
  writer: not driven (see features/README.md).
