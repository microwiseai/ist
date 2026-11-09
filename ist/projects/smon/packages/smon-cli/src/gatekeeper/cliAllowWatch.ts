/**
 * CLI permission-config watch (passbook design §7: stop "don't ask again"
 * choices from silently piling up in a CLI's own permission files).
 *
 * Files come from the session CLI adapter's permission-config paths (today the
 * smon-approval DEFAULT_CLI_ADAPTER for Claude Code: ~/.claude/settings*.json
 * and **​/.claude/settings*.json). `**​/<rel>` patterns are resolved by walking
 * the scan roots (default ~/manager24) at start and every `rescanMs`; node_modules,
 * VCS / build dirs and hidden dirs are skipped.
 *
 * Every `pollMs` the known files are stat'ed; when the mtime changed the file is
 * re-read and the CLI's allow list (`permissions.allow`) is diffed against the
 * last snapshot. New entries →
 *   - ledger event `cli-allow-added` (file, added entries, counts, notify result)
 *   - notice to each alert target: `[smon] CLI-ALLOW-ADDED <file> +N: <summary>`
 *     (failed sends are retried on later polls, up to `maxAttempts`, and the
 *     outcome is recorded as `cli-allow-notify`).
 * The first sighting of a file is the baseline (no notice) unless it appears
 * after the initial scan with entries (a new file = all entries added).
 *
 * Read-only on the watched files; works the same in shadow mode. Never throws.
 */
import { randomBytes } from 'crypto'
import { sendFailureKind } from '../messenger/cliSend.js'

export interface WatchFs {
  /** mtime of a file, or null when it does not exist / is unreadable. */
  stat(path: string): { mtimeMs: number } | null
  readFile(path: string): string | null
  /** Entries of a directory (empty when unreadable). */
  listDir(path: string): Array<{ name: string; dir: boolean; symlink: boolean }>
}

export interface LedgerSink {
  append(event: Record<string, unknown> & { ev: string; ep: string }): void
}

export interface CliAllowWatchOptions {
  /** Absolute paths or `**​/<rel>` patterns (adapter permission-config paths). */
  patterns: string[]
  /** Roots walked for `**​/` patterns. */
  scanRoots: string[]
  /** Sessions that get the notice (default smon-mgr, general-mgr). */
  alertTo?: string[]
  fs: WatchFs
  ledger: LedgerSink
  /** Deliver a notice; throw / return false on failure (a throw with status 3 = undelivered, or a timeout ETIMEDOUT/SIGTERM = uncertain → no retry). */
  send: (to: string, text: string) => boolean | void
  now?: () => number
  log?: (msg: string) => void
  pollMs?: number
  rescanMs?: number
  maxDepth?: number
  maxDirs?: number
  maxAttempts?: number
  newId?: () => string
}

export const DEFAULT_ALERT_TO = ['smon-mgr', 'general-mgr']
export const SKIP_DIRS = new Set(['node_modules', '.git', 'dist', 'build', 'coverage', '.cache', '.next', '.turbo', 'tmp'])

interface Known { mtimeMs: number | null; allow: Set<string> | null }
interface Pending { id: string; to: string; text: string; attempts: number; nextAt: number }

/** `permissions.allow` string entries of a JSON settings document, or null when unreadable. Pure. */
export function readAllowList(text: string | null): string[] | null {
  if (text === null) return null
  try {
    const j = JSON.parse(text)
    const a = j?.permissions?.allow
    if (a === undefined) return []
    return Array.isArray(a) ? a.filter((x: unknown): x is string => typeof x === 'string') : []
  } catch {
    return null
  }
}

/** `<file> +N: a, b, c …(+k)` with each entry cut to 80 chars. Pure. */
export function formatAlert(file: string, added: string[], show = 3): string {
  const cut = (s: string) => (s.length > 80 ? s.slice(0, 79) + '…' : s)
  const head = added.slice(0, show).map(cut).join(', ')
  const more = added.length > show ? ` …(+${added.length - show})` : ''
  return `[smon] CLI-ALLOW-ADDED ${file} +${added.length}: ${head}${more}`
}

export class CliAllowWatcher {
  private known = new Map<string, Known>()
  private pending: Pending[] = []
  private lastPoll = -Infinity
  private lastScan = -Infinity
  private scanned = false
  private readonly o: Required<Omit<CliAllowWatchOptions, 'log' | 'now' | 'newId'>> & { now: () => number; log: (m: string) => void; newId: () => string }
  readonly stats = { files: 0, scans: 0, alerts: 0, notifyFailures: 0 }

  constructor(opts: CliAllowWatchOptions) {
    this.o = {
      alertTo: DEFAULT_ALERT_TO,
      pollMs: 15_000,
      rescanMs: 10 * 60_000,
      maxDepth: 6,
      maxDirs: 20_000,
      maxAttempts: 5,
      ...opts,
      now: opts.now ?? Date.now,
      log: opts.log ?? (() => {}),
      newId: opts.newId ?? (() => 'cfg_' + randomBytes(4).toString('hex')),
    }
  }

  files(): string[] {
    return [...this.known.keys()].sort()
  }

  /** Call often (e.g. every gatekeeper tick); it throttles itself. Never throws. */
  tick(): void {
    try {
      const t = this.o.now()
      if (t - this.lastScan >= this.o.rescanMs) {
        this.lastScan = t
        this.scan()
      }
      if (t - this.lastPoll >= this.o.pollMs) {
        this.lastPoll = t
        this.poll()
      }
      this.retry(t)
    } catch (e) {
      this.o.log(`[cli-allow-watch] ${e instanceof Error ? e.message : String(e)}`)
    }
  }

