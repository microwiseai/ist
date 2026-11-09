#!/bin/bash
# Container entrypoint: install the PUBLISHED kit the user way, then run the itda e2e
# against the installed itda.  Usage (via run.sh): <tda-kit version> <expected @ist/tda version>
#
# Token handling: the token arrives on STDIN only (`docker run -i … < token-file`), so it is
# never in the container's Config.Env or /proc/1/environ. It is kept in an unexported shell
# variable, written to this container's own npm/glpkg config (never echoed, no `set -x`), and
# the credential files are deleted before the e2e runs; then all of /root and the environ of
# PID 1 / this shell are scanned for it. The container is --rm.
set -euo pipefail
set +x

KIT="${1:?usage: entry.sh <tda-kit version> <expected @ist/tda version>}"
EXPECT_TDA="${2:?usage: entry.sh <tda-kit version> <expected @ist/tda version>}"
GROUP_ID=110834981 # microwiseai
REG="https://gitlab.com/api/v4/groups/${GROUP_ID}/-/packages/npm/"

if printenv GLPKG_TOKEN >/dev/null 2>&1; then
  echo "[e2e] refusing: a token was passed via the environment; pass it on stdin" >&2
  exit 2
fi
TOK=""
IFS= read -r TOK || true
TOK="${TOK%$'\r'}"
exec </dev/null # nothing after this may read the token stream
if [ -z "$TOK" ]; then
  echo "[e2e] no token on stdin (run.sh passes it with docker run -i < token-file)" >&2
  exit 2
fi
has_token() { grep -aqF -f <(printf '%s\n' "$TOK") -- "$@"; }

# ── install-time environ exposure sampler ────────────────────────────────────────────────
# KNOWN LIMITATION (glpkg-side, not fixable in this harness):
#   `glpkg install -g` (@glpkg/cli 0.16.x, NpmEcosystemAdapter.materializeInstallEnv) writes a
#   temp .npmrc with `${GITLAB_TOKEN}` and passes the token to the child `npm` as env
#   GITLAB_TOKEN, so it is readable in /proc/<pid>/environ of that npm and its `sh` children
#   WHILE the install runs (same uid / root only; never argv).
#   In this harness that path is taken only by the bootstrap step `glpkg install -g
#   @microwiseai/skit`. The path under test — `skit install @ist/tda-kit` installing @ist/tda
#   and the other deps — goes through skit's own installGitlabBatch: the token is written to a
#   temp .npmrc inside a 0700 mkdtemp dir (removed afterwards) and is NOT put in npm's env
#   (tda-kit declares no components.clis, which would route via `glpkg install -g`).
# The sampler below measures this per install step and prints which process / env var NAME held
# the token (never the value). The container is --rm and docker is rootful (container root =
# host root), so a non-root host user cannot read these environs; run.sh measures that view.
ENVPAT="$(mktemp /dev/shm/itda-e2e-envpat.XXXXXX)"
chmod 600 "$ENVPAT"
printf '%s\n' "$TOK" > "$ENVPAT"
SAMPLER=""
SAMPLE_LOG=""
sampler_start() {
  SAMPLE_LOG="$(mktemp /dev/shm/itda-e2e-env.XXXXXX)"
  (
    set +e +o pipefail # processes come and go mid-read; never let errexit kill the sampler
    while :; do
      hit=0
      for e in /proc/[0-9]*/environ; do
        if grep -qaF -f "$ENVPAT" -- "$e" 2>/dev/null; then
          p="${e#/proc/}"; p="${p%/environ}"
          c="$(cat "/proc/$p/comm" 2>/dev/null || echo '?')"
          # variable NAMES whose value contains the token (the value itself is never printed)
          v="$(tr '\0' '\n' < "$e" 2>/dev/null | grep -aF -f "$ENVPAT" | cut -d= -f1 | sort -u | paste -sd, -)"
          echo "$c $v" >> "$SAMPLE_LOG"
          hit=1
        fi
      done
      echo "# $hit" >> "$SAMPLE_LOG"
      sleep 0.2
    done
  ) &
  SAMPLER=$!
}
sampler_stop() { # $1 = step label
  kill "$SAMPLER" 2>/dev/null || true
  wait "$SAMPLER" 2>/dev/null || true
  local ticks exposed
  ticks="$(grep -c '^# ' "$SAMPLE_LOG" || true)"
  exposed="$(grep -c '^# 1' "$SAMPLE_LOG" || true)"
  echo "  [environ-exposure] $1: samples=$ticks samples-with-token=$exposed"
  grep -v '^#' "$SAMPLE_LOG" | sort | uniq -c | sed 's/^/    holder (count proc env-var): /' || true
  rm -f -- "$SAMPLE_LOG"
}

