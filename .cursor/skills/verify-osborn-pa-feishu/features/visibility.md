# 身份与可见性

The 身份 selector switches between five fictional actors; policy decides which
goals and blocks they see and what they may change.

## Sub-features

- 林晓 (member, projects 新品试点 + 内部流程改进), 周航 (member, 新品试点), 陈一
  (project_admin of 新品试点), 访客, 实例管理员.
- Others' blocks appear as 忙碌 (interval only); private goals hidden except to
  the owner and admin; guests see nothing and cannot create; overlapping blocks
  share the day column in lanes.

## How to get to it (user POV)

Top bar 身份 dropdown (local prototype only; Base mode uses the signed-in user).

## Driving it with drive.py

`drive.py visibility`: `select_option('#actor', key)`; reads `.goal .title`,
`.block.busy`, bounding boxes of `tb_1` / `tb_2`, `#goalList` text, `#newGoal`
visibility; schedules as 陈一 and 周航, creates a goal as 周航 and checks its
`ownerId`.

## Gotchas

- Policy here is the product's recommended semantics, not proof Feishu
  enforces it (see `packages/rules/src/policy.js`): private goals are still
  readable by an instance admin.
- Since PR #4 (D-11) the guest hint is 工作台只向访客展示已共享的内容 and the hidden-goal
  count reads 工作台未向你展示 N 个目标 (was 访客只能查看共享给你的内容 / 有 N 个目标你没有查看权限).
  项目中心 and 复盘 use the same guest hint (projects: 工作台未向你展示这些项目).
