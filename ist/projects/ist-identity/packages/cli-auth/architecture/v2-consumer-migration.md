# @ist/cli-auth v2 — consumer migration spec (`login()` callers) + e2e login smoke

Status: spec for review. Implementation of consumer edits is DEFERRED (separate
instruction). Date: 2026-06-02. Owner: worker `identity-mgr-cliauth`.

## Scope
Two consumers call `@ist/cli-auth` (both declare `^0.2.1`). v2 is a breaking 2.0.0.
The big finding: legacy 0.2.x `login/logout/whoami` were **options-taking,
result-returning** functions; v2's CLI commands are **void + console-printing**.
So the break is wider than the read-side adapters cover.

| Consumer | Repo | dep | login() call site |
|---|---|---|---|
| `@ist/sesh` | `gitlab.com/microwiseai/ist-sesh` (`projects/sesh/packages/cli`) | `^0.2.1` (dynamic import) | `src/cli.ts:391` |
| `@ist/cli` | `gitlab.com/microwiseai/ist-cli` (`projects/ist-cli/packages/cli`) | `^0.2.1` (static import) | `src/bin/ist.ts:34` |

## Legacy 0.2.x surface the consumers rely on (the real contract to break)
- `login({ force?: boolean }) => Promise<{ success: boolean; user?: { uid; email; displayName } }>`
- `logout() => Promise<{ success: boolean }>` (consumers do `const result = await logout()`)
- `whoami() => Promise<result>` / `whoami() => result` (consumers read the return)
- `hasValidCredentials() => boolean`, `loadCredentials() => creds|null`, `isExpired(creds) => boolean`

## v2 surface (what we now provide)
- `loginWithIdP('firebase') => Promise<Credentials>` (`Credentials = {uid,token,username,apiUrl,savedAt}` — **no email/displayName**, PII not stored)
- `login() => Promise<void>` (CLI wrapper; prints; sets `process.exitCode`)
- `logout() => Promise<void>`, `whoami() => Promise<void>` (CLI wrappers; print; void)
- `readCredentials()/writeCredentials()/clearCredentials()`
- compat: `loadCredentials()/hasValidCredentials()/isExpired()` (read-side, removal 2026-06-30)

## Per-symbol migration matrix

| Symbol | Covered by v2 compat? | Consumer action |
|---|---|---|
| `loadCredentials` | ✅ yes (alias) | none |
| `hasValidCredentials` | ✅ yes | none |
| `isExpired` | ✅ yes | none |
| `login` | ❌ NO — signature + return + semantics change | **edit call site** |
| `logout` | ⚠️ partial — runs, but returns void not `{success}` | edit if return value used |
| `whoami` | ⚠️ partial — runs, but returns void not result | edit if return value used |

### A. `@ist/sesh` — `src/cli.ts`
- **`login` (line 391)** — `await login({ force: options.force })`.
  - The `--force` option no longer exists; v2 `login()` already early-returns if
    already logged in. Migrate to:
    ```ts
    const { login } = await import('@ist/cli-auth');  // CLI wrapper (prints, void)
    await login();
    // OR programmatic, if sesh wants to control output:
    // const { loginWithIdP } = await import('@ist/cli-auth');
    // const creds = await loginWithIdP('firebase');
    ```
  - `--force` handling: either drop the flag, or implement as `logout()` + `login()`
    in the sesh command (v2 has no force param). **Decision needed** (recommend: drop flag).
  - UX: interactive browser login is acceptable — this is the explicit `isesh auth login` subcommand.
- **`logout` (line 408)** — `await logout()`; if the `result` is inspected, switch to
  `const { clearCredentials, readCredentials } = ...` or ignore the (now void) return.
- **`whoami` (line 426)** — `const result = whoami()` reads the return → migrate to
  `const creds = readCredentials()` and format locally (v2 `whoami()` prints, returns void).
- **read-side (lines 451–457)** — `hasValidCredentials/loadCredentials/isExpired`: **no change** (compat).
- **Tests**: `src/auth.test.ts:46-72` mocks `login` as returning `{success:true}` and
  asserts `login` called with `{force}` (lines 84–94). Update mock to the new
  signature/return and drop the `force` assertions.

### B. `@ist/cli` — `src/bin/ist.ts` + `src/index.ts`
- **`login` (ist.ts:34)** — `const result = await login({ force }); if (result.success) {...}`
  then **license auto-provision** (lines 39–53) using `result.user.{uid,email,displayName}`.
  - This is the hardest call site. v2 returns `Credentials` (uid + username only, **no
    email/displayName**). Migration:
    ```ts
    import { loginWithIdP } from '@ist/cli-auth';
    const creds = await loginWithIdP('firebase');   // throws on failure
    await provisionUserLicense({ uid: creds.uid /* email/displayName unavailable */ });
    ```
  - ★ **Cross-team blocker**: `provisionUserLicense` currently needs `email`/`displayName`.
    v2 deliberately does not store PII. Options: (1) license-api keys provisioning by
    `uid` only (preferred — uid is the canonical key); (2) fetch email/displayName at
    runtime from Firebase during the login flow and pass through. → **coordinate with
    license-mgr** before editing this call site.
