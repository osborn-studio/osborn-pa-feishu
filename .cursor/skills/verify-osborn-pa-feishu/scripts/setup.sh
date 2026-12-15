#!/usr/bin/env bash
# One-time deps (needs network): playwright in the tools venv; the marketplace
# sidebar bundle (npm ci + webpack) when VERIFY_SIDEBAR=1 (default 1).
# The workbench itself has no dependencies: it is static files + Node >= 20.
set -euo pipefail
source "$(dirname "$0")/env.sh"
node -e 'process.exit(Number(process.versions.node.split(".")[0]) >= 20 ? 0 : 1)' \
  || { echo "Node >= 20 required (have $(node --version))" >&2; exit 1; }
if ! "$PY" -c 'import playwright' 2>/dev/null; then
  [[ -x "$PY" ]] || uv venv -q --python 3.12 "$VERIFY_TOOLS_VENV"
  VIRTUAL_ENV="$VERIFY_TOOLS_VENV" uv pip install -q playwright==1.55.0
fi
if [[ "${VERIFY_SIDEBAR:-1}" == 1 && ( ! -f "$REPO_ROOT/packages/sidebar/dist/index.html" || "${VERIFY_REBUILD:-0}" == 1 ) ]]; then
  (cd "$REPO_ROOT" && npm run build >"${TMPDIR:-/tmp}/verify-osborn-pa-feishu-build.log" 2>&1) \
    || { echo "sidebar build failed; see ${TMPDIR:-/tmp}/verify-osborn-pa-feishu-build.log" >&2; exit 1; }
fi
echo "deps ok: node $(node --version), playwright $("$PY" -c 'import playwright,importlib.metadata as m;print(m.version("playwright"))'), sidebar dist: $([[ -f "$REPO_ROOT/packages/sidebar/dist/index.html" ]] && echo yes || echo no)"
