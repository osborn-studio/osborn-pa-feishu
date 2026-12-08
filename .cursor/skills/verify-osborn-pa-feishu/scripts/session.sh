#!/usr/bin/env bash
# Full proof run: setup -> (no-network namespace: launch, doctor, drive, cleanup).
# Usage: session.sh [feature ...]  (default: every feature)
set -euo pipefail
HERE="$(cd "$(dirname "$0")" && pwd)"
"$HERE/setup.sh"
# unshare -rn: own user+net namespace with only loopback, so the Feishu SDK
# CDN, open.feishu.cn and everything else are unreachable by construction.
exec unshare -rn bash -c 'ip link set lo up && exec bash -s -- "$@"' _ "$HERE" "$@" <<'INNER'
set -uo pipefail
HERE="$1"; shift
trap '"$HERE/cleanup.sh"' EXIT
"$HERE/launch.sh" || exit 1
"$HERE/doctor.sh" || exit 1
source "$HERE/env.sh"
"$PY" "$HERE/drive.py" "$@"
rc=$?
"$HERE/doctor.sh" | tail -2
exit $rc
INNER
