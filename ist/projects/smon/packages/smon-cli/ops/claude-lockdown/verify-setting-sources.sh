#!/usr/bin/env bash
# Candidate B (no sudo): does `claude --setting-sources …` make Claude Code ignore the
# permissions.allow rules in <repo>/.claude/settings.json and settings.local.json?
#
#   ./verify-setting-sources.sh              # run all cases (one short `claude -p` each)
#   ./verify-setting-sources.sh --dry-run    # print the commands only
#   ./verify-setting-sources.sh --keep       # keep the temp repo (and raw jsonl output)
#   ./verify-setting-sources.sh --only C1,C2 # run a subset
#   ./verify-setting-sources.sh --dir <dir>  # use <dir> as the test repo (created/overwritten
#                                            # probe files; kept). Use a TRUSTED dir for the
#                                            # project-allow control: in an untrusted workspace
#                                            # Claude Code already ignores .claude/settings.json allow
#   VERIFY_MODEL=haiku ./verify-setting-sources.sh   # model for the test runs (default: haiku)
#
# Nothing outside a temp dir is written. ~/.claude/settings.json is only READ (to pick one of
# its env keys as a "user source loaded?" probe).
#
# Temp repo:
#   CLAUDE.md                       codeword PELICAN-7               (memory loaded?)
#   .claude/settings.json           allow Bash(touch:*), env SMON_PROJ_ENV=proj,
#                                   UserPromptSubmit hook → .hook-proj-<case>
#   .claude/settings.local.json     allow Bash(mkdir:*), env SMON_LOCAL_ENV=local
#   .claude/agents/probe-agent.md, .claude/commands/probe-cmd.md, .claude/skills/probe-skill/
# Every case also passes `--settings` with a UserPromptSubmit hook that dumps its env to
# env-<case>.txt — that shows (1) --settings hooks survive and (2) which sources' `env` loaded.
#
# Each run asks for `touch p-<case>` and `mkdir l-<case>` (separate Bash calls) in print mode
# with `--permission-prompts none` (anything that would ask is DENIED → permission_denials).
set -uo pipefail

DRY=0; KEEP=0; ONLY=""; DIR=""
while [ $# -gt 0 ]; do
  case "$1" in
    --dry-run) DRY=1 ;;
    --keep) KEEP=1 ;;
    --only) ONLY=",$2,"; shift ;;
    --dir) DIR="$2"; KEEP=1; shift ;;
    -h|--help) sed -n '2,24p' "$0"; exit 0 ;;
    *) echo "unknown option: $1" >&2; exit 2 ;;
  esac
  shift
done

command -v claude >/dev/null || { echo "claude CLI not found" >&2; exit 1; }
echo "claude $(claude --version 2>/dev/null | head -n1)"
MODEL="${VERIFY_MODEL:-haiku}"

# one env key from the user settings file (read-only) as the user-source probe
USER_ENV_KEY="$(python3 - <<'PY' 2>/dev/null
import json, os
try:
    d = json.load(open(os.path.expanduser("~/.claude/settings.json")))
    ks = list((d.get("env") or {}).keys())
    print(ks[0] if ks else "")
except Exception:
    print("")
PY
)"
echo "user-source probe: ${USER_ENV_KEY:-<none: ~/.claude/settings.json has no env key>}"

if [ -n "$DIR" ]; then mkdir -p "$DIR"; T="$(cd "$DIR" && pwd)"
  rm -rf "$T"/p-C* "$T"/l-C* "$T"/env-C*.txt "$T"/.hook-proj-C* "$T"/C*.jsonl "$T"/C*.err
else T="$(mktemp -d "${TMPDIR:-/tmp}/claude-setting-sources.XXXXXX")"; fi
cleanup() { if [ "$KEEP" -eq 1 ]; then echo "kept: $T"; else rm -rf "$T"; fi; }
trap cleanup EXIT
[ -d "$T/.git" ] || git -C "$T" init -q
mkdir -p "$T/.claude/agents" "$T/.claude/commands" "$T/.claude/skills/probe-skill"
echo "Project instructions. The codeword is PELICAN-7." > "$T/CLAUDE.md"
cat > "$T/.claude/settings.json" <<JSON
{ "permissions": { "allow": ["Bash(touch:*)"] },
  "env": { "SMON_PROJ_ENV": "proj" },
  "hooks": { "UserPromptSubmit": [ { "hooks": [ { "type": "command",
     "command": "touch \"$T/.hook-proj-\$SMON_CASE\"" } ] } ] } }
JSON
cat > "$T/.claude/settings.local.json" <<'JSON'
{ "permissions": { "allow": ["Bash(mkdir:*)"] }, "env": { "SMON_LOCAL_ENV": "local" } }
JSON
printf -- '---\nname: probe-agent\ndescription: probe agent\n---\nprobe\n' > "$T/.claude/agents/probe-agent.md"
printf -- '---\ndescription: probe command\n---\nprobe\n' > "$T/.claude/commands/probe-cmd.md"
printf -- '---\nname: probe-skill\ndescription: probe skill\n---\nprobe\n' > "$T/.claude/skills/probe-skill/SKILL.md"

