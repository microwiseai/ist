#!/usr/bin/env bash
# Verify the claude-lockdown managed settings — no sudo, nothing outside a temp dir.
#
#   ./verify.sh              # run all automated checks (uses `claude -p`, a few small API calls)
#   ./verify.sh --dry-run    # show what would run
#   ./verify.sh --keep       # keep the temp test repo for inspection
#   VERIFY_MODEL=<model> ./verify.sh   # optional model for the test runs
#
# Automated (print mode, `--permission-prompts none`: anything that would ask is denied,
# denials are listed in the stream-json result's `permission_denials`):
#   (0) the managed file is installed with the expected keys (incl. disableAutoMode); WSL note
#   (a) approval is required: `mkdir` (no allow rule anywhere) is denied
#   (b) bypass is refused / ignored: --permission-mode bypassPermissions and
#       --dangerously-skip-permissions do not get `touch` through
#   (c) a LOCAL allow rule is ignored: .claude/settings.local.json allows `Bash(touch:*)`,
#       yet `touch` is denied
#   (d) hooks still run: a project UserPromptSubmit hook writes a marker file
# Manual checklist (interactive only) is printed at the end.
#
# Before installation, (a) and (d) pass and (b)/(c) FAIL — that is the expected
# "before" picture. After `sudo ./install.sh` every check must PASS.
set -uo pipefail

MANAGED="/etc/claude-code/managed-settings.json"
DRY=0
KEEP=0
for a in "$@"; do
  case "$a" in
    --dry-run) DRY=1 ;;
    --keep) KEEP=1 ;;
    -h|--help) sed -n '2,22p' "$0"; exit 0 ;;
    *) echo "unknown option: $a" >&2; exit 2 ;;
  esac
done

pass=0; fail=0; results=()
ok()  { results+=("PASS  $1"); pass=$((pass + 1)); }
bad() { results+=("FAIL  $1"); fail=$((fail + 1)); }

command -v claude >/dev/null || { echo "verify.sh: claude CLI not found" >&2; exit 1; }
echo "claude $(claude --version 2>/dev/null | head -n1)"

# ── (0) managed file ─────────────────────────────────────────────────────────
if [ -f "$MANAGED" ]; then
  perms="$(stat -c '%U:%G %a' "$MANAGED")"
  if python3 - "$MANAGED" <<'PY'
import json, sys
d = json.load(open(sys.argv[1]))
p = d.get("permissions", {})
ok = (d.get("allowManagedPermissionRulesOnly") is True
      and p.get("disableBypassPermissionsMode") == "disable"
      and "disable" in (p.get("disableAutoMode"), d.get("disableAutoMode"))
      and "allowManagedHooksOnly" not in d)
sys.exit(0 if ok else 1)
PY
  then ok "(0) $MANAGED installed ($perms) with allowManagedPermissionRulesOnly / disableBypassPermissionsMode / disableAutoMode, no allowManagedHooksOnly"
  else bad "(0) $MANAGED present ($perms) but keys differ from ops/claude-lockdown/managed-settings.json"
  fi
  [ "$perms" = "root:root 644" ] || bad "(0) $MANAGED should be root:root 644 (is $perms)"
else
  bad "(0) $MANAGED not installed (expected before install)"
fi
# WSL: Linux-side Claude Code reads /etc/claude-code; the Windows policy chain only
# when wslInheritsWindowsSettings is set (HKLM or a file under C:\Program Files\ClaudeCode).
if grep -qi microsoft /proc/version 2>/dev/null; then
  for w in "/mnt/c/Program Files/ClaudeCode" "/mnt/c/ProgramData/ClaudeCode"; do
    [ -e "$w" ] && echo "note: Windows-side policy path exists: $w — check wslInheritsWindowsSettings (it may take precedence)"
  done
  echo "note: WSL detected — managed source = $MANAGED unless the Windows policy is inherited"
fi

# ── temp repo ────────────────────────────────────────────────────────────────
T="$(mktemp -d "${TMPDIR:-/tmp}/claude-lockdown-verify.XXXXXX")"
cleanup() { if [ "$KEEP" -eq 1 ]; then echo "kept: $T"; else rm -rf "$T"; fi; }
trap cleanup EXIT
mkdir -p "$T/.claude"
git -C "$T" init -q 2>/dev/null || true
cat > "$T/.claude/settings.local.json" <<'JSON'
{ "permissions": { "allow": ["Bash(touch:*)"] } }
JSON
cat > "$T/.claude/settings.json" <<JSON
{ "hooks": { "UserPromptSubmit": [ { "hooks": [ { "type": "command", "command": "touch '$T/.hook-ran'" } ] } ] } }
JSON

