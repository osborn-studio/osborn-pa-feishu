# 托管包（妙搭）

`tools/build-hosted.mjs` publishes `dist-hosted/`: `workbench.html` +
`workbench.js` (one bundled script, no ES imports) + `workbench.css`,
`probe.html`, `selftest.html`, an index page.

## Sub-features

- Bundle shape (妙搭 redirects scripts to signed CDN URLs, so relative imports
  would 403), the same workbench behaviour from the bundle, host probe.

## How to get to it (user POV)

`<hosted url>/workbench` (here: `/dist-hosted/workbench.html` on the local server).

## Driving it with drive.py

`drive.py hosted`: fetches index / bundle / html and checks shape, opens
`workbench.html` in Chrome, drags a goal, checks the receipt and no console errors.

## Gotchas

- Real hosting behaviour (extensionless URLs, 302 to signed CDN) and the SDK
  probe need 妙搭 / the Feishu host: BLOCKED.
- `dist-hosted/` is built by launch.sh when missing; delete a stale one.
