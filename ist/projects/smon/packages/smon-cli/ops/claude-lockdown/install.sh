#!/usr/bin/env bash
# Install the Claude Code managed settings (claude-lockdown).
#
#   sudo ./install.sh            # → /etc/claude-code/managed-settings.json (root:root 0644)
#   ./install.sh --dir <tmpdir>  # test install into another directory (no root needed)
#
# Idempotent: an identical installed file is left alone (permissions re-applied).
# A different existing file is backed up first as
#   managed-settings.json.bak-<YYYYmmdd-HHMMSS>
# which rollback.sh restores. The JSON is validated before anything is written.
set -euo pipefail

HERE="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
SRC="$HERE/managed-settings.json"
DEST_DIR="/etc/claude-code"
TEST_MODE=0

while [ $# -gt 0 ]; do
  case "$1" in
    --dir) DEST_DIR="$2"; TEST_MODE=1; shift 2 ;;
    -h|--help) sed -n '2,12p' "$0"; exit 0 ;;
    *) echo "unknown option: $1" >&2; exit 2 ;;
  esac
done
DEST="$DEST_DIR/managed-settings.json"

if [ "$TEST_MODE" -eq 0 ] && [ "$(id -u)" -ne 0 ]; then
  echo "install.sh: run with sudo (writes $DEST)" >&2
  exit 1
fi

# 1. validate the source JSON (python3 is everywhere we run; jq is optional)
python3 -c 'import json,sys; json.load(open(sys.argv[1]))' "$SRC" 2>/dev/null \
  || { echo "install.sh: $SRC is not valid JSON — nothing installed" >&2; exit 1; }

owner_args=()
if [ "$(id -u)" -eq 0 ]; then owner_args=(-o root -g root); fi

# 2. directory
if [ ! -d "$DEST_DIR" ]; then
  install -d -m 0755 "${owner_args[@]}" "$DEST_DIR"
  echo "created $DEST_DIR"
fi

# 3. idempotence / backup
if [ -f "$DEST" ]; then
  if cmp -s "$SRC" "$DEST"; then
    chmod 0644 "$DEST"
    [ "${#owner_args[@]}" -gt 0 ] && chown root:root "$DEST"
    echo "already installed (identical): $DEST — permissions re-applied"
    exit 0
  fi
  ts="$(date +%Y%m%d-%H%M%S)"
  backup="$DEST.bak-$ts"
  n=1
  while [ -e "$backup" ]; do backup="$DEST.bak-$ts-$n"; n=$((n + 1)); done
  cp -p "$DEST" "$backup"
  echo "backed up existing file → $backup"
fi

# 4. atomic install (root:root 0644 under sudo)
tmp="$DEST.tmp.$$"
install -m 0644 "${owner_args[@]}" "$SRC" "$tmp"
mv -f "$tmp" "$DEST"
echo "installed $DEST ($(stat -c '%U:%G %a' "$DEST"))"
echo "Next: ./verify.sh (no sudo). Restart running Claude Code sessions for them to pick it up."
