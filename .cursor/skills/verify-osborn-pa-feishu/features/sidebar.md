# 应用市场侧栏版

`packages/sidebar`: the workbench as a Base sidebar extension, one HTML, one
script (Base JS SDK bundled), one stylesheet, relative paths only.

## Sub-features

- Build output shape, always Base mode (SDK injected), no diagnostics menu,
  first-run setup / join inside a Base.
- Committed marketplace artifact: since PR #8 (c31a554, 0.1.1) the top-level
  `dist/` is tracked and deployed as-is (`"output": "dist"`; `npm run build` copies
  `packages/sidebar/dist` to `dist/`).

## How to get to it (user POV)

Installed from the Feishu marketplace and opened in a Base. Locally:
`/packages/sidebar/dist/index.html` after `setup.sh` (webpack build).

## Driving it with drive.py

`drive.py sidebar`: checks `dist/` contents and relative asset paths, then opens
it outside a Base and waits for `#dataTag` = 未连接 with the message that local
sample data is not used; `.faults` must be hidden.
It also compares the committed `dist/` byte for byte with the fresh
`packages/sidebar/dist` build and checks that `dist/` contains the 第 1 批 markers
(sharingGuide, goalDialog, slotPicker, 日结清单, 完成目标, 移到今日), so a stale
committed build is caught. Run `setup.sh` with `VERIFY_REBUILD=1` after source changes.

## Gotchas

- webpack also emits `workbench.js.LICENSE.txt`; the shape check allows exactly that extra file.
- With network, the SDK call "检查数据表结构" times out after 30 s; offline it
  fails sooner. The check waits up to 120 s.
- Installing in a tenant, 加入, scheduling inside Base: BLOCKED.
