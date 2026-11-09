#!/bin/bash
# check-real-tmux.sh — prove a test run does not touch the REAL tmux server.
#
# READ-ONLY: this script only ever runs `tmux -S <socket> list-sessions` against the real server.
# It never creates, kills, renames or configures anything there.
#
# It snapshots the real server's sessions, runs vitest while polling list-sessions every 200ms,
# then prints every session that was CREATED during the run and was not present before it.
# Expected output for an isolated suite: no "NEW:" lines. (Other sessions on a shared machine may
# create sessions concurrently — judge NEW names by whether they belong to this package's tests.)
#
# Usage:
#   scripts/check-real-tmux.sh [--socket <path>] [vitest args...]
# Socket (the real server), in order: --socket, else the socket of $TMUX (when run inside tmux),
# else ${TMUX_TMPDIR:-/tmp}/tmux-$(id -u)/default.
set -u

SOCK=""
if [ "${1:-}" = "--socket" ]; then SOCK="$2"; shift 2; fi
if [ -z "$SOCK" ] && [ -n "${TMUX:-}" ]; then SOCK="${TMUX%%,*}"; fi
if [ -z "$SOCK" ]; then SOCK="${TMUX_TMPDIR:-/tmp}/tmux-$(id -u)/default"; fi

LOG=$(mktemp "${TMPDIR:-/tmp}/check-real-tmux-XXXXXX")
BEFORE=$(tmux -S "$SOCK" list-sessions -F '#{session_name}' 2>/dev/null | sort)
START=$(date +%s)

( while true; do
    tmux -S "$SOCK" list-sessions -F '#{session_created} #{session_name}' 2>/dev/null >> "$LOG"
    sleep 0.2
  done ) &
WATCH=$!
trap 'kill $WATCH 2>/dev/null' EXIT

npx vitest run "$@"
STATUS=$?

kill $WATCH 2>/dev/null
echo "real tmux server: $SOCK ($(wc -l < "$LOG") rows polled)"
echo "sessions created during the run (not present before):"
awk -v s="$START" '$1>=s { sub(/^[0-9]+ /, ""); print }' "$LOG" | sort -u | comm -23 - <(echo "$BEFORE") | sed 's/^/  NEW: /'
echo "(poll log: $LOG)"
exit $STATUS