  // ── discovery ──

  private scan(): void {
    this.stats.scans++
    const found = new Set<string>()
    const rels: string[] = []
    for (const p of this.o.patterns) {
      if (p.startsWith('**/') && !p.slice(3).includes('*')) rels.push(p.slice(3))
      else if (p.startsWith('/') && !p.includes('*')) found.add(p)
    }
    if (rels.length) {
      let budget = this.o.maxDirs
      const queue: Array<{ dir: string; depth: number }> = this.o.scanRoots.map((dir) => ({ dir: dir.replace(/\/+$/, ''), depth: 0 }))
      while (queue.length && budget-- > 0) {
        const { dir, depth } = queue.shift()!
        for (const rel of rels) {
          const f = `${dir}/${rel}`
          if (this.o.fs.stat(f)) found.add(f)
        }
        if (depth >= this.o.maxDepth) continue
        for (const e of this.o.fs.listDir(dir)) {
          if (!e.dir || e.symlink || e.name.startsWith('.') || SKIP_DIRS.has(e.name)) continue
          queue.push({ dir: `${dir}/${e.name}`, depth: depth + 1 })
        }
      }
      if (budget < 0) this.o.log(`[cli-allow-watch] scan stopped at ${this.o.maxDirs} directories`)
    }
    for (const f of found) {
      if (this.known.has(f)) continue
      const st = this.o.fs.stat(f)
      const allow = readAllowList(this.o.fs.readFile(f))
      if (this.scanned && allow && allow.length > 0) {
        // a file that appeared after the baseline: every entry is new
        this.known.set(f, { mtimeMs: st?.mtimeMs ?? null, allow: new Set() })
        this.diff(f, st?.mtimeMs ?? null, allow)
      } else {
        this.known.set(f, { mtimeMs: st?.mtimeMs ?? null, allow: allow ? new Set(allow) : null })
      }
    }
    this.scanned = true
    this.stats.files = this.known.size
  }

  // ── change detection ──

  private poll(): void {
    for (const [f, k] of this.known) {
      const st = this.o.fs.stat(f)
      const m = st?.mtimeMs ?? null
      if (m === k.mtimeMs) continue
      if (m === null) { k.mtimeMs = null; continue } // deleted: keep the last list as baseline
      const allow = readAllowList(this.o.fs.readFile(f))
      if (allow === null) { this.o.log(`[cli-allow-watch] ${f}: unreadable JSON — skipped`); continue } // retry next change
      this.diff(f, m, allow)
    }
  }

  private diff(file: string, mtimeMs: number | null, allow: string[]): void {
    const k = this.known.get(file)!
    const before = k.allow ?? new Set<string>()
    const added = [...new Set(allow)].filter((a) => !before.has(a))
    k.mtimeMs = mtimeMs
    k.allow = new Set(allow)
    if (added.length === 0) return
    this.stats.alerts++
    const id = this.o.newId()
    const text = formatAlert(file, added)
    const ok: string[] = []
    const failed: string[] = []
    const final: Array<{ to: string; r: 'undelivered' | 'uncertain' }> = []
    for (const to of this.o.alertTo) {
      const r = this.trySend(to, text)
      if (r === 'ok') ok.push(to)
      else {
        failed.push(to)
        // exit 3 (undelivered) / timeout (uncertain): the text may already be in the
        // session → never resend (no duplicates), record only
        if (r !== 'fail') final.push({ to, r })
        else this.pending.push({ id, to, text, attempts: 1, nextAt: this.o.now() + this.o.pollMs })
      }
    }
    this.o.ledger.append({
      ev: 'cli-allow-added', ep: id, file, added, count: added.length, total: allow.length,
      line: text, notified: ok, notifyFailed: failed,
    })
    for (const { to, r } of final) this.giveUp(id, to, 1, r)
  }

  /** Record a notice that will not be retried (undelivered / uncertain). */
  private giveUp(ep: string, to: string, attempts: number, r: 'undelivered' | 'uncertain'): void {
    this.stats.notifyFailures++
    if (r === 'uncertain') this.o.log(`[cli-allow-watch] notice to ${to} timed out — delivery uncertain, not retried (${ep})`)
    this.o.ledger.append({ ev: 'cli-allow-notify', ep, to, ok: false, attempts, [r]: true })
  }

  private trySend(to: string, text: string): 'ok' | 'fail' | 'undelivered' | 'uncertain' {
    try {
      return this.o.send(to, text) !== false ? 'ok' : 'fail'
    } catch (e) {
      return sendFailureKind(e)
    }
  }

  private retry(t: number): void {
    if (!this.pending.length) return
    const keep: Pending[] = []
    for (const p of this.pending) {
      if (p.nextAt > t) { keep.push(p); continue }
      p.attempts++
      const r = this.trySend(p.to, p.text)
      if (r === 'undelivered' || r === 'uncertain') { this.giveUp(p.id, p.to, p.attempts, r); continue }
      const ok = r === 'ok'
      if (ok || p.attempts >= this.o.maxAttempts) {
        if (!ok) this.stats.notifyFailures++
        this.o.ledger.append({ ev: 'cli-allow-notify', ep: p.id, to: p.to, ok, attempts: p.attempts })
        continue
      }
      p.nextAt = t + this.o.pollMs * 2 ** (p.attempts - 1)
      keep.push(p)
    }
    this.pending = keep
  }
}
