# 轻重缓急四象限、周期迁移、重复系列

- 轻重缓急 is a 2x2 matrix (75b3be8): 重要且紧急 / 重要不紧急 / 紧急不重要 /
  不重要不紧急. Schedulable goals have 调整… to change quadrant or scores in place.
- 周期迁移 (4781412): on open, goals the viewer may schedule are caught up day by
  day from `lastShiftDate` (明日→今日 daily; Monday 本周→今日, 下周→本周; 1st of
  month 本月→本周, 下月→本月). Same-day reopen does not move again; older than 31
  days is not moved and is reported 超过 31 天，请核对.
- 重复系列 (dee1a5d): 安排… with 重复 每天/每周 generates 56 days of occurrences
  marked ↻. The ↻ menu offers 编辑系列… / 取消… with 仅此一次 / 此次及之后 / 全部.

## How to get to it (user POV)

工作台 -> 轻重缓急 tab -> 调整…; reopening the page runs 周期迁移; 安排… -> 重复.

## Driving it with drive.py

`drive.py planning`: adjusts g3 to 重要且紧急; backdates `lastShiftDate` in the
synthetic store by 3 days (and adds a goal last shifted 40 days ago), reloads and
compares buckets with the same day-by-day rules computed in Python; reloads again
for idempotency; creates a daily series and edits/cancels with following / this /
all scopes, checks stored occurrences (`seriesId`, `occurrenceKey`, `state`) and
that a cancelled occurrence is not regenerated; weekly series with an end date.

## Gotchas

- The >31-day notice is repeated on every open; only 已顺延 means a new shift.
- Backdating writes the synthetic `localStorage` document directly; everything
  after that is done through the UI.
- "全部" applies from today; cancelled occurrences stay stored as `cancelled`.
- Goals the viewer may not schedule (周航's g5 for 林晓) are not shifted by them.
- On Sunday, tomorrow and the day after are in next week. drive.py moves the
  calendar to the week of the occurrence before clicking it (`show_week_of`);
  before 2026-12-20 the series edit from tomorrow crashed on Sundays.
