# 今日视图、视图切换与窄屏

Top bar view switch 今日 / 工作台 / 项目中心 / 复盘 (since 99df723, b28ecdd,
54c6cd3). 今日 shows 今日焦点, 今日安排 and 待复盘. Wide screens open on 工作台;
below 768px the page opens on 今日.

## Sub-features

- View buttons enabled and switch views; week controls hidden outside 工作台.
- 今日焦点: the viewer's own/assigned 今日 goal with the highest rank; 设为焦点 /
  取消固定 (kept per user and day in `localStorage` `focus:<user>:<date>`).
- 今日安排: own blocks today with 改时间… / 完成 / 取消; other members only as
  "其他成员今天有 N 段忙碌".
- 待复盘: projects whose next review is today or overdue, with 记录复盘.
- Mobile default 今日; at 390px button labels stay on one line (923a07b) and no
  horizontal overflow.

## How to get to it (user POV)

Open `/`, click 今日 in the top bar; on a phone it is the first screen.

## Driving it with drive.py

`drive.py views`: desktop context 1440px, then a 390x844 context. Schedules the
focus goal today through 安排… on the focus row, completes it from 今日安排,
adds 今日 goals through the synthetic store to get 设为焦点 buttons, reloads to
check the pin persists. The 390px scan flags any visible button (calendar
blocks excluded) whose label is drawn on more than one line.

## Gotchas

- Seed blocks tb_1 / tb_2 are on Tuesday, so on other weekdays 今日安排 starts empty.
- The focus pin is device-local and not part of the store document.
- Upgrade/setup notice banners (97ef878) only appear in Base mode: not driven here.
