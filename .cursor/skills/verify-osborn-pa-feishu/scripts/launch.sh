#!/usr/bin/env bash
# Serve the workbench the way `npm run workbench` does (tools/serve-workbench.mjs,
# 127.0.0.1 only, repo read-only) on $VERIFY_PORT, plus the hosted bundle
# (tools/build-hosted.mjs -> dist-hosted/, reachable at /dist-hosted/).
# There is no backend, database or account: data lives in each browser
# profile's localStorage, and drive.py opens a fresh profile per run.
set -euo pipefail
source "$(dirname "$0")/env.sh"
alive() { [[ -f "$RUN_DIR/server.pid" ]] && kill -0 "$(cat "$RUN_DIR/server.pid")" 2>/dev/null; }
if alive; then echo "already running $BASE_URL"; exit 0; fi
if (exec 3<>"/dev/tcp/127.0.0.1/$VERIFY_PORT") 2>/dev/null; then
  echo "port $VERIFY_PORT is owned by someone else; set VERIFY_PORT" >&2; exit 2
fi
mkdir -p "$RUN_DIR" "$LOG_DIR" "$EVIDENCE_ROOT"
# Scaffolding we create (and cleanup removes): the hosted bundle, if absent.
if [[ ! -d "$REPO_ROOT/dist-hosted" ]]; then
  (cd "$REPO_ROOT" && node tools/build-hosted.mjs >>"$LOG_DIR/build-hosted.log" 2>&1)
  touch "$RUN_DIR/created-dist-hosted"
fi
cd "$REPO_ROOT"
env -i PATH="$PATH" HOME="$HOME" PORT="$VERIFY_PORT" \
  setsid node tools/serve-workbench.mjs </dev/null >>"$LOG_DIR/server.log" 2>&1 &
echo $! > "$RUN_DIR/server.pid"
for _ in $(seq 1 50); do
  code=$(curl -s -o /dev/null -w '%{http_code}' -m 2 "$BASE_URL/packages/workbench/index.html" || true)
  if [[ "$code" == 200 ]]; then echo "ready $BASE_URL pid=$(cat "$RUN_DIR/server.pid")"; exit 0; fi
  alive || { echo "server exited; see $LOG_DIR/server.log" >&2; exit 1; }
  sleep 0.2
done
echo "not ready; see $LOG_DIR/server.log" >&2; exit 1
