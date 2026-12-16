# verify-osborn-pa-feishu feature map

User-facing features of the 工作台 and its delivery tooling. One file per
feature; `drive.py <feature>` drives it.

| feature | file | drive.py | needs beyond offline |
| --- | --- | --- | --- |
| 排程：拖入、改时间、表单安排、新建目标 | [workbench.md](workbench.md) | `workbench` | - |
| 保存可靠性：回执、重试、对账、冲突 | [reliability.md](reliability.md) | `reliability` | - |
| 身份与可见性 | [visibility.md](visibility.md) | `visibility` | - |
| 今日视图、视图切换与窄屏 | [views.md](views.md) | `views` | - |
| 项目中心（要事为先、置顶、相关人） | [projects.md](projects.md) | `projects` | - |
| 复盘 | [reviews.md](reviews.md) | `reviews` | - |
| 轻重缓急四象限、周期迁移、重复系列 | [planning.md](planning.md) | `planning` | - |
| 托管包（妙搭） | [hosted.md](hosted.md) | `hosted` | 妙搭 / host probe |
| 应用市场侧栏版 | [sidebar.md](sidebar.md) | `sidebar` | a Feishu tenant |
| 当前多维表格模式 | [base-mode.md](base-mode.md) | `base-mode` | Feishu Base plugin host |
| 开发工具：测试、安装计划、公开检查 | [tools.md](tools.md) | `tools` | lark-cli + test Base for live runs |

Not covered yet (no drive, no map file):

- Everything that runs inside a real Base: SDK-backed reads and writes, first-run
  一键创建数据表, 加入工作台 / first admin, live refresh from table edits,
  write self-test (`selftest.html`), host probe (`probe.html`), the in-house
  table-view plugin (`packages/table-view`, needs opdev and an enterprise app).
- Install/upgrade states and resume (ac8ceb7, fc29205): `new`, `schema_partial`,
  `upgrade_available`, `blocked_upgrade`, 继续初始化 / 升级数据表 / 修复后重新检查,
  and the upgrade notices (97ef878). These only appear in Base mode; covered by
  `npm test` (`base-setup-resume.test.js`, `base-setup.test.js`).
- Not-joined / inactive member hints (加入工作台后可以…) and Base read-only mode:
  the local prototype always has a registered actor.
- Installer `--execute`, `seed-instance.mjs`, `probe-client-token.mjs` and the
  `install-instance` resume / conflict paths against an existing Base.
- Marketplace sidebar installed in a tenant; `tools/marketplace-images.mjs`
  (screenshot generation) and `docs/marketplace/` assets.
- Rule paths with no UI: legacy import, 评分公式 in Base (deferred by the
  installer). Covered only by `npm test`. (周期迁移 and 重复系列 now have UI and
  are driven by `planning`.)
- 周期迁移 "manual edits win" (a revision conflict during the shift is skipped):
  needs a concurrent writer between plan and write; covered by `npm test`
  (`period-shift-run.test.js`).
- 取消安排 on the happy path from the block menu (only its conflict path is
  driven); 改时间… from 今日安排; archived goals; all-day blocks;
  cross-midnight display; 收起/展开目标 toggle; keyboard scheduling; dark mode;
  series edits by a non-owner.
- 应用模式 pages, 第二实例安装.
