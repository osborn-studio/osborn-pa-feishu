# 项目中心（要事为先）

项目中心 ranks visible projects by score (重要性, 动态紧急度 from 截止压力,
复盘逾期压力, 相关人热度 capped at 28, 冷却). Projects can be pinned to a tier or
quadrant with a required reason; pins show 已置顶：理由 and 自动推算.

## Sub-features

- Score order, tier P0-P3, quadrant, breakdown metrics.
- 新建项目; 项目详情 -> 添加相关人, 调整 (重要性/紧急度/日期/关注状态), 置顶 / 取消置顶.
- Permissions: only owner, project admin and instance admin edit; others see 只读;
  guests see the guest hint and no projects.

## How to get to it (user POV)

Top bar 项目中心.

## Driving it with drive.py

`drive.py projects`: reads `.projectCard` order/scores, creates a project, pins
p_ops to P0 (checks the button stays disabled without a reason), unpins, adds a
blocked stakeholder to p_launch, lowers p_launch importance to 20, then switches
身份 to 周航 / 陈一 / 访客 / 实例管理员. Stored state: `projects`, `stakeholders`.

## Gotchas

- Seed: p_support (owner 周航) is pinned P1 with reason 本周集中处理反馈 and is 只读 for 林晓.
- `.projectDetails summary` matches nested summaries; use `.projectDetails > summary`.
- Stakeholder heat is capped, so adding a stakeholder need not raise 相关人热度.