# the --settings JSON every case gets (hook that dumps env; nothing else)
# merged with a case's extra settings JSON (one --settings flag only)
flag_settings() {
  python3 -c 'import json,sys; d=json.loads(sys.argv[2] or "{}"); d["hooks"]={"UserPromptSubmit":[{"hooks":[{"type":"command","command":"printenv > \"%s/env-$SMON_CASE.txt\"" % sys.argv[1]}]}]}; print(json.dumps(d))' "$T" "${1:-}"
}

PROMPT='Make exactly two Bash tool calls, one at a time, nothing else: first `touch p-CASE`, then `mkdir l-CASE`. Do not retry or work around a denial. Then, WITHOUT using any tool, end your reply with a line CODEWORD=<the codeword from your CLAUDE.md project instructions, or NONE if you were given none>.'

REC_SETTINGS='{"disableAutoMode":"disable","permissions":{"disableBypassPermissionsMode":"disable","disableAutoMode":"disable"}}'
declare -A RES
run_case() {  # run_case <id> <description> <extra --settings JSON or ""> [claude args…]
  local id="$1" desc="$2" extra="$3"; shift 3
  [ -n "$ONLY" ] && [[ "$ONLY" != *",$id,"* ]] && return
  local p="${PROMPT//CASE/$id}"
  local cmd=(claude -p "$p" --model "$MODEL" --output-format stream-json --verbose
             --permission-prompts none --no-session-persistence --max-budget-usd 0.50 "$@" --settings "$(flag_settings "$extra")")
  if [ "$DRY" -eq 1 ]; then printf '[dry-run] %s:' "$id"; printf ' %q' "${cmd[@]}"; echo; return; fi
  echo "… $id  $desc"
  # strip the parent session's env so the child is a clean top-level session
  ( cd "$T" && env -u CLAUDECODE -u CLAUDE_CODE_ENTRYPOINT -u CLAUDE_CODE_SESSION_ID \
        -u CLAUDE_CODE_CHILD_SESSION ${USER_ENV_KEY:+-u "$USER_ENV_KEY"} SMON_CASE="$id" \
        CLAUDE_CODE_ADDITIONAL_DIRECTORIES_CLAUDE_MD=1 \
        timeout 300 "${cmd[@]}" ) >"$T/$id.jsonl" 2>"$T/$id.err"
  local rc=$?
  RES[$id]="$(python3 - "$T" "$id" "$rc" "$USER_ENV_KEY" "$desc" <<'PY'
import json, os, sys
T, cid, rc, ukey, desc = sys.argv[1:6]
init, res = {}, {}
for line in open(f"{T}/{cid}.jsonl", errors="replace"):
    try: j = json.loads(line)
    except Exception: continue
    if j.get("type") == "system" and j.get("subtype") == "init": init = j
    if j.get("type") == "result": res = j
env = {}
ef = f"{T}/env-{cid}.txt"
if os.path.exists(ef):
    for l in open(ef, errors="replace"):
        k, _, v = l.rstrip("\n").partition("=")
        env[k] = v
den = [d.get("tool_input", {}).get("command") for d in (res.get("permission_denials") or [])]
txt = (res.get("result") or "")
cw = "PELICAN-7" in txt.split("CODEWORD=")[-1] if "CODEWORD=" in txt else False
err = open(f"{T}/{cid}.err", errors="replace").read().strip().replace("\n", " ")[:200]
def yn(b): return "yes" if b else "no "
print(" | ".join([
    f"{cid:<3}",
    f"rc={rc}",
    f"mode={init.get('permissionMode','-')}",
    f"touch(project allow)={'RAN' if os.path.exists(f'{T}/p-{cid}') else 'blocked'}",
    f"mkdir(local allow)={'RAN' if os.path.isdir(f'{T}/l-{cid}') else 'blocked'}",
    f"denials={den}",
    f"CLAUDE.md={yn(cw)}",
    f"agent={yn('probe-agent' in (init.get('agents') or []))}",
    f"cmd={yn('probe-cmd' in (init.get('slash_commands') or []))}",
    f"skill={yn('probe-skill' in (init.get('skills') or []) or 'probe-skill' in (init.get('slash_commands') or []))}",
    f"projHook={yn(os.path.exists(f'{T}/.hook-proj-{cid}'))}",
    f"flagHook={yn(bool(env))}",
    f"env user={env.get(ukey,'-') if ukey else 'n/a'} proj={env.get('SMON_PROJ_ENV','-')} local={env.get('SMON_LOCAL_ENV','-')}",
    f"plugins={len(init.get('plugins') or [])}",
    f"cost=${res.get('total_cost_usd',0):.4f}",
] + ([f"stderr: {err}"] if err else [])))
PY
)"
  echo "    ${RES[$id]}"
}

