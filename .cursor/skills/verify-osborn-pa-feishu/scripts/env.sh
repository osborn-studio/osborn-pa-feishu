# Sourced by the verify-osborn-pa-feishu helpers. Paths and ports only.
SKILL_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
REPO_ROOT="$(cd "$SKILL_DIR/../../.." && pwd)"
VERIFY_ROOT="${VERIFY_ROOT:-${TMPDIR:-/tmp}/verify-osborn-pa-feishu}"
VERIFY_PORT="${VERIFY_PORT:-18751}"
# Tools venv (outside the repo): playwright for drive.py. Chrome comes from the system.
VERIFY_TOOLS_VENV="${VERIFY_TOOLS_VENV:-${XDG_CACHE_HOME:-$HOME/.cache}/verify-osborn-pa-feishu/tools}"
PY="$VERIFY_TOOLS_VENV/bin/python"
RUN_DIR="$VERIFY_ROOT/run"
LOG_DIR="$VERIFY_ROOT/logs"
EVIDENCE_ROOT="$VERIFY_ROOT/evidence"
BASE_URL="http://127.0.0.1:$VERIFY_PORT"
