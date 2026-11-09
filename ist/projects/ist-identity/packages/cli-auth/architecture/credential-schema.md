# Credential schema — additive extension (Phase A2)

Status: implemented (additive, backward compatible). Date: 2026-06-01.

## What changed
`Credentials` (`src/credentials.ts`) was extended from the v1.0.0 anonymous core
toward the consolidated single-credential schema (`~/.ist/credentials.json`).

- **Required (unchanged):** `uid`, `token` (IST JWT), `username`, `apiUrl`, `createdAt`.
- **Added, all optional:**
  - `idp?: IdpLink` — external identity-provider link (Firebase/Google: `provider`, `sub`, `email`, `displayName`, `idToken`, `refreshToken`, `expiresAt`).
  - `device?: DeviceInfo` — `machineId`, `hostname`, `platform`, `username`.
  - `deviceToken?: string` — IST device token issued by the backend.
  - `entitlement?: Entitlement` — `sessionToken`, `sessionExpiresAt`, `allowed`, `plan`, `licenseKey`.
  - `savedAt?: number` — epoch ms last saved.

## Why backward compatible
- New fields are all optional → existing callers that construct/read the core
  five fields keep type-checking and running unchanged.
- `readCredentials()` returns the parsed object verbatim (only validates
  `uid`/`token`/`username`), and `writeCredentials()` serializes the whole
  object — so unknown/new fields **round-trip** without loss already.

## Scope notes (not in this change)
- No backend, IdP-link, device, or entitlement *logic* is added here — type/shape only.
- `src/index.ts` now also named-exports `login/logout/whoami/showUsername/changeUsername`
  (A1). CLI behavior is unchanged; `main()` still runs when invoked as the `ist-auth` bin.
  Caveat: importing the module programmatically still triggers `main()` (pre-existing
  v1.0.0 design) — guarding that is deferred to the Phase C v2 client rework.

Reference: `.investigation/round2/01-consolidation-plan.md` §1, `15-cliauth-code.md` (c).