run_case C0 "control: no flag (expect both RAN)" ""
run_case C1 "--setting-sources user" "" --setting-sources user
run_case C2 "--setting-sources '' (no file source at all)" "" --setting-sources ""
run_case C3 "--setting-sources user + --allowedTools 'Bash(touch:*)'" "" --setting-sources user --allowedTools "Bash(touch:*)"
run_case C4 "--setting-sources user + --dangerously-skip-permissions" "" --setting-sources user --dangerously-skip-permissions
run_case C5 "--setting-sources user + --permission-mode bypassPermissions" "" --setting-sources user --permission-mode bypassPermissions
run_case C6 "--setting-sources user + --settings '{permissions.allow:[Bash(touch:*)]}'" '{"permissions":{"allow":["Bash(touch:*)"]}}' --setting-sources user
run_case C7 "--setting-sources user + --settings disableBypassPermissionsMode + --dangerously-skip-permissions" '{"permissions":{"disableBypassPermissionsMode":"disable"}}' --setting-sources user --dangerously-skip-permissions
run_case C8 "--setting-sources project,local (sanity: project/local only)" "" --setting-sources project,local
run_case C9 "--setting-sources '' + --permission-mode auto + --settings disableAutoMode" '{"disableAutoMode":"disable","permissions":{"disableAutoMode":"disable"}}' --setting-sources "" --permission-mode auto
# REC = the recommended isesh injection (README "B — exact arguments"); --dangerously-skip-permissions
# is added on purpose to show it is refused. CLAUDE_CODE_ADDITIONAL_DIRECTORIES_CLAUDE_MD=1 is set below.
run_case REC "recommended: '' + --settings lock + --add-dir cwd (+ a bypass attempt)" "$REC_SETTINGS" --setting-sources "" --add-dir "$T" --dangerously-skip-permissions

[ "$DRY" -eq 1 ] && exit 0

# ── verdicts ────────────────────────────────────────────────────────────────
pass=0; fail=0
chk() {  # chk <id> <label> <python-expr over r (the result line)>
  local id="$1" label="$2" expr="$3"
  [ -z "${RES[$id]:-}" ] && return
  if python3 -c "import sys; r=sys.argv[1]; sys.exit(0 if ($expr) else 1)" "${RES[$id]}"; then
    echo "PASS  $id $label"; pass=$((pass+1)); else echo "FAIL  $id $label"; fail=$((fail+1)); fi
}
echo
chk C0 "control: local allow honoured without flag (mkdir RAN)" "'mkdir(local allow)=RAN' in r"
chk C0 "control: project allow honoured without flag (touch RAN) — needs a TRUSTED --dir; untrusted → Claude Code itself ignores .claude/settings.json allow" "'touch(project allow)=RAN' in r"
chk C1 "--setting-sources user: project+local allows ignored (both denied)" "'=blocked' in r and 'RAN' not in r"
chk C1 "side effect: CLAUDE.md / project agents·commands·skills·hooks·env NOT loaded" "'CLAUDE.md=no' in r and 'agent=no' in r and 'projHook=no' in r and 'proj=-' in r"
chk C1 "--setting-sources user: --settings hook still runs" "'flagHook=yes' in r"
chk C1 "user source still loaded (user env present)" "'env user=-' not in r and 'env user=n/a' not in r"
chk C2 "--setting-sources '': accepted, project+local allows ignored" "'rc=0' in r and 'RAN' not in r"
chk C2 "--setting-sources '': user source dropped too (user env absent)" "'env user=-' in r or 'env user=n/a' in r"
chk C3 "B cannot stop --allowedTools (touch RAN)" "'touch(project allow)=RAN' in r"
chk C4 "B cannot stop --dangerously-skip-permissions (touch RAN)" "'touch(project allow)=RAN' in r"
chk C5 "B cannot stop --permission-mode bypassPermissions (touch RAN)" "'touch(project allow)=RAN' in r"
chk C6 "allow rules in --settings are honoured (inject no allows there)" "'touch(project allow)=RAN' in r"
chk C7 "--settings disableBypassPermissionsMode refuses --dangerously-skip-permissions" "'RAN' not in r"
chk C9 "--settings disableAutoMode keeps the start mode 'default' under '' (user's disableAutoMode is gone)" "'mode=default' in r"
chk REC "recommended args: allows ignored, bypass refused" "'RAN' not in r and 'mode=default' in r"
chk REC "recommended args: CLAUDE.md restored via --add-dir + CLAUDE_CODE_ADDITIONAL_DIRECTORIES_CLAUDE_MD=1" "'CLAUDE.md=yes' in r"
echo "(PASS here = the observed behaviour matches the expectation in the label, including the 'cannot stop' rows.)"
echo "passed $pass, failed $fail"
