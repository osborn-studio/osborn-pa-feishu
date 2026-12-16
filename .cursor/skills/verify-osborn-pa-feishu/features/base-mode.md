# 当前多维表格模式

`?data=base`: the workbench reads and writes the current Base through the Base
JS SDK as the viewing user. It never falls back to local data.

## Sub-features

- 连接当前多维表格 -> first-run 一键创建数据表 -> 加入 / 加入并成为管理员 ->
  goals and time blocks via the SDK port (create-once by key, read-back),
  live refresh on table changes, write self-test (admins).

## How to get to it (user POV)

Inside a Base plugin (table-view or sidebar). Plain browser: add `?data=base`.

## Driving it with drive.py

`drive.py base-mode`: opens `index.html?data=base` in a plain browser and waits
for 未连接 with "连接失败，请在多维表格插件中打开工作台。" (since 2e835cb); no goals, blocks or local store, which proves it does not fall back to local data.

## Gotchas

- Everything past 未连接 needs the Feishu plugin host: BLOCKED. Recorded manual
  results are in `README.md` and `docs/progress/implementation-log.md`, not
  re-proved here.