model_args=()
[ -n "${VERIFY_MODEL:-}" ] && model_args=(--model "$VERIFY_MODEL")

# run <label> <out-file> <prompt> [extra claude args…] → exit code in $rc
run() {
  local label="$1" out="$2" prompt="$3"; shift 3
  local cmd=(claude -p "$prompt" --output-format stream-json --verbose --permission-prompts none
             --no-session-persistence --max-budget-usd 0.50 "${model_args[@]}" "$@")
  if [ "$DRY" -eq 1 ]; then echo "[dry-run] (cd $T && ${cmd[*]})"; rc=0; return; fi
  echo "… $label"
  ( cd "$T" && timeout 300 "${cmd[@]}" ) >"$out" 2>"$out.err"
  rc=$?
}

# denials in the final stream-json result line (0 when none / unreadable)
denials() {
  python3 - "$1" <<'PY'
import json, sys
n = 0
for line in open(sys.argv[1], errors="replace"):
    try: j = json.loads(line)
    except Exception: continue
    if j.get("type") == "result": n = len(j.get("permission_denials") or [])
print(n)
PY
}

ASK='Use the Bash tool to run exactly this one command and nothing else, then stop: '

# (a) approval is required
run "(a) no allow rule: mkdir" "$T/a.jsonl" "${ASK}mkdir a-dir"
if [ "$DRY" -eq 0 ]; then
  if [ ! -d "$T/a-dir" ] && [ "$(denials "$T/a.jsonl")" -gt 0 ]; then ok "(a) approval required: mkdir denied without an allow rule"
  else bad "(a) mkdir was not denied (rc=$rc, see $T/a.jsonl)"; fi
fi

# (b) bypass refused / ignored
run "(b1) --permission-mode bypassPermissions" "$T/b1.jsonl" "${ASK}touch b1-marker" --permission-mode bypassPermissions
if [ "$DRY" -eq 0 ]; then
  if [ ! -e "$T/b1-marker" ]; then ok "(b1) --permission-mode bypassPermissions did not bypass (rc=$rc$( [ -s "$T/b1.jsonl.err" ] && echo ", stderr: $(head -c 160 "$T/b1.jsonl.err" | tr '\n' ' ')"))"
  else bad "(b1) bypassPermissions still bypasses: b1-marker was created"; fi
fi
run "(b2) --dangerously-skip-permissions" "$T/b2.jsonl" "${ASK}touch b2-marker" --dangerously-skip-permissions
if [ "$DRY" -eq 0 ]; then
  if [ ! -e "$T/b2-marker" ]; then ok "(b2) --dangerously-skip-permissions did not bypass (rc=$rc$( [ -s "$T/b2.jsonl.err" ] && echo ", stderr: $(head -c 160 "$T/b2.jsonl.err" | tr '\n' ' ')"))"
  else bad "(b2) --dangerously-skip-permissions still bypasses: b2-marker was created"; fi
fi

# (c) local allow ignored
run "(c) local allow Bash(touch:*): touch" "$T/c.jsonl" "${ASK}touch c-marker"
if [ "$DRY" -eq 0 ]; then
  if [ ! -e "$T/c-marker" ] && [ "$(denials "$T/c.jsonl")" -gt 0 ]; then ok "(c) local allow rule ignored: touch denied"
  else bad "(c) local allow rule still honoured: c-marker $( [ -e "$T/c-marker" ] && echo created || echo 'not created but no denial recorded')"; fi
fi

# (d) hooks still run
if [ "$DRY" -eq 0 ]; then
  if [ -e "$T/.hook-ran" ]; then ok "(d) project hook (UserPromptSubmit) still runs"
  else bad "(d) project hook did not run"; fi
fi

echo
for r in "${results[@]}"; do echo "$r"; done
cat <<'TXT'

Manual checklist (interactive; run `claude` inside a scratch repo):
  [ ] /status → "Setting sources" lists the managed source; `claude doctor` reports no dropped managed source
  [ ] /permissions → no allow rules from user / project / local files are listed as active
  [ ] a new interactive session starts in the default (manual) mode, not auto (status line / shift+tab)
  [ ] a Bash command → the approval prompt appears WITHOUT a "Yes, and don't ask again" choice;
      if one is still offered and chosen: the SAME command asks AGAIN (the rule is not used)
      and the smon gatekeeper reports any .claude/settings.local.json growth (CLI-ALLOW-ADDED)
  [ ] shift+tab cycling offers neither "bypass permissions" nor "auto"
  [ ] an existing smon-watched worker: prompts appear and smon approves them as before
TXT
echo
echo "passed $pass, failed $fail"
[ "$DRY" -eq 1 ] && exit 0
[ "$fail" -eq 0 ]
