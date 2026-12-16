# 保存可靠性：回执、重试、对账、冲突

Every write carries an operation key. When a response is lost the receipt says
结果待确认 and offers 对账 and 用同一键重试; stale writes get 版本冲突，未覆盖.

## Sub-features

- 下一次保存响应丢失 (data lands, answer lost), 下一次保存在提交前失败 (nothing lands).
- 对账 -> 已存在（未重复创建） or 确认未保存; same-key retry -> 已存在.
- 模拟另一标签页改动首个安排 then act on the stale block -> 版本冲突.
- Real second tab sharing the store; faults consumed by the next command only; move + lost response + retry.

## How to get to it (user POV)

Top bar, 故障注入 (expand), tick a fault, then drag or use the block menu
(click a block: 完成 / 取消安排 / 关闭).

## Driving it with drive.py

`drive.py reliability`: opens `.faults summary`, ticks `#lose` / `#failBefore`,
drags, then clicks the buttons inside `#log li[data-status=unknown]`; checks
receipt text, the `保存中` placeholder (`.block.pending`), and stored blocks /
`revision`. Two tabs = two pages in one Chrome context (shared localStorage).

## Gotchas

- `docs/test/hosted-workbench-cases.md` C6 expects T1 to click 取消安排 and get
  a conflict. Current behaviour: when T2 writes, T1 re-renders from the
  `storage` event and closes the stale menu, so no stale write is possible.
  drive.py asserts the current behaviour (menu closed, new position shown);
  the conflict path is covered by the in-page 模拟另一标签页 case.
- A fault is cleared after the next command whatever its outcome (checked by
  the rejected-then-move case).
- Since 2e835cb, 周航's 评审定价假设 is 只读 for 林晓 and cannot be dragged, so no command runs and an armed 响应丢失 fault stays armed; the next real save (moving tb_1) gets 结果待确认 and is settled with 用同一键重试. Before, that drop produced 被拒绝 and consumed the fault.
- Moving a block now writes a 改时间 receipt (was 改期).
