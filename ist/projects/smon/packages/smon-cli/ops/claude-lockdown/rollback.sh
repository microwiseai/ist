#!/usr/bin/env bash
# Roll back the Claude Code managed settings installed by install.sh.
#
#   sudo ./rollback.sh            # restore the newest backup, or remove the file if there is none
#   sudo ./rollback.sh --remove   # remove the managed file even if a backup exists
#   ./rollback.sh --list [--dir <tmpdir>]
#   ./rollback.sh --dir <tmpdir>  # test mode (no root needed)
#
# The file being rolled back is kept as managed-settings.json.rolledback-<ts>.
set -euo pipefail

DEST_DIR="/etc/claude-code"
TEST_MODE=0
ACTION=restore

while [ $# -gt 0 ]; do
  case "$1" in
    --dir) DEST_DIR="$2"; TEST_MODE=1; shift 2 ;;
    --remove) ACTION=remove; shift ;;
    --list) ACTION=list; shift ;;
    -h|--help) sed -n '2,10p' "$0"; exit 0 ;;
    *) echo "unknown option: $1" >&2; exit 2 ;;
  esac
done
DEST="$DEST_DIR/managed-settings.json"

# Unused backups only: a restored one is renamed *.restored-<ts> and never reused.
newest_backup() {
  ls -1 "$DEST".bak-* 2>/dev/null | grep -v '\.restored-' | sort | tail -n 1 || true
}

if [ "$ACTION" = list ]; then
  echo "managed file: $([ -f "$DEST" ] && echo "$DEST" || echo '(none)')"
  ls -1 "$DEST".bak-* "$DEST".rolledback-* 2>/dev/null || echo "(no backups)"
  exit 0
fi

if [ "$TEST_MODE" -eq 0 ] && [ "$(id -u)" -ne 0 ]; then
  echo "rollback.sh: run with sudo (changes $DEST)" >&2
  exit 1
fi

if [ ! -f "$DEST" ] && [ -z "$(newest_backup)" ]; then
  echo "nothing to roll back: no $DEST and no backup"
  exit 0
fi

ts="$(date +%Y%m%d-%H%M%S)"
if [ -f "$DEST" ]; then
  cp -p "$DEST" "$DEST.rolledback-$ts"
  echo "kept the current file as $DEST.rolledback-$ts"
fi

backup="$(newest_backup)"
if [ "$ACTION" = restore ] && [ -n "$backup" ]; then
  owner_args=()
  if [ "$(id -u)" -eq 0 ]; then owner_args=(-o root -g root); fi
  install -m 0644 "${owner_args[@]}" "$backup" "$DEST.tmp.$$"
  mv -f "$DEST.tmp.$$" "$DEST"
  mv -f "$backup" "$backup.restored-$ts"
  echo "restored $backup → $DEST"
else
  rm -f "$DEST"
  echo "removed $DEST (Claude Code runs without managed settings)"
fi
echo "Restart running Claude Code sessions for them to pick it up."