- **`logout` (ist.ts:69)** — `const result = await logout()` uses `result.success`;
  migrate to `clearCredentials()` + local success handling, or treat void return.
- **`whoami` (ist.ts:90)** — `const result = await whoami()` reads return → use
  `readCredentials()` and format locally.
- **`src/index.ts:15`** re-exports `{ login, logout, whoami, loadCredentials, hasValidCredentials }`.
  Re-exports still resolve under v2 (compat covers the read pair). But downstream
  programmatic users of `@ist/cli`'s `login/logout/whoami` inherit the void/return break.
  Recommend re-export `loginWithIdP` too and document the change.
- **Tests**: none found that mock `@ist/cli-auth`.

### Direct file access
Neither consumer reads `~/.ist/session-token` or `.npmrc _authToken` directly — both
go through `@ist/cli-auth`. ✅ Nothing to retire on their side.

## Sequencing recommendation
1. Publish v2 (after smoke + approval) under a tag, do NOT move `latest` yet.
2. Resolve the license-api `provisionUserLicense` PII question (license-mgr) — gates @ist/cli.
3. Edit @ist/sesh (simpler: no license chain) → bump dep → test.
4. Edit @ist/cli (login + license provision + logout/whoami return shapes) → bump dep → test.
5. Promote `latest`; remove compat adapters by 2026-06-30.

---

## e2e login smoke plan (gate before publish)

Goal: minimally confirm the `loginWithIdP` real path (provider exchange + credentials
write) and the getter, with the browser part verified manually.

### S1 — automated (no browser): provider exchange + credentials write
Inject a stub idToken-source and hit the LIVE identity-api, asserting the credential file.
```bash
# Requires a valid Firebase idToken for project integrated-session (TEST_ID_TOKEN).
node --input-type=module -e '
  import { exchangeProviderToken } from "@ist/cli-auth";
  const r = await exchangeProviderToken(process.env.IST_API_URL, "firebase", process.env.TEST_ID_TOKEN);
  console.log(JSON.stringify(r));            // expect {uid, token, username|null}
'
# then verify writeCredentials wrote canonical schema + getProxyAuthToken returns .token
```
Assert: `uid` == Firebase sub, `token` is a JWT whose payload.uid == uid, file mode 0600,
fields exactly `{uid,token,username,apiUrl,savedAt}`.

### S2 — token authority round-trip (live)
`POST {IST_API_URL}/api/auth/verify` with `Authorization: Bearer <token>` → expect `200 {uid}`
matching; bad token → `401`. Confirms the written `.token` is accepted by the contract verifier.

### S3 — getter precedence
`IST_SESSION_TOKEN=x getProxyAuthToken()` → `x`; unset → `creds.token`; no creds → `null`.
(Already unit-tested; re-confirm against a real file.)

### S4 — full interactive (MANUAL, browser)
Run `node dist/index.js login` on a machine with a browser:
- browser opens to `http://127.0.0.1:9876/`, Google sign-in completes,
- terminal prints "Logged in successfully" with uid/username,
- `~/.ist/credentials.json` contains canonical schema (0600),
- `node dist/index.js whoami` shows the identity, `logout` clears it.
Record: screenshot/console capture; note Firebase project = `integrated-session`.

### S5 — negative
Port 9876 busy → clear error; login timeout path; already-logged-in early return.

Blocking gate for publish: S1+S2 pass automated, S4 manually verified once.

---

## FINALIZED EDIT DIFFS — PII-free call sites (implementation deferred)

★ Correction to the matrix above: **both `whoami` commands display `result.user.email`
and `result.user.displayName`** (PII). v2 stores neither. So the whoami migration is
mechanically a void-return fix BUT also drops the email/name from output. Recommended
PII-free behavior: show `username` + `uid` instead. (Runtime-Firebase PII fetch is
possible but out of scope and re-introduces PII — not recommended.) Flagged below.

Migrations use the v2 PROGRAMMATIC API (readCredentials/clearCredentials/loginWithIdP),
NOT v2's console wrappers, to avoid double output (consumers print their own messages).

### sesh — `projects/sesh/packages/cli/src/cli.ts`

**(a) login (lines 384–392) — drop `--force` (v2 has no force; already-logged-in early-returns):**
```diff
 authCmd
   .command('login')
-  .description('Login with Google OAuth')
-  .option('--force', 'Force re-authentication even if already logged in')
-  .action(async (options) => {
+  .description('Login with Google (opens browser)')
+  .action(async () => {
     try {
       const { login } = await import('@ist/cli-auth');
-      await login({ force: options.force });
+      await login();            // v2: interactive browser login; prints result; void
```

**(b) logout (lines 402–417) — NO CHANGE.** It ignores the return value; v2 `logout()`
runs and prints. Leave as-is. (Listed for completeness.)

