---
name: verify-osborn-pa-feishu
description: Drive osborn-pa-feishu's 工作台 (goal board + week calendar scheduling for Feishu Base) the way a member, project lead and admin do - drag goals into slots, move blocks, 安排… form, quick-add goals, fault injection (lost response, retry, 对账, version conflict), per-role visibility - on the local static prototype, the hosted bundle and the marketplace sidebar build, in a no-network namespace, plus the repo's CLIs (npm test, installer dry run, check-public). Use to prove a change under packages/ or tools/ works end to end, or when asked to "verify osborn-pa-feishu".
---

# verify-osborn-pa-feishu

Product: Osborn PA business capabilities (目标中心, 项目中心, 工作台) as a
Feishu 多维表格 (Base) plugin. There is **no backend, database or login in
this repo**: pages, data and runtime are hosted by Feishu. What exists locally:

- `packages/workbench` - the 工作台 (static ES modules). Default address =
  in-memory reference port backed by the browser's `localStorage` (synthetic
  data, five fictional actors). `?data=base` (or running inside a Base plugin)
  = the Base JS SDK, never falling back to local data.
- `packages/rules` - the business rules (scoring, periods, write commands,
  access policy) that every write path goes through.
- `tools/build-hosted.mjs` -> `dist-hosted/` (the 妙搭-hosted bundle) and
  `packages/sidebar` (marketplace sidebar build, SDK bundled, webpack); the
  committed top-level `dist/` is the marketplace artifact deployed as-is (0.1.1).
- `tools/*.mjs` CLIs: installer (lark-cli), seed, probe, `check-public.sh`.

Primary surface = the workbench in Chrome. drive.py uses the same controls a
user does: native HTML5 drag and drop (Playwright `drag_to`), the 安排… dialog,
the 故障注入 menu, the 身份 selector. Everything that needs a real Feishu Base
(connect, first-run setup, join, SDK writes, table-view plugin, installer
`--execute`) is BLOCKED here, never faked.

## Ground rules

- This skill changes no product code and never weakens a check to pass.
- Never run `install-instance.mjs --execute`, `seed-instance.mjs` or
  `probe-client-token.mjs` against a real tenant, and never put a Base token,
  app id or lark-cli session anywhere (`local/` is git-ignored; the static
  server refuses to serve it). The `tools` feature only does the dry run, with
  `lark-cli` kept off `PATH`.
- Port 4317 is the repo's own `npm run workbench`; this skill uses 18751.
- Each drive uses a fresh Chrome context, so no `localStorage` leaks between runs.

## Quick start

```bash
.cursor/skills/verify-osborn-pa-feishu/scripts/session.sh                    # every feature
.cursor/skills/verify-osborn-pa-feishu/scripts/session.sh workbench hosted   # a subset
```

`session.sh` = `setup.sh` (network, once) then, inside `unshare -rn` (own
user+network namespace, loopback only; Feishu's SDK CDN is unreachable by
construction): `launch.sh` -> `doctor.sh` -> `drive.py <features>` ->
`cleanup.sh` (always, via trap). Exit 0 only if every check passed; BLOCKED is
never a pass, so the exit is 1 while any Feishu-only path is unproven.

Env knobs: `VERIFY_ROOT` (default `${TMPDIR:-/tmp}/verify-osborn-pa-feishu`),
`VERIFY_PORT` (18751), `VERIFY_TOOLS_VENV` (default
`~/.cache/verify-osborn-pa-feishu/tools`, py3.12 + playwright 1.55),
`VERIFY_SIDEBAR=0` (skip the sidebar webpack build), `VERIFY_REBUILD=1`
(rebuild it - do this when the change touches `packages/sidebar` or anything
it bundles, and refreshes the `dist/` comparison), `VERIFY_CHROME`.

## Launch

```bash
scripts/setup.sh    # Node >= 20 check; tools venv (playwright); npm run build -> packages/sidebar/dist
scripts/launch.sh   # node tools/serve-workbench.mjs on 127.0.0.1:$VERIFY_PORT (+ node tools/build-hosted.mjs -> dist-hosted/ if absent)
```

- The workbench needs no install: it is static files. Ready = the server
  answers `/packages/workbench/index.html` 200; prints `ready http://... pid=...`.
  Log: `$VERIFY_ROOT/logs/server.log`.
- `dist-hosted/` and `packages/sidebar/{dist,node_modules}` are git-ignored
  build output. launch.sh drops a marker when it created `dist-hosted/`, and
  cleanup removes it only then. A stale `dist-hosted/` verifies old code: delete it.
- Refuses if the port is taken. The server serves the whole repo read-only on
  loopback; there is no data to isolate (no DB, no accounts).

