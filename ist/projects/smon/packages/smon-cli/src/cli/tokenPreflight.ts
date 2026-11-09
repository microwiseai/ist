/**
 * smon watch token preflight: decode the IST JWT exp locally before starting.
 *
 * Incident 2026-09-30: every smon started after the token expired connected,
 * printed "Connected / Subscribed", and was blind. The server refuses the reader
 * connection for an expired token, and detector-client swallowed the error.
 *
 * Policy (smon-mgr decision):
 *   - expired      → refuse to start (exit 1) + "detector-agent login" guidance.
 *                    Only bypass: --allow-expired-token.
 *   - ≤3 days left → warn, continue.
 *   - undecodable / no exp / missing token → warn, continue.
 *
 * The token is read through @ist/connection-config getToken(), the canonical
 * reader order (env IST_SESSION_TOKEN → ~/.ist/credentials.json .token → legacy).
 * Only exp/iat are printed; the token value never is.
 *
 * The decode/assessment lives in @ist/smon-core (single implementation shared
 * with the runtime AuthGuard) and is loaded lazily, as promptCore does. An OLDER
 * smon-core without it must not take down every smon command through ESM linking.
 */

import type * as SmonCore from '@ist/smon-core'

export type AuthCore = Pick<typeof SmonCore, 'assessToken' | 'describeTokenTimes' | 'formatRemaining'>

const REQUIRED: Array<keyof AuthCore> = ['assessToken', 'describeTokenTimes', 'formatRemaining']

/** Load the token-assessment API from @ist/smon-core, or null if the installed core lacks it. Never throws. */
export async function loadAuthCore(
  importer: () => Promise<unknown> = () => import('@ist/smon-core')
): Promise<AuthCore | null> {
  try {
    const mod: any = await importer()
    const ok = REQUIRED.every((k) => {
      try { return typeof mod?.[k] === 'function' } catch { return false }
    })
    return ok ? (mod as AuthCore) : null
  } catch {
    return null
  }
}

export interface PreflightLine {
  level: 'error' | 'warn' | 'info'
  text: string
}

export interface PreflightResult {
  /** false → the caller must exit(1). */
  ok: boolean
  lines: PreflightLine[]
}

export const RELOGIN_CMD = 'detector-agent login'

/**
 * Pure decision: token + clock → allow/refuse + messages. `core` null means the
 * installed smon-core has no token API: warn and continue (we cannot judge, so we
 * do not refuse).
 */
export function evaluateTokenPreflight(
  token: string | undefined,
  opts: { allowExpired: boolean; core: AuthCore | null; now?: number }
): PreflightResult {
  const { core, allowExpired } = opts
  if (!core) {
    return {
      ok: true,
      lines: [{ level: 'warn', text: '⚠️  Token preflight skipped: installed @ist/smon-core has no token check (update @ist/smon-core).' }],
    }
  }
  const a = core.assessToken(token, opts.now ?? Date.now())
  const times = core.describeTokenTimes(a)
  switch (a.kind) {
    case 'expired':
      if (allowExpired) {
        return {
          ok: true,
          lines: [
            { level: 'warn', text: `⚠️  IST session token EXPIRED (${times}) — starting anyway (--allow-expired-token).` },
            { level: 'warn', text: `   The detection-server will refuse the connection: no session status until you run \`${RELOGIN_CMD}\` (smon re-authenticates automatically after login).` },
          ],
        }
      }
      return {
        ok: false,
        lines: [
          { level: 'error', text: `Error: IST session token expired (${times}).` },
          { level: 'error', text: '  The detection-server refuses expired tokens, so smon would receive NO session status (blind monitoring).' },
          { level: 'error', text: `  Fix: run \`${RELOGIN_CMD}\`, then start smon again.` },
          { level: 'error', text: '  (To start anyway: --allow-expired-token. smon then waits and reconnects by itself after login.)' },
        ],
      }
    case 'expiring':
      return {
        ok: true,
        lines: [
          { level: 'warn', text: `⚠️  IST session token expires in ${core.formatRemaining(a.remainingMs)} (${times}). Run \`${RELOGIN_CMD}\` soon; smon will warn again at D-1 and 1h.` },
        ],
      }
    case 'valid':
      return { ok: true, lines: [{ level: 'info', text: `Token:    valid, expires in ${core.formatRemaining(a.remainingMs)} (${times})` }] }
    case 'missing':
      return {
        ok: true,
        lines: [
          { level: 'warn', text: '⚠️  No IST session token found (env IST_SESSION_TOKEN / ~/.ist/credentials.json).' },
          { level: 'warn', text: `   The detection-server may refuse to stream session status. Run \`${RELOGIN_CMD}\`.` },
        ],
      }
    case 'undecodable':
      return { ok: true, lines: [{ level: 'warn', text: '⚠️  Could not decode the IST session token expiry — skipping the expiry check.' }] }
    case 'no-exp':
    default:
      return { ok: true, lines: [{ level: 'warn', text: `⚠️  IST session token has no exp claim (${times}) — skipping the expiry check.` }] }
  }
}

/**
 * Run the preflight: read the token (canonical reader), evaluate, print.
 * Returns false when smon must not start (the caller exits 1).
 */
export async function runTokenPreflight(deps: {
  allowExpired: boolean
  getToken: () => string | undefined
  loadCore?: () => Promise<AuthCore | null>
  out?: (line: string) => void
  err?: (line: string) => void
  now?: number
}): Promise<boolean> {
  const out = deps.out ?? ((l) => console.log(l))
  const err = deps.err ?? ((l) => console.error(l))
  let token: string | undefined
  try {
    token = deps.getToken() ?? undefined
  } catch {
    token = undefined
  }
  const core = await (deps.loadCore ?? (() => loadAuthCore()))()
  const result = evaluateTokenPreflight(token, { allowExpired: deps.allowExpired, core, now: deps.now })
  for (const l of result.lines) (l.level === 'info' ? out : err)(l.text)
  return result.ok
}
