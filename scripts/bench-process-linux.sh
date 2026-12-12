#!/bin/bash
# Opt-in test: the namespace isolates the PID view, not the host's resource limits.
set -euo pipefail
cd "$(dirname "$0")/.."
[[ "$(uname -s)" == Linux && "$(id -u)" != 0 ]] || { echo 'Run as a normal Linux user.' >&2; exit 2; }
[[ "$(ulimit -u)" == unlimited || "$(ulimit -u)" -ge 12000 ]] || { echo "Insufficient per-user process limit" >&2; exit 2; }
awk '/^MemAvailable:/ { ok=($2>2097152) } END { exit !ok }' /proc/meminfo || { echo 'Less than 2 GiB available' >&2; exit 2; }
work=$(mktemp -d)
trap 'rm -f "$work/bench-load"; rmdir "$work"' EXIT
cc -Wall -Werror -Os crates/riffet-process/bench-load.c -o "$work/bench-load"
unshare --user --map-current-user --mount --pid --fork --mount-proc --kill-child=SIGKILL \
    "$work/bench-load" node --import tsx scripts/bench-process.ts --strict "$@"
