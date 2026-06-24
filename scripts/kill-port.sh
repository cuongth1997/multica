#!/usr/bin/env bash
# Kill all processes listening on a given TCP port.
# Tries three methods in order — ss (most reliable on WSL2/Linux), fuser, lsof.
# Usage: kill-port.sh <port>
set -euo pipefail

PORT="${1:?Usage: kill-port.sh <port>}"

kill_pids() {
  local pids="$1"
  [ -z "$pids" ] && return 1
  echo "$pids" | tr ' ' '\n' | sort -u | xargs -r kill -9 2>/dev/null || true
  return 0
}

# Method 1: ss — uses kernel netlink, reliable on WSL2
PIDS=$(ss -Htlnp "sport = :${PORT}" 2>/dev/null | grep -oP 'pid=\K\d+' | tr '\n' ' ') || true
if kill_pids "$PIDS"; then exit 0; fi

# Method 2: fuser
PIDS=$(fuser "${PORT}/tcp" 2>/dev/null || true)
if kill_pids "$PIDS"; then exit 0; fi

# Method 3: lsof
PIDS=$(lsof -ti ":${PORT}" 2>/dev/null || true)
if kill_pids "$PIDS"; then exit 0; fi

exit 0
