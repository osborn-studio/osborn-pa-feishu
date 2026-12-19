# 复盘

复盘 lists 待复盘 (due today or overdue, overdue first), 即将复盘 (next 7 days)
and 最近复盘. 记录复盘 stores a conclusion and the next review date, which moves
the project's nextReview and clears its 复盘逾期压力.

## Sub-features

- Queues and counts, 逾期 N 天 / 今天 / N 天后 labels, read-only marker.
- 记录复盘 dialog: conclusion required, next review prefilled by cadence (7 days for 新品试点).
- Effect on 项目中心 score and 今日 待复盘.
- Permissions: 周航 records only his own project; guests see nothing.

## How to get to it (user POV)

Top bar 复盘, or 记录复盘 in 今日 / 项目详情.

## Driving it with drive.py

`drive.py reviews`: reads the queues, opens 记录复盘 on 新品试点, tries an empty
conclusion, saves 验证复盘结论, then checks 复盘, 项目中心 and 今日.

## Gotchas

- Seed reviews are dated relative to today (r2 新品试点 9 days ago, next review 2 days ago).
- After recording, 新品试点 moves to 即将复盘; later permission checks look there.
- The score after recording depends on the weekday: 动态紧急度 is capped at 100, so
  dropping 复盘逾期压力 from 6 to 0 lowers 新品试点 from 85 to 84 only Mon-Wed; Thu-Sun
  the 截止压力 keeps it capped and the score stays 85. drive.py computes the
  expected score from the rule (priority.js) instead of hard-coding 84.