## Doctor

`scripts/doctor.sh` (read-only): pid alive and owns the port, bound to
127.0.0.1 only; process is this checkout's `serve-workbench.mjs`; `/` redirects
to the workbench; workbench html/js, hosted and sidebar bundles served; `local/`
is 403. A FAIL means stop.

## Drive

`$PY scripts/drive.py [feature ...]` (`source scripts/env.sh` for `$PY`; same
`VERIFY_ROOT`/`VERIFY_PORT` as launch). Each feature has a map file in `features/`.

| feature | proves | offline |
| --- | --- | --- |
| `tools` | `npm test` suites, manifest hash, installer dry run, install-record guard, `check-public.sh` (scratch repo), static-server hiding | live Feishu CLIs BLOCKED |
| `workbench` | load, drag goal -> slot, drag again, move block, 安排… form, validation, cancel, double submit, quick-add (no 私有 checkbox since D-11), D-11 sharing guide, two views, week nav, reset | full |
| `reliability` | lost response -> 结果待确认 -> 同一键重试 / 对账, failure before commit, version conflict, two tabs, fault does not leak, move retry | full |
| `visibility` | 林晓/周航/陈一/访客/管理员: who sees which goals and blocks, 忙碌, who can schedule, lanes | full |
| `views` | 今日/工作台/项目中心/复盘 switch, 今日焦点 + 设为焦点, 今日安排 完成, 待复盘, mobile defaults to 今日, 390px labels on one line | full |
| `projects` | 项目中心 score order and breakdown, 新建项目, 置顶 with required reason / 取消置顶, 添加相关人, 调整, per-role 只读 and guest | full |
| `reviews` | 待复盘 / 即将复盘 / 最近复盘, 记录复盘 (required conclusion, cadence prefill), effect on project score and 今日, permissions | full |
| `planning` | 轻重缓急 2x2 quadrants and in-place 调整…, 周期迁移 on open (catch-up, idempotent, >31 days), 重复系列 每天/每周 and this/following/all edit and cancel | full |
| `goals` | 移到今日, 完成目标 with linked blocks (confirm / 取消), 已完成 group, 重开, last-block offer 安排已全部完成，也完成目标吗？ | full |
| `slot` | 今日焦点 找空档: 30/60 分钟 suggestion, 取消 writes nothing, 保存, 已避开, stale suggestion refused after another tab books it | full |
| `dayclose` | 日结清单 groups, 留在今天 / 撤销保留, 挪到明天 for a block and a goal, 返回今日 | full |
| `hosted` | `dist-hosted` bundle: one script, relative assets, loads and drags | probe / 妙搭 BLOCKED |
| `sidebar` | marketplace build output shape, SDK bundled, committed `dist/` identical to the fresh build and current, outside a Base it fails loudly (no local fallback), no diagnostics | real Base BLOCKED |
| `base-mode` | `?data=base` outside a Base: 未连接, no local fallback | real Base BLOCKED |

`workbench` and `reliability` start from reset data and may run in any order.
Seed facts the checks rely on: `packages/workbench/src/seed.js` (goals g1-g6,
blocks tb_1 owned by 林晓 and tb_2 owned by 周航 both Tue 10:00) and the grid
(07:00-22:00, 30-minute slots, Monday first, Asia/Shanghai).

## Evidence

`$VERIFY_ROOT/evidence/<YYYYmmdd-HHMMSS>-<feature>/`: `summary.json` (head,
counts, every check PASS/FAIL/BLOCKED + detail) plus screenshots
(`01-loaded.png`, `02-after-drag.png`, ...) and, for `tools`, `01-npm-test.txt`
and `02-install-dry-run.json`. Proof standards:

- Drive the user path (drag, dialog, menus), then check **both** the visible
  result (block position, receipt text) **and** the stored state (the
  `osborn-pa-workbench:v1` localStorage document: block count, `source`,
  `revision`, owner).
- Console/page errors fail a feature (the favicon 404 is ignored).
- Report `N/M pass, F fail, B blocked` from `summary.json`.

## Cleanup

`scripts/cleanup.sh`: kills only the process group in `run/server.pid` (never by
name), removes `dist-hosted/` if launch.sh created it, removes `run/`, keeps
`evidence/` and `logs/`. `session.sh` runs it on exit.

## Helpers

`scripts/`: `env.sh` (paths), `setup.sh`, `launch.sh`, `doctor.sh`, `drive.py`,
`cleanup.sh`, `session.sh` - all executable. Add a feature by writing a function,
registering it in `FEATURES`, and adding `features/<name>.md`. Keep current
with `/maintain-verification-skill`.
