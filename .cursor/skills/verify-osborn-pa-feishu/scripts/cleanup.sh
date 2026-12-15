#!/usr/bin/env bash
# Stop only the server launch.sh started; remove scaffolding it created; keep evidence + logs.
set -uo pipefail
source "$(dirname "$0")/env.sh"
if [[ -f "$RUN_DIR/server.pid" ]]; then
  pid="$(cat "$RUN_DIR/server.pid")"
  if kill -0 "$pid" 2>/dev/null; then
    kill -TERM -- "-$pid" 2>/dev/null || kill -TERM "$pid"
    for _ in $(seq 1 20); do kill -0 "$pid" 2>/dev/null || break; sleep 0.25; done
    kill -0 "$pid" 2>/dev/null && kill -KILL -- "-$pid" 2>/dev/null
  fi
fi
[[ -f "$RUN_DIR/created-dist-hosted" ]] && rm -rf "$REPO_ROOT/dist-hosted"
rm -rf "$RUN_DIR"
echo "stopped; evidence kept in $EVIDENCE_ROOT"
ls -1 "$EVIDENCE_ROOT" 2>/dev/null | tail -10
