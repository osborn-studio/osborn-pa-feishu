# 今日焦点找空档

Since PR #6 (a436fe46). 今日 -> 今日焦点: the focus row has 找空档. It
opens the 安排 dialog with a slot picker (找 30 分钟 / 找 60 分钟), default 30
minutes, date fixed to today, 重复 hidden. The suggestion is the earliest free
gap in 07:00-22:00 from now (rounded up to the minute), skipping 林晓's own
non-cancelled blocks. 保存 re-checks the slot and writes one block (receipt
焦点安排「…」HH:MM 已保存). 取消 writes nothing.

## Sub-features

- 30 / 60 minute suggestions and the hint 建议 HH:MM–HH:MM。可修改时间，保存时会再次检查;
  later lookups say 已避开 … and skip saved blocks.
- Save does not complete or move the goal.
- If another tab books the suggested time first, 保存 is 被拒绝（这段时间已有安排，请重新查找空档或修改时间。）
  and nothing is stored.

## Driving it with drive.py

`drive.py slot`: compares the suggestions with a Python copy of
`focus-slot.js` `suggestSlot` computed at click time, cancels, saves a 60-minute
slot, reopens to see 已避开, then uses a second tab to book the suggested time
before 保存.

## Gotchas

- Suggestions depend on the current time; before 07:00 they start at 07:00.
- After the conflict the 安排 dialog stays open; a full-page screenshot of a
  background tab times out, so drive.py brings the page to the front first.
- slot_full (after 22:00), slot_withdrawn / slot_review after insert: not driven.
