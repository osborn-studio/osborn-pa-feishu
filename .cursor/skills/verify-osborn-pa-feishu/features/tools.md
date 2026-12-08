# 开发工具：测试、安装计划、公开检查

The repo's own CLIs; none needs a server.

## Sub-features

- `npm test` (node --test over `packages/*/test` and `tools/test`).
- `npm run manifest:hash`; `tools/install-instance.mjs` dry run (plan of
  tables/fields, deferred formula fields) and its `local/` guard.
- `tools/check-public.sh`: blocks tenant ids, credentials, `local/` paths in staged files.
- `tools/serve-workbench.mjs` refusing `local/`, `.git`, traversal.

## How to get to it (user POV)

README "开发与验证". Developer runs them in a shell.

## Driving it with drive.py

`drive.py tools`: runs them with `lark-cli` off `PATH`; `check-public.sh` runs in
a scratch git repo with synthetic staged files (clean, tenant-domain-shaped
text, `local/` path), never against this checkout's index.

## Gotchas

- `--execute`, `seed-instance.mjs`, `probe-client-token.mjs` need lark-cli and a
  user-authorized test Base: BLOCKED, never run against a real tenant here.
- The dry run must not create `local/`; the check fails if it appears.
