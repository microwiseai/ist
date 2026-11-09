/**
 * Gatekeeper core — SHADOW mode only (passbook design §3.2, §3.4, §3B.1, §11).
 *
 * Every tick (default 3 s):
 *   1. list every live ist session (smon-core createIstSessionSource);
 *   2. capture each screen; a session that is not waiting updates its
 *      reference frame (§3B.1); a waiting one gets its prompt window
 *      (diff against the reference, tail fallback);
 *   3. one waiting episode = one pending: same session + same window hash is
 *      merged (`seen`), a changed window closes the old episode and opens a new one;
 *   4. on open: snapshot + ledger `open` + the gate verdict as ledger `verdict`
 *      (shadow:true). Nothing else.
 *   5. the prompt went away / the session disappeared → ledger `close`
 *      (outcome 'vanished', resolvedBy 'unknown': shadow does not know who answered).
 *
 * The core has NO way to send input: no sender / responder / tmux send-keys /
 * imessenger dependency exists in GatekeeperDeps. Escalations are not sent
 * either (they would be notices); the verdict says what active mode would do.
 * Never throws out of tick(): per-session failures are logged and counted.
 */
export type WaitKind = 'permission' | 'question'
export type GateEffect = 'pass' | 'hold' | 'block' | 'none' | 'cannot-judge'

export interface Identity { name: string; profile?: string; manager?: string }
export interface Request { type: string; target?: string }
export interface Verdict { effect: GateEffect; reason: string; entry?: string | null; scope?: string | null }
export interface WindowLike { text: string; lines: number; omittedLines: number; method: 'diff' | 'tail'; hash: string; full?: string }

/** Ledger writer surface used here (smon-core LedgerStore satisfies it). */
export interface LedgerLike {
  append(event: Record<string, unknown> & { ev: string; ep: string }): void
  snapshot(ep: string, screen: string, tag?: string): string | null
  flush(): Promise<void>
  dropped?: number
}

export interface GatekeeperDeps {
  /** Live session names; null = enumeration failed (keep the previous set). */
  listSessions(): Promise<string[] | null>
  /** Joined, scrollback-including capture of the session's pane; null on failure. */
  capture(session: string): Promise<string | null>
  cliTypeOf(session: string): string | undefined
  /** Waiting for a human? permission / question prompt, else null. */
  waiting(screen: string, cli: string | undefined): WaitKind | null
  resolveRequest(screen: string, cli: string | undefined): Request
  identityOf(session: string): Identity
  judge(session: string, request: Request, who: Identity): Verdict
  extractWindow(reference: string | null, current: string, opts: { fullRef?: string }): WindowLike
  ledger: LedgerLike
  newEpisodeId(): string
  now(): number
  log(msg: string): void
  /** Called when a session is first seen (e.g. register its CLI adapter). */
  onNewSession?(session: string): void | Promise<void>
}

export interface GatekeeperOptions {
  /** Throttle for ledger `seen` events per episode. Default 30 s. */
  seenEveryMs?: number
}

interface OpenEpisode {
  ep: string
  hash: string
  openedAt: number
  seen: number
  seenWritten: number
  lastSeenWriteAt: number
}

export interface GatekeeperStats {
  ticks: number
  sessions: number
  waiting: number
  opened: number
  closed: number
  verdicts: Record<GateEffect, number>
  errors: number
  lastTickAt: string | null
}

export function toolOf(kind: WaitKind, req: Request): string {
  if (kind === 'question') return 'question'
  const t = (req.type ?? '').toLowerCase()
  if (['bash', 'edit', 'write', 'read', 'webfetch'].includes(t)) return t
  if (t.startsWith('mcp')) return t
  return 'other'
}

export class Gatekeeper {
  private known = new Set<string>()
  private reference = new Map<string, string>()
  private open = new Map<string, OpenEpisode>()
  private readonly seenEveryMs: number
  readonly stats: GatekeeperStats = {
    ticks: 0, sessions: 0, waiting: 0, opened: 0, closed: 0,
    verdicts: { pass: 0, hold: 0, block: 0, none: 0, 'cannot-judge': 0 }, errors: 0, lastTickAt: null,
  }

  constructor(private readonly d: GatekeeperDeps, opts: GatekeeperOptions = {}) {
    this.seenEveryMs = opts.seenEveryMs ?? 30_000
  }

  /** Open episodes (session → ep), for status / tests. */
  openEpisodes(): Record<string, string> {
    return Object.fromEntries([...this.open].map(([s, e]) => [s, e.ep]))
  }

