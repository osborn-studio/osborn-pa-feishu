# verify-osborn-pa-feishu feature map

User-facing features of the 工作台 and its delivery tooling. One file per
feature; `drive.py <feature>` drives it.

| feature | file | drive.py | needs beyond offline |
| --- | --- | --- | --- |
| 排程：拖入、改期、表单安排、新建目标 | [workbench.md](workbench.md) | `workbench` | - |
| 保存可靠性：回执、重试、对账、冲突 | [reliability.md](reliability.md) | `reliability` | - |
| 身份与可见性 | [visibility.md](visibility.md) | `visibility` | - |
| 托管包（妙搭） | [hosted.md](hosted.md) | `hosted` | 妙搭 / host probe |
| 应用市场侧栏版 | [sidebar.md](sidebar.md) | `sidebar` | a Feishu tenant |
| 当前多维表格模式 | [base-mode.md](base-mode.md) | `base-mode` | Feishu Base plugin host |
| 开发工具：测试、安装计划、公开检查 | [tools.md](tools.md) | `tools` | lark-cli + test Base for live runs |

Not covered yet (no drive, no map file):

- Everything that runs inside a real Base: SDK-backed reads and writes, first-run
  一键创建数据表, 加入工作台 / first admin, live refresh from table edits,
  write self-test (`selftest.html`), host probe (`probe.html`), the in-house
  table-view plugin (`packages/table-view`, needs opdev and an enterprise app).
- Installer `--execute`, `seed-instance.mjs`, `probe-client-token.mjs` and the
  `install-instance` resume / conflict paths against an existing Base.
- Marketplace sidebar installed in a tenant; `tools/marketplace-images.mjs`
  (screenshot generation) and `docs/marketplace/` assets.
- Rule paths with no UI: 周期迁移 (period shift), 重复系列, legacy import,
  评分公式 in Base (deferred by the installer). Covered only by `npm test`.
- 完成 (complete block) from the block menu, and 取消安排 on the happy path
  (only its conflict path is driven); archived goals; all-day blocks;
  cross-midnight display; narrow-width layout (收起/展开目标 toggle); keyboard
  scheduling; dark mode.
- Mobile 单日视图 (not implemented per README), 应用模式 pages, 第二实例安装.
