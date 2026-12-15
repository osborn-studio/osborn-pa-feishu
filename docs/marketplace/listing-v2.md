# 上架文案 v2（公开上架用，2026-12-15）

按《多维表格应用 & 插件上线标准及自检清单》第 13、16、17、18 项的格式改写：一句话描述 ≤45 字；详情以一句总起开头，后接以“-”开头的 3–5 条亮点（关键词在句首、句尾无标点）。旧版见 [listing.md](listing.md)。

## 一句话描述

中文（25 字）：

```
目标、要事和日历放进一个边栏，把重要的事排进时间
```

English (≤45 chars):

```
Goals, priorities and your week in one sidebar
```

## 详情介绍（中文）

```
Osborn PA 工作台把目标、项目优先级和一周日历放在同一个多维表格边栏里，帮你把真正重要的事排进时间。
- 拖拽排期：把目标拖进日历生成时间块，拖动即可改期，也可以点“安排…”填时间
- 要事为先：项目按截止压力、复盘压力和相关人热度自动评分排序，可固定置顶并写明理由
- 轻重缓急：目标按重要、紧急放进四象限，直接调整优先级
- 今日与复盘：今日视图汇总当天重点、时间块和到期复盘，周期到了目标自动挪到对应时间段
- 数据自有：所有数据只存在当前多维表格，插件不连接外部服务器，首次使用一键建表
使用条件：添加插件需要多维表格的编辑权限，首次创建数据表需要管理权限

【多人一起用】
每个人在工作台里看到自己负责或参与的目标；同事的时间块只显示为“忙碌”。同事已改过的时间块再保存会提示冲突；两人几乎同时保存时，后保存的一方可能覆盖前一方。

【请注意】
“私有”目标只在工作台里对别人隐藏，能直接打开这张多维表格的人在表格里仍能看到所有记录。需要严格隔离时，请用多维表格的高级权限控制谁能看哪些记录。

【重复事项】
支持按天、周、月重复，修改或取消时可选“仅本次 / 此后全部 / 全部”，提前生成未来 56 天的安排。

开源软件声明：本插件包含 @lark-base-open/js-sdk（ISC）及其依赖 React、react-dom、scheduler、classnames、lodash-es、is-buffer、@babel/runtime（均为 MIT）。
```

## Details (English)

```
Osborn PA Workbench puts your goals, project priorities and a weekly calendar in one Base sidebar, so the important things actually get time.
- Drag to schedule: drag a goal onto the calendar to create a time block, drag to reschedule, or click "Schedule…" to enter a time
- Important things first: projects are scored by deadline pressure, review pressure and stakeholder heat, and can be pinned with a reason
- Priority quadrant: goals sit in an important/urgent 2×2 and can be re-prioritised in place
- Today and reviews: a Today view gathers today's focus, blocks and due reviews; goals move to the right period automatically
- Your data stays put: everything lives in the current Base, nothing is sent to any server, and first use creates the tables in one click
Requirements: edit permission on the Base to add the extension; manage permission to create tables on first use

Working together: each member sees the goals they own or join; colleagues' blocks show only as "Busy". Saving over a block someone else changed warns of a conflict; two near-simultaneous saves may let the later one win.

Please note: "Private" goals are hidden only inside the workbench. Anyone who can open the Base can still see every record in the table; use Base advanced permissions for strict separation.

Open-source notice: includes @lark-base-open/js-sdk (ISC) and its dependencies React, react-dom, scheduler, classnames, lodash-es, is-buffer and @babel/runtime (all MIT).
```

> 发布前按最终版本核对：重复事项的周期选项、“今日”是否在移动端默认打开，以 `claude/f1-feature-port-*` 分支合并后的实际界面为准。详情图需用新界面重截（项目中心、四象限、今日、复盘至少各一张）。
