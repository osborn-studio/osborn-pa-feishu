# 重新提交时替换的文案（2026-12-13）

上一次提交（2026-12-11 21:16）在一分钟后显示 "Publish failed"，提示为 "Failed to publish the product due to unknown error. Please re-submit your request."。重新提交前，在商品配置的“Product information”里替换下面这一段（中文、英文各一处）。

## 中文：替换【多人一起用】一段

原文：

> 每个人看到的是自己负责或参与的目标；同事的时间块只显示为“忙碌”，不显示标题。两个人同时改同一个时间块时会提示冲突，不会悄悄覆盖对方的修改。

改为：

> 在工作台里，每个人看到的是自己负责或参与的目标；同事的时间块只显示为“忙碌”，不显示标题。如果同事已经改过某个时间块，你再保存时会提示冲突，不会覆盖；但两个人几乎同时保存时，后保存的一方可能覆盖前一方，且不一定提示。重要安排建议由负责人一人修改。

## 英文：替换 "Working together"（或对应段落）

改为：

> In the workbench, each person sees the goals they own or take part in; teammates' time blocks show only as "Busy", without titles. If a teammate has already changed a block, your save is rejected as a conflict instead of overwriting it. If two people save at almost the same moment, the later save may overwrite the earlier one without a warning, so important blocks are best edited by their owner only.

## 其他已在仓库中修正的承诺

使用指南（上架资料里链接到 GitHub 上的 `docs/marketplace/user-guide.md`）已同步修正，提交 15d4fbb：
- 并发保存的说明同上。
- 首次建表：不会删除或修改已有的数据和字段；如果已有同名的表，只会补上缺少的字段。
- “私有”目标只在工作台里隐藏。