  async tick(): Promise<void> {
    this.stats.ticks++
    this.stats.lastTickAt = new Date(this.d.now()).toISOString()
    let list: string[] | null = null
    try { list = await this.d.listSessions() } catch (e) { this.fail('list', e) }
    if (list !== null) {
      const live = new Set(list)
      for (const s of [...this.known]) {
        if (live.has(s)) continue
        this.closeEpisode(s, 'session-gone')
        this.reference.delete(s)
        this.known.delete(s)
      }
      for (const s of list) {
        if (this.known.has(s)) continue
        this.known.add(s)
        try { await this.d.onNewSession?.(s) } catch (e) { this.fail(`new-session ${s}`, e) }
      }
    }
    this.stats.sessions = this.known.size
    let waiting = 0
    for (const s of [...this.known]) {
      try {
        if (await this.observe(s)) waiting++
      } catch (e) {
        this.fail(`session ${s}`, e)
      }
    }
    this.stats.waiting = waiting
  }

  /** Close every open episode (shutdown) and flush the ledger. */
  async shutdown(): Promise<void> {
    for (const s of [...this.open.keys()]) this.closeEpisode(s, 'gatekeeper-stopped')
    await this.d.ledger.flush()
  }

  private fail(where: string, e: unknown): void {
    this.stats.errors++
    this.d.log(`[gatekeeper] ${where}: ${e instanceof Error ? e.message : String(e)}`)
  }

  /** @returns true when the session is waiting. */
  private async observe(session: string): Promise<boolean> {
    const screen = await this.d.capture(session)
    if (screen === null) return this.open.has(session) // unknown: keep state as is
    const cli = this.d.cliTypeOf(session)
    const kind = this.d.waiting(screen, cli)
    if (!kind) {
      this.closeEpisode(session, 'prompt-gone')
      this.reference.set(session, screen)
      return false
    }
    const ref = this.reference.get(session) ?? null
    const win = this.d.extractWindow(ref, screen, {})
    const cur = this.open.get(session)
    const now = this.d.now()
    if (cur && cur.hash === win.hash) {
      cur.seen++
      if (now - cur.lastSeenWriteAt >= this.seenEveryMs && cur.seen > cur.seenWritten) {
        this.d.ledger.append({ ev: 'seen', ep: cur.ep, seen: cur.seen })
        cur.seenWritten = cur.seen
        cur.lastSeenWriteAt = now
      }
      return true
    }
    if (cur) this.closeEpisode(session, 'window-changed')
    this.openEpisode(session, screen, kind, cli, ref, now)
    return true
  }

  private openEpisode(session: string, screen: string, kind: WaitKind, cli: string | undefined, ref: string | null, now: number): void {
    const ep = this.d.newEpisodeId()
    const snap = this.d.ledger.snapshot(ep, screen)
    const win = this.d.extractWindow(ref, screen, snap ? { fullRef: snap } : {})
    const who = this.d.identityOf(session)
    const req: Request = kind === 'question' ? { type: 'question' } : safe(() => this.d.resolveRequest(screen, cli), { type: 'unknown' })
    const verdict: Verdict = kind === 'question'
      ? { effect: 'none', reason: 'question prompt (not a permission request) — judge/human' }
      : safe(() => this.d.judge(session, req, who), { effect: 'cannot-judge', reason: 'gate error' } as Verdict)
    this.d.ledger.append({
      ev: 'open', ep, session,
      ...(who.profile ? { profile: who.profile } : {}),
      ...(who.manager ? { manager: who.manager } : {}),
      ...(cli ? { cli } : {}),
      tool: toolOf(kind, req),
      ...(req.target ? { command: req.target } : {}),
      window: { text: win.text, lines: win.lines, method: win.method, hash: win.hash, omittedLines: win.omittedLines },
      seen: 1,
      ...(snap ? { snap } : {}),
      shadow: true,
    })
    this.d.ledger.append({
      ev: 'verdict', ep, by: 'gate', effect: verdict.effect,
      entry: verdict.entry ?? null, scope: verdict.scope ?? null, reason: verdict.reason, shadow: true,
    })
    this.open.set(session, { ep, hash: win.hash, openedAt: now, seen: 1, seenWritten: 1, lastSeenWriteAt: now })
    this.stats.opened++
    this.stats.verdicts[verdict.effect]++
  }

  private closeEpisode(session: string, why: string): void {
    const cur = this.open.get(session)
    if (!cur) return
    this.open.delete(session)
    if (cur.seen > cur.seenWritten) this.d.ledger.append({ ev: 'seen', ep: cur.ep, seen: cur.seen })
    this.d.ledger.append({ ev: 'close', ep: cur.ep, outcome: 'vanished', resolvedBy: 'unknown', answer: null, waitMs: Math.max(0, this.d.now() - cur.openedAt), why })
    this.stats.closed++
  }
}

function safe<T>(f: () => T, fallback: T): T {
  try { return f() } catch { return fallback }
}