**(c) whoami (lines 419–444) — void-return + PII drop:**
```diff
   .action(async (options) => {
     try {
-      const { whoami } = await import('@ist/cli-auth');
-      const result = whoami();
-      if (options.json) {
-        console.log(JSON.stringify(result, null, 2));
-      } else if (result.loggedIn && result.user) {
-        console.log(`Logged in as: ${result.user.email}`);
-        if (result.user.displayName) console.log(`Name: ${result.user.displayName}`);
-        if (result.expired) console.log('⚠️  Session expired. Run: isesh auth login --force');
-      } else {
+      const { readCredentials, isTokenExpired } = await import('@ist/cli-auth');
+      const creds = readCredentials();
+      if (options.json) {
+        console.log(JSON.stringify(creds, null, 2));
+      } else if (creds) {
+        console.log(`Logged in as: ${creds.username}`);   // ★ was email (PII, not stored in v2)
+        console.log(`uid: ${creds.uid}`);
+        if (isTokenExpired(creds.token)) console.log('⚠️  Session expired. Run: isesh auth login');
+      } else {
         console.log('Not logged in. Run: isesh auth login');
       }
```

**(d) status (lines 446–470) — NO CHANGE** (read-side compat). Optional cosmetic: the
"login --force" hint strings elsewhere → "login".

**(e) tests `src/auth.test.ts`:**
- `mockLogin` (l.46): now `vi.fn().mockResolvedValue(undefined)`; assertions (l.84–88)
  `toHaveBeenCalledWith({ force: undefined })` → `toHaveBeenCalled()`; **delete** the
  `--force` test (l.90–94).
- whoami test: the command no longer imports `whoami`; add a `readCredentials` mock
  (returning `{uid,token,username,apiUrl,savedAt}`) to the `vi.mock('@ist/cli-auth', …)`
  block (l.65–72) and assert on `username`/`uid` output.

### ist-cli — `projects/ist-cli/packages/cli/src/bin/ist.ts`

**(a) logout (lines 64–83) — void-return; preserve license clearing:**
```diff
+import { login, logout, whoami, readCredentials, clearCredentials } from '@ist/cli-auth';
 ...
   .action(async () => {
     try {
-      const result = await logout();
-      if (result.success) {
-        console.log(chalk.green('✓') + ' Logged out');
-        // Also clear license
-        if (deleteLicense()) {
-          console.log(chalk.gray('  License cleared'));
-        }
-      } else {
-        console.log(chalk.yellow('!') + ` ${result.message}`);
-      }
+      const had = readCredentials() !== null;
+      clearCredentials();
+      if (had) {
+        console.log(chalk.green('✓') + ' Logged out');
+        if (deleteLicense()) console.log(chalk.gray('  License cleared'));
+      } else {
+        console.log(chalk.yellow('!') + ' Not logged in');
+      }
```
(Uses `clearCredentials()` instead of v2 `logout()` to avoid the wrapper's own print.)

**(b) whoami (lines 85–114) — void-return + PII drop; keep license display:**
```diff
   .action(async () => {
     try {
-      const result = await whoami();
-      if (result.loggedIn && result.user) {
-        console.log(chalk.cyan('Email:'), result.user.email);
-        if (result.user.displayName) {
-          console.log(chalk.cyan('Name:'), result.user.displayName);
-        }
+      const creds = readCredentials();
+      if (creds) {
+        console.log(chalk.cyan('User:'), creds.username);   // ★ was Email (PII, not stored in v2)
+        console.log(chalk.cyan('uid:'), creds.uid);
         // Show license status
         const license = loadLicense();
         ... (unchanged) ...
       } else {
         console.log(chalk.yellow('Not logged in'));
         console.log(chalk.gray('Run: ist login'));
       }
```

**(c) login (lines 28–62) — DEFERRED** (license auto-provision needs email/displayName;
license-mgr PII decision pending). Not edited in this round.

### ist-cli — `projects/ist-cli/packages/cli/src/index.ts:15`
```diff
-export { login, logout, whoami, loadCredentials, hasValidCredentials } from '@ist/cli-auth';
+export {
+  login, loginWithIdP, logout, whoami,
+  loadCredentials, hasValidCredentials, readCredentials, clearCredentials,
+} from '@ist/cli-auth';
```
Note: programmatic users of the re-exported `login/logout/whoami` inherit the
options/return-shape break (now void/interactive). Document in @ist/cli changelog.

## Net classification (after reading the code)
- **No change**: sesh logout; sesh status; all read-side helpers.
- **PII-free edits (diffs above, ready to apply on approval)**: sesh login (drop --force),
  sesh whoami, sesh tests, ist-cli logout, ist-cli whoami, ist-cli index re-export.
  ⚠️ whoami edits change OUTPUT (username/uid instead of email/name) — product-visible.
- **Deferred (license-mgr PII decision)**: ist-cli login auto-provision.
