/**
 * Real gatekeeper dependencies (I/O). The new APIs come from builds that are
 * not pinned yet (smon-core >= 0.4.0: createIstSessionSource, LedgerStore,
 * newEpisodeId; smon-approval >= 0.6.0: extractWindow + passbook-aware
 * evaluateTierD), so they are loaded dynamically and checked: an older install
 * refuses to start with the list of missing exports instead of crashing.
 */
import { execFile } from 'child_process'
import { homedir } from 'os'
import { join } from 'path'
import { getPatternProvider, getPatternProviderFor, detectPermissionRequest } from '@ist/sbot'
import { getSessionCliType, registerProvidersForSessions } from '../cli/patternProvider.js'
import { resolveAuditRequest } from '../cli/auditedHandler.js'
import { createSessionContextResolver } from '../rules/sessionContext.js'
import { createCliNeutralSessionContextResolver } from '../cli/sessionContext.js'
import { PassbookProvider } from '../passbook/provider.js'
import { formatScope } from '../passbook/model.js'
import type { GatekeeperDeps, GateEffect, LedgerLike, Request, WaitKind, WindowLike } from './core.js'

export const REQUIRED = {
  '@ist/smon-core': ['createIstSessionSource', 'LedgerStore', 'newEpisodeId'],
  '@ist/smon-approval': ['extractWindow', 'evaluateTierD', 'AutoApproveRules', 'viewFor'],
} as const

/** Which required exports are missing from the given module namespaces. Pure. */
export function missingExports(mods: Record<string, Record<string, unknown> | null>): string[] {
  const out: string[] = []
  for (const [pkg, names] of Object.entries(REQUIRED)) {
    const m = mods[pkg]
    for (const n of names) {
      let ok = false
      try { ok = !!m && typeof m[n] === 'function' } catch { ok = false }
      if (!ok) out.push(`${pkg}.${n}`)
    }
  }
  return out
}

async function importOrNull(name: string): Promise<Record<string, unknown> | null> {
  try { return (await import(name)) as Record<string, unknown> } catch { return null }
}

/** `tmux capture-pane -p -J -S -300 -t =ist--<s>` (§3B.1); null on failure. */
export function tmuxCapture(session: string): Promise<string | null> {
  return new Promise((resolve) => {
    execFile('tmux', ['capture-pane', '-p', '-J', '-S', '-300', '-t', `=ist--${session}:`], { encoding: 'utf-8', timeout: 5000, maxBuffer: 8 * 1024 * 1024 }, (err, out) => {
      resolve(err ? null : String(out))
    })
  })
}

/** Permission / question prompt via the session's pattern provider (adapter or sbot built-in). */
export function detectWaiting(screen: string, cli: string | undefined): WaitKind | null {
  const p = getPatternProviderFor(cli) ?? getPatternProvider()
  try {
    if (p?.hasPermissionPrompt(screen)) return 'permission'
    if (p?.hasQuestionPrompt(screen)) return 'question'
  } catch { /* fall through */ }
  return null
}

export function mapOutcome(v: { outcome: string; humanOnly?: boolean }): GateEffect {
  if (v.outcome === 'MATCH') return 'pass'
  if (v.outcome === 'DENY') return 'block'
  return v.humanOnly ? 'hold' : 'none'
}

export type LoadResult = { ok: true; deps: GatekeeperDeps; ledgerDir: string } | { ok: false; missing: string[] }

export async function loadRealDeps(opts: { home?: string; log: (m: string) => void }): Promise<LoadResult> {
  const home = opts.home ?? homedir()
  const core = await importOrNull('@ist/smon-core')
  const approval = await importOrNull('@ist/smon-approval')
  const missing = missingExports({ '@ist/smon-core': core, '@ist/smon-approval': approval })
  if (missing.length > 0) return { ok: false, missing }

  const C = core as any
  const A = approval as any
  const ledgerDir = join(home, '.ist', 'smon', 'ledger')
  const ledger: LedgerLike = new C.LedgerStore({ dir: ledgerDir, log: opts.log })
  const source = C.createIstSessionSource({ home })
  const identity = createSessionContextResolver({ home, ttlMs: 30_000 })
  const paths = createCliNeutralSessionContextResolver()

  // Same passbook view as the watch (passbook.json + allow-patterns as fleet pass,
  // hot-reloaded, identity from isesh metadata, script sha256).
  const provider = new PassbookProvider({ home })
  const judge: GatekeeperDeps['judge'] = (session, req: Request) => {
    if (!req.target || req.type === 'unknown') return { effect: 'cannot-judge', reason: 'no request could be extracted from the screen' }
    const pb = provider.forSession(session)
    const v = A.evaluateTierD(
      session,
      { type: req.type, action: req.type === 'bash' ? 'Bash' : req.type, target: req.target, fullMatch: req.target, isQuestion: false },
      {
        passbook: pb.passbook,
        identity: pb.identity,
        passbookContext: pb.passbookContext,
        session: paths(session),
      },
    )
    const hit = v.entry ? provider.entries().find((e) => e.id === v.entry) : undefined
    return {
      effect: mapOutcome(v),
      reason: provider.error ? `${v.reason} (passbook not applied: ${provider.error})` : String(v.reason ?? ''),
      entry: v.entry ?? null,
      scope: hit ? formatScope(hit.scope as any) : null,
    }
  }

  const deps: GatekeeperDeps = {
    listSessions: () => source.list(),
    capture: tmuxCapture,
    cliTypeOf: (s) => getSessionCliType(s),
    waiting: detectWaiting,
    resolveRequest: (screen, cli) => {
      const r = resolveAuditRequest(screen, cli)
      if (r.type !== 'unknown') return r
      const p = detectPermissionRequest(screen, cli)
      return p ? { type: p.type, target: p.target } : r
    },
    identityOf: (s) => identity(s),
    judge,
    extractWindow: (ref, cur, o) => A.extractWindow(ref, cur, o) as WindowLike,
    ledger,
    newEpisodeId: () => C.newEpisodeId(),
    now: Date.now,
    log: opts.log,
    onNewSession: async (s) => { await registerProvidersForSessions([s]) },
  }
  return { ok: true, deps, ledgerDir }
}
