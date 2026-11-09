# cli-auth v2 — manual login e2e smoke (S4) runbook

Publish-gate smoke. Requires a human at a machine WITH a browser + a Google account
for Firebase project `integrated-session`. One run produces `~/.ist/credentials.json`
with a real `.token` (IST JWT) and confirms it passes `/api/auth/verify`.

Prereqs: Node ≥18, network to `gstatic.com` (Firebase Web SDK) and the identity-api.

## Steps

```bash
# 0. Build v2 (feat/cli-auth-v2)
cd <…>/ist-identity/packages/cli-auth
npm ci && npm run build

# (optional) start clean
mv ~/.ist/credentials.json ~/.ist/credentials.json.bak 2>/dev/null || true

# 1. Interactive login — opens the browser to http://localhost:9876
node dist/index.js login --verbose
#    → browser shows "Sign in to IST" → click "Sign in with Google" → pick account
#    → page shows "Success! …", terminal prints:
#        Logged in successfully!
#          uid:      <firebase-sub>
#          username: <name>
#          api:      https://ist-identity-api.sisung-kim1.workers.dev

# 2. Inspect credentials (expect mode 0600; fields uid/token/username/apiUrl/savedAt)
ls -l ~/.ist/credentials.json
cat ~/.ist/credentials.json

# 3. whoami / token getter
node dist/index.js whoami
node -e "import('@ist/cli-auth').then(m=>console.log('proxyToken set:', !!m.getProxyAuthToken()))" \
  --input-type=module 2>/dev/null || \
node --input-type=module -e "import('./dist/index.js').then(m=>console.log('proxyToken set:', !!m.getProxyAuthToken()))"

# 4. ★ Token authority round-trip — .token must verify (auth-token-contract)
TOKEN=$(node -e "console.log(JSON.parse(require('fs').readFileSync(require('os').homedir()+'/.ist/credentials.json','utf8')).token)")
echo "verify status (expect 200):"
curl -s -o /dev/null -w "%{http_code}\n" -X POST \
  https://ist-identity-api.sisung-kim1.workers.dev/api/auth/verify \
  -H "Authorization: Bearer $TOKEN"
echo "verify body (expect {\"uid\":\"<same as credentials.uid>\"}):"
curl -s -X POST https://ist-identity-api.sisung-kim1.workers.dev/api/auth/verify \
  -H "Authorization: Bearer $TOKEN"

# 5. Negative — bad token → 401
curl -s -o /dev/null -w "%{http_code}\n" -X POST \
  https://ist-identity-api.sisung-kim1.workers.dev/api/auth/verify \
  -H "Authorization: Bearer not-a-real-token"   # expect 401

# 6. Logout clears the file
node dist/index.js logout
test -f ~/.ist/credentials.json && echo "STILL PRESENT (fail)" || echo "cleared (ok)"

# restore backup if needed
# mv ~/.ist/credentials.json.bak ~/.ist/credentials.json
```

## Pass criteria
- Step 1 completes; credentials.json written 0600 with exactly {uid,token,username,apiUrl,savedAt}.
- Step 4: HTTP **200** and body `{"uid": "<credentials.uid>"}` (uid == Firebase sub).
- Step 5: **401**.
- Step 6: file removed.

## Known gotchas / fallbacks
- **Authorized domain**: signInWithPopup needs the origin in Firebase Console →
  Authentication → Settings → Authorized domains. `localhost` is default-authorized
  (we open `http://localhost:9876`). If popup is rejected, add `localhost`.
- **Port 9876 busy** → "Port 9876 is in use" error; free it and retry.
- **Headless/SSH (no browser)**: S4 is not runnable; do it on a desktop session.
  S1/S2 (automated provider-exchange + verify) need a real Firebase idToken, which
  only the interactive flow produces — so S4 is the de-facto first real run.
- **Project override** (test only): `IST_FIREBASE_*` / `IST_API_URL` / `IST_LOGIN_URL` env.
