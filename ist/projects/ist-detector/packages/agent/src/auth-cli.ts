/**
 * `detector-agent login | logout | whoami` — thin, expiry-aware wrapper around
 * @microwiseai/cli-auth.
 *
 * Why a wrapper: cli-auth's `login()` answers "Already logged in" whenever a
 * credentials file EXISTS, even if its JWT expired (incident 2026-09-30), and
 * `whoami()` never shows expiry. Rather than fork cli-auth, we decide here:
 *
 *   login   — stored token missing / undecodable / expired (≤ 60s skew) → re-auth
 *             via cli-auth `loginWithIdP` (overwrites the credentials file).
 *             Valid token → unchanged legacy behaviour (cli-auth `login()`).
 *             `--force` → always re-auth.
 *   whoami  — cli-auth `whoami()` + a token line (expiry / time left). Exit 1
 *             when the token is expired or undecodable (and when not logged in,
 *             as before). "Expires soon" is a warning, exit 0.
 *   logout  — unchanged passthrough.
 *
 * Local decode only (no signature check). The token value is never printed.
 */

import { getTokenStatus, needsReauth, describeTokenStatus, LOGIN_EXPIRY_SKEW_SEC, type TokenStatus } from './token-status.js'

export interface AuthModule {
  login?: () => unknown
  logout?: () => unknown
  whoami?: () => unknown
  loginWithIdP?: (provider?: string) => Promise<{ uid: string; username: string; apiUrl?: string }>
  readCredentials?: () => { token?: string; username?: string } | null
}

export interface AuthCliDeps {
  auth: AuthModule
  nowMs?: number
  log?: (m: string) => void
  error?: (m: string) => void
}

/** Returns the process exit code. */
export async function runAuthCommand(cmd: 'login' | 'logout' | 'whoami', args: string[], deps: AuthCliDeps): Promise<number> {
  const { auth } = deps
  const log = deps.log ?? ((m: string) => console.log(m))
  const error = deps.error ?? ((m: string) => console.error(m))

  const passthrough = async (name: 'login' | 'logout' | 'whoami'): Promise<number> => {
    const fn = auth[name]
    if (typeof fn !== 'function') {
      error(`[detector-agent] auth module is installed but exposes no '${name}' command.`)
      return 1
    }
    const before = process.exitCode
    process.exitCode = undefined
    await fn()
    const code = typeof process.exitCode === 'number' ? process.exitCode : 0
    process.exitCode = before
    return code
  }

  const storedStatus = (opts: { skewSec?: number } = {}): TokenStatus => {
    let token: string | undefined
    try { token = auth.readCredentials?.()?.token } catch { token = undefined }
    return getTokenStatus(token, { nowMs: deps.nowMs, skewSec: opts.skewSec })
  }

  if (cmd === 'logout') return passthrough('logout')

  if (cmd === 'whoami') {
    const code = await passthrough('whoami')
    if (code !== 0) return code // not logged in — cli-auth already explained
    const st = storedStatus()
    const line = `  ${describeTokenStatus(st)}`
    if (st.state === 'expired' || st.state === 'malformed' || st.state === 'missing') {
      error(line)
      return 1
    }
    if (st.state === 'expiring') error(line)
    else log(line)
    return 0
  }

  // login
  const force = args.includes('--force') || args.includes('-f')
  const st = storedStatus({ skewSec: LOGIN_EXPIRY_SKEW_SEC })
  const hasCreds = (() => { try { return !!auth.readCredentials?.() } catch { return false } })()

  // No stored credentials, or a valid token without --force → legacy cli-auth path.
  if (!hasCreds || (!force && !needsReauth(st))) return passthrough('login')

  if (typeof auth.loginWithIdP !== 'function') {
    error('[detector-agent] auth module does not support re-authentication (loginWithIdP missing). Run `detector-agent logout` then `detector-agent login`.')
    return 1
  }
  log(force
    ? 'Re-authenticating (--force)…'
    : `Stored session is not usable (${describeTokenStatus(st)}). Re-authenticating…`)
  try {
    const creds = await auth.loginWithIdP('firebase')
    log('Logged in successfully!')
    log(`  uid:      ${creds.uid}`)
    log(`  username: ${creds.username}`)
    if (creds.apiUrl) log(`  api:      ${creds.apiUrl}`)
    log(`  ${describeTokenStatus(storedStatus())}`)
    return 0
  } catch (err) {
    error(`Login failed: ${err instanceof Error ? err.message : String(err)}`)
    return 1
  }
}
