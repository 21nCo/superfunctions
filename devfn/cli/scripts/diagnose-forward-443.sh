#!/bin/sh
# Read-only diagnostic for "a direct connection to the forward-443 target port hangs" (DevFn, macOS).
# It changes no pf rule, loads or reloads nothing, and edits no file. Run it as root, yourself:
#   sudo sh devfn/cli/scripts/diagnose-forward-443.sh [port]   (default 8445, the forward target; pass 8443 for a forward installed by an earlier release)
# It needs a listener on the port (a running DevFn preview, or `nc -l 127.0.0.1 <port>` in another terminal).
# Paste the whole output into the follow-up issue.
set -u
PATH=/sbin:/usr/sbin:/bin:/usr/bin
PORT=${1:-8445}
ANCHOR=com.apple/com.superfunctions.devfn
case "$PORT" in ''|*[!0-9]*) echo "port must be a number" >&2; exit 2 ;; esac
[ "$(id -u)" -eq 0 ] || { echo "run as root (pfctl and tcpdump need it); this script only reads" >&2; exit 1; }
dump() { echo; echo "## $*"; "$@" 2>&1; }
echo "# forward-443 diagnostic, port $PORT, $(date -u +%FT%TZ), $(sw_vers -productVersion)"
dump pfctl -s info
dump pfctl -a "$ANCHOR" -s nat
dump pfctl -a "$ANCHOR" -s rules
dump pfctl -s nat
dump pfctl -s rules
dump pfctl -s Anchors
dump pfctl -a "$ANCHOR" -s state
dump pfctl -s state -v
dump pfctl -s Tables
dump pfctl -s Interfaces -i lo0 -v
dump pfctl -s timeouts
dump lsof -nP -iTCP:"$PORT"
dump netstat -an -p tcp
echo; echo "## tcpdump -i lo0 (about 5s) while connecting directly to 127.0.0.1:$PORT"
tcpdump -n -i lo0 -v "tcp port $PORT" 2>&1 &
DUMP=$!
# Signal the capture through its shell job (%1), never through a saved PID that the system could have reused.
stop_dump() { if [ -n "${DUMP:-}" ]; then DUMP=""; kill %1 2>/dev/null; wait 2>/dev/null; fi; return 0; }
trap 'stop_dump' EXIT
trap 'stop_dump; exit 130' INT TERM
sleep 1
nc -z -G 3 127.0.0.1 "$PORT"; echo "direct connect exit status: $? (0 connected, 1 refused or timed out)"
sleep 1
stop_dump
echo; echo "## state entries touching port $PORT after the attempt"
pfctl -s state -v 2>&1 | grep -B1 -A3 ":$PORT" || echo "(none)"
echo; echo "## the same port through 443 (reference)"
nc -z -G 3 127.0.0.1 443; echo "443 connect exit status: $?"
