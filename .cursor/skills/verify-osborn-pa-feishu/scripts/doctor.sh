#!/usr/bin/env bash
# Read-only: is the instance launch.sh started worth driving? Exit 0 = yes.
set -uo pipefail
source "$(dirname "$0")/env.sh"
ok=1
say() { printf '%-5s %s\n' "$1" "$2"; if [[ "$1" == FAIL ]]; then ok=0; fi; }
pid="$(cat "$RUN_DIR/server.pid" 2>/dev/null || true)"
if [[ -n "$pid" ]] && kill -0 "$pid" 2>/dev/null; then say OK "server pid $pid"; else say FAIL "server not running (see $LOG_DIR/server.log)"; fi
if [[ -n "$pid" ]] && ss -ltnpH "sport = :$VERIFY_PORT" 2>/dev/null | grep -q "pid=$pid,"; then
  say OK "port $VERIFY_PORT is owned by our pid, bound to $(ss -ltnH "sport = :$VERIFY_PORT" | awk '{print $4}')"
else say FAIL "port $VERIFY_PORT is not owned by our pid"; fi
if [[ -n "$pid" ]] && tr '\0' ' ' < "/proc/$pid/cmdline" 2>/dev/null | grep -q "tools/serve-workbench.mjs"; then
  [[ "$(readlink "/proc/$pid/cwd")" == "$REPO_ROOT" ]] && say OK "process is this checkout's serve-workbench.mjs" || say FAIL "serve-workbench.mjs runs from another checkout"
else say FAIL "pid is not serve-workbench.mjs"; fi
loc=$(curl -s -o /dev/null -w '%{http_code} %{redirect_url}' -m 3 "$BASE_URL/")
[[ "$loc" == "302 $BASE_URL/packages/workbench/index.html" ]] && say OK "/ redirects to the workbench" || say FAIL "/ -> $loc"
for p in packages/workbench/index.html packages/workbench/src/app.js dist-hosted/workbench.html; do
  c=$(curl -s -o /dev/null -w '%{http_code}' -m 3 "$BASE_URL/$p"); [[ "$c" == 200 ]] && say OK "/$p" || say FAIL "/$p -> $c"
done
c=$(curl -s -o /dev/null -w '%{http_code}' -m 3 "$BASE_URL/local/x"); [[ "$c" == 403 ]] && say OK "local/ is hidden by the server (403)" || say FAIL "/local/x -> $c"
c=$(curl -s -o /dev/null -w '%{http_code}' -m 3 "$BASE_URL/packages/sidebar/dist/index.html")
[[ "$c" == 200 ]] && say OK "marketplace sidebar bundle present" || say WARN "sidebar bundle missing (run setup.sh); the sidebar feature will fail"
say INFO "git head $(git -C "$REPO_ROOT" rev-parse --short HEAD), node $(node --version)"
[[ $ok == 1 ]] && echo "doctor: healthy" || { echo "doctor: unhealthy"; exit 1; }