umask 077
mkdir -p /root/.config/glpkg
printf '%s' "$TOK" > /root/.config/glpkg/token
{
  printf '@glpkg:registry=%s\n' "$REG"
  printf '@ist:registry=%s\n' "$REG"
  printf '@microwiseai:registry=%s\n' "$REG"
  printf '//gitlab.com/api/v4/groups/%s/-/packages/npm/:_authToken=%s\n' "$GROUP_ID" "$TOK"
} > /root/.npmrc
umask 022

step() { echo "[e2e] $*"; }

step "install glpkg (npm -g @glpkg/cli)"
sampler_start
npm install -g @glpkg/cli --no-fund --no-audit --loglevel=error
sampler_stop "npm install -g @glpkg/cli"
step "install skit (glpkg install -g @microwiseai/skit)"
sampler_start
glpkg install -g @microwiseai/skit --group microwiseai
sampler_stop "glpkg install -g @microwiseai/skit"
step "skit config set gitlabGroup microwiseai (one-time user setup)"
skit config set gitlabGroup microwiseai
step "skit install @ist/tda-kit@${KIT} (real install path, global deps included)"
sampler_start
skit install "@ist/tda-kit@${KIT}" -y
sampler_stop "skit install @ist/tda-kit@${KIT}"
rm -f -- "$ENVPAT"

step "installed versions"
ITDA="$(command -v itda || true)"
if [ -z "$ITDA" ]; then echo "[e2e] FAIL: itda not on PATH after skit install" >&2; exit 1; fi
ITDA_VERSION="$(itda --version)"
echo "  itda: $ITDA ($ITDA_VERSION)"
npm ls -g --depth=0 2>/dev/null | grep -E "@ist/(tda|sesh|istate|messenger-cli|loggable-cli)@" || true
if [ "$ITDA_VERSION" != "$EXPECT_TDA" ]; then
  echo "[e2e] FAIL: itda --version is $ITDA_VERSION, expected $EXPECT_TDA" >&2
  exit 1
fi
for p in tda-manager tda-worker; do
  [ -f "/root/.ist/profiles/$p.md" ] || { echo "[e2e] FAIL: profile $p not installed by skit" >&2; exit 1; }
done
grep -q "itda start" /root/.ist/profiles/tda-manager.md \
  || { echo "[e2e] FAIL: installed tda-manager profile does not mention itda start" >&2; exit 1; }

# scan_fs: files on / (-xdev, without /proc and /sys) that contain the token.
# xargs runs grep in batches, so the pattern must be a real file (a <(...) pipe is read once):
# a mode-600 file on /dev/shm, excluded from the scan and removed right after.
scan_fs() {
  local pat
  pat="$(mktemp /dev/shm/itda-e2e-pat.XXXXXX)"
  chmod 600 "$pat"
  printf '%s\n' "$TOK" > "$pat"
  find / -xdev \( -path /proc -o -path /sys -o -path "$pat" \) -prune -o -type f -print0 2>/dev/null \
    | xargs -0 -r grep -laF -f "$pat" -- 2>/dev/null || true
  rm -f -- "$pat"
}

step "scan positive control: the credential files must be found before they are deleted"
CONTROL="$(scan_fs)"
for f in /root/.npmrc /root/.config/glpkg/token; do
  if ! printf '%s\n' "$CONTROL" | grep -qxF -- "$f"; then
    echo "[e2e] FAIL: scan did not find $f (scan is not working)" >&2
    exit 1
  fi
done
echo "  ok: scan finds the token in /root/.npmrc and /root/.config/glpkg/token"

step "drop registry credentials before running the e2e"
rm -f /root/.npmrc /root/.config/glpkg/token
step "scan the whole filesystem (/, -xdev, without /proc and /sys) and process environ for the token"
LEAKS="$(scan_fs)"
if [ -n "$LEAKS" ]; then
  echo "[e2e] FAIL: token still present in:" >&2
  printf '  %s\n' $LEAKS >&2
  exit 1
fi
for f in /proc/1/environ /proc/$$/environ; do
  if has_token "$f"; then echo "[e2e] FAIL: token found in $f" >&2; exit 1; fi
done
TOK=""
unset TOK
echo "  ok: token not in any file on / (-xdev, /proc /sys excluded), not in /proc/1/environ or /proc/$$/environ"

step "run e2e (ITDA_BIN=$ITDA)"
ITDA_BIN="$ITDA" ITDA_E2E_PROFILES_DIR=/root/.ist/profiles \
  node --test --test-concurrency=1 /opt/itda-e2e/start.e2e.test.js
step "PASS"
