# @ist/cli-auth v2 — design & consolidation (Phase C)

Status: core implemented, tests green, **not published** (publish/deploy pending separate approval).
Date: 2026-06-02. Owner: worker `identity-mgr-cliauth`. Approved by `identity-mgr`.

## Goal (consolidation-lens)
3 legacy cli-auth packages → a single `@ist/cli-auth` v2 client. v2 is the **sole
writer** of `~/.ist/credentials.json`, whose `.token` (IST JWT) is the only
transmit token every reader consumes.

## Public API (single surface)
- `loginWithIdP('firebase'): Promise<Credentials>` — programmatic login.
- `login()` / `logout()` / `whoami()` — CLI commands (`ist-auth` bin).
- `readCredentials` / `writeCredentials` / `clearCredentials` — sole writer.
- `getProxyAuthToken(): string | null` — the **single `.token` getter** for all
  readers. Precedence: `IST_SESSION_TOKEN` env (value must be an IST JWT) → `creds.token`.
- `isTokenExpired` / `getTokenExp` / `decodeTokenPayload` — local (unverified) JWT
  pre-checks; authority = identity-api `POST /api/auth/verify`.
- `exchangeProviderToken` / `obtainFirebaseIdToken` — low-level building blocks.
- Transition adapters (`loadCredentials`, `hasValidCredentials`, `isExpired`) — see below.

## Login flow (decision A — embedded loopback)
1. `obtainFirebaseIdToken()` starts a loopback server on `127.0.0.1:9876`, opens
   the browser to the **embedded** login page (Firebase Web SDK loaded from the
   gstatic CDN — never bundled in the CLI), which posts `{ idToken }` to `/callback`.
2. `POST {apiUrl}/api/auth/provider { provider:'firebase', idToken }` →
   `{ uid, token, username|null }`. Canonical IST uid **is** the Firebase sub.
3. If `username` is null → `generateUsername()` + `IdentityClient.registerUsername`.
4. `writeCredentials({ uid, token, username, apiUrl, savedAt })`.

### Convergence seam
`getLoginUrl()` (`IST_LOGIN_URL`) and `getFirebaseConfig()` (`IST_FIREBASE_*`) are
externalized. When the hosted `@ist/identity-react` page ships, point `IST_LOGIN_URL`
at it — `obtainFirebaseIdToken` opens that URL and waits for the same `/callback`
POST, **no code change**. Firebase config values are public (safe to embed) but
remain overridable per-project.

## Credential schema (canonical)
`{ uid, token, username, apiUrl, savedAt }`. Optional `idp`/`device`/`entitlement`
exist for lossless round-trip only — **v2 never populates them** (device = audit
metadata, entitlement authority = license-api). No separate expiry field (JWT exp).
**Read-shim:** legacy `createdAt` (ISO) is migrated to `savedAt` on read and dropped;
next write emits canonical `savedAt`.

## Net reduction map (deletes > adds)
**3 → 1 package**
- `@ist/cli-auth@1.0.x` (anonymous register) → **rewritten** as v2 core.
- `@ist/cli-auth@0.2.x` (loopback :9876 + Firebase popup) → folded in; **deprecate**.
- `@microwiseai/cli-auth@0.3.x` (fork: refresh + license-api sessionToken) → **deprecate**.

**Deleted concepts/code**
- Anonymous `POST /api/auth/register` caller path (retired model).
- `~/.ist/session-token` writer + license-api sessionToken acquisition.
- idToken refresh loop (re-login on expiry instead).
- `deviceToken`-as-auth; device demoted to optional audit metadata field.
- credential `createdAt` field → `savedAt` (single canonical).
- module import side-effect: `main()` now runs only under direct bin invocation
  (`import.meta.url === pathToFileURL(process.argv[1]).href`).

**Added (only)**
- `loginWithIdP` (provider exchange + browser loopback), `getProxyAuthToken` getter,
  read-side transition adapters.

## Transition adapters (★ not permanent)
`loadCredentials` / `hasValidCredentials` / `isExpired` keep legacy 0.2.x **read-side**
consumers (`@ist/sesh`, `@ist/cli`) working during the bump. **Removal: 2026-06-30**
(matches auth-token-contract dual-accept backstop). The `login()` semantic change
(anonymous → interactive Firebase) cannot be hidden by an adapter; `login()` callers
are migrated separately (coordinated by identity-mgr).

## Out of scope (this package)
device endpoints, entitlement/session issuance, identity-react hosted page, and
reader-side retirement of `~/.ist/session-token` / `.npmrc _authToken` direct reads.
