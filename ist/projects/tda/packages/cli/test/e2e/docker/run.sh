#!/bin/bash
# Docker e2e against published packages:
#   npm run test:e2e:docker -- <tda-kit version> <expected @ist/tda version>
#
# 1. compile the e2e (harness + scenarios) and stage it with the Dockerfile/entry.sh
# 2. build the image WITHOUT any token, then verify the token is not in `docker history`
#    or the image config
# 3. run the container (--rm --init --name …) with the token on STDIN only (never env/argv);
#    while it runs, verify the container's Config.Env does not contain it
# 4. verify the token is not in the run log before printing it
#
# The token value never appears in any argv: matching uses `grep -F -f <(printf …)`
# (printf is a shell builtin) and it is fed to docker via `< "$TOKEN_FILE"`.
# Cleanup (EXIT/INT/TERM): docker rm -f the container, docker image rm the tag, and remove
# only the staging dir this script created.
set -euo pipefail

USAGE="usage: npm run test:e2e:docker -- <tda-kit version> <expected @ist/tda version>"
KIT="${1:?$USAGE}"
EXPECT_TDA="${2:?$USAGE}"
HERE="$(cd "$(dirname "$0")" && pwd)"
PKG="$(cd "$HERE/../../.." && pwd)"
TOKEN_FILE="${GLPKG_TOKEN_FILE:-$HOME/.config/glpkg/token}"

if [ ! -r "$TOKEN_FILE" ]; then
  echo "[docker-e2e] token file not readable: $TOKEN_FILE (set GLPKG_TOKEN_FILE)" >&2
  exit 2
fi
TOKEN="$(head -n1 "$TOKEN_FILE" | tr -d '\r\n')"
if [ -z "$TOKEN" ]; then echo "[docker-e2e] token file is empty" >&2; exit 2; fi
# has_token <file|-> : true when the token occurs (pattern via process substitution, not argv)
has_token() { grep -aqF -f <(printf '%s\n' "$TOKEN") -- "$@"; }

STAGE="$(mktemp -d /tmp/ie2e-docker.XXXXXX)"
case "$STAGE" in /tmp/ie2e-docker.??????) ;; *) echo "unexpected stage dir $STAGE" >&2; exit 2 ;; esac
ID="$(date +%s)-$$"
TAG="itda-e2e:$ID"
NAME="itda-e2e-$ID-run"
DPID=""
cleanup() {
  [ -n "$DPID" ] && kill "$DPID" 2>/dev/null || true
  docker rm -f "$NAME" >/dev/null 2>&1 || true
  docker image rm -f "$TAG" >/dev/null 2>&1 || true
  rm -rf -- "$STAGE"
}
trap cleanup EXIT
trap 'exit 130' INT
trap 'exit 143' TERM

echo "[docker-e2e] compile e2e"
(cd "$PKG" && node node_modules/typescript/bin/tsc -p tsconfig.test.json)
mkdir -p "$STAGE/e2e"
cp "$PKG/.test-build/test/e2e/harness.js" "$PKG/.test-build/test/e2e/start.e2e.test.js" "$STAGE/e2e/"
cp "$HERE/Dockerfile" "$HERE/entry.sh" "$STAGE/"

echo "[docker-e2e] build image $TAG (no token)"
docker build -q -t "$TAG" "$STAGE" >/dev/null

echo "[docker-e2e] check image history / config for the token"
if docker history --no-trunc "$TAG" | has_token -; then
  echo "[docker-e2e] FAIL: token found in docker history" >&2; exit 1
fi
if docker image inspect "$TAG" | has_token -; then
  echo "[docker-e2e] FAIL: token found in image config" >&2; exit 1
fi
echo "  ok: token not in history or image config"

echo "[docker-e2e] run $NAME (tda-kit $KIT, expect @ist/tda $EXPECT_TDA; token via stdin)"
LOG="$STAGE/run.log"
docker run -i --rm --init --name "$NAME" "$TAG" "$KIT" "$EXPECT_TDA" < "$TOKEN_FILE" > "$LOG" 2>&1 &
DPID=$!
ENV_CHECKED=no
for _ in $(seq 1 120); do
  if docker inspect --format '{{json .Config.Env}}' "$NAME" > "$STAGE/env.json" 2>/dev/null; then
    if has_token "$STAGE/env.json"; then
      echo "[docker-e2e] FAIL: token found in the running container's Config.Env" >&2; exit 1
    fi
    ENV_CHECKED=yes
    break
  fi
  kill -0 "$DPID" 2>/dev/null || break
  sleep 0.5
done
# Host-side view while the container runs: can the HOST user read the container processes'
# environ (where glpkg's npm child carries GITLAB_TOKEN during installs), and does any
# environ readable by the host user contain the token? (rootful docker: container root =
# host root, so a non-root host user is expected to get EACCES.)
H_SAMPLES=0; H_CPIDS=0; H_READABLE=0; H_HITS=0
while kill -0 "$DPID" 2>/dev/null; do
  H_SAMPLES=$((H_SAMPLES + 1))
  for p in $(docker top "$NAME" -eo pid 2>/dev/null | tail -n +2); do
    H_CPIDS=$((H_CPIDS + 1))
    if (: < "/proc/$p/environ") 2>/dev/null; then H_READABLE=$((H_READABLE + 1)); fi
  done
  if grep -laF -f <(printf '%s\n' "$TOKEN") /proc/[0-9]*/environ 2>/dev/null | grep -q .; then
    H_HITS=$((H_HITS + 1))
  fi
  sleep 0.5
done
set +e
wait "$DPID"
RC=$?
set -e
DPID=""
if has_token "$LOG"; then
  echo "[docker-e2e] FAIL: token found in the container log — log withheld" >&2
  exit 1
fi
cat "$LOG"
echo "[docker-e2e] container Config.Env checked: $ENV_CHECKED (token absent)"
echo "[docker-e2e] host view ($(id -un), uid $(id -u)): samples=$H_SAMPLES container-proc-samples=$H_CPIDS" \
  "environ-readable-by-host-user=$H_READABLE host-readable-environ-with-token=$H_HITS"
if [ "$H_HITS" -ne 0 ]; then
  echo "[docker-e2e] FAIL: the token was readable from the host user's view of /proc/*/environ" >&2
  RC=1
fi
if [ "$ENV_CHECKED" != yes ] && [ "$RC" -eq 0 ]; then
  echo "[docker-e2e] FAIL: could not inspect the running container's Config.Env" >&2
  RC=1
fi
echo "[docker-e2e] container exit code: $RC"
exit "$RC"
