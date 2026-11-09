/**
 * PromptCollector — READ-ONLY question-screen collection across ALL ist
 * sessions (managers, workers, anything under tmux `ist--*`, any CLI).
 *
 * Never approves, never sends keys, never notifies/escalates. It only:
 *   - discovers running sessions (tmux list-sessions, ist--* prefix) and
 *     follows new/ended ones,
 *   - reads session state from the detection-server (same path as the watch
 *     monitor: DetectionClient.onStatus with tailContent), and
 *   - for sessions without server status (server down / agent not publishing),
 *     falls back to periodic `tmux capture-pane` and stores only screens with a
 *     confirmed prompt affordance (no 'waiting' signal → 'unknown' is ignored).
 * Waiting screens go through the shared PromptCapturer (same extraction,
 * masking, episode + cross-process dedup).
 */

import { execFile } from 'child_process'
import { DetectionClient, type SessionStatus } from '@ist/detector-client'
import { classifyWaitingScreen, hasPromptSignal, hasTtyPrompt } from './noise.js'
import type { PromptCapturer } from './promptCapture.js'

export interface CollectorClient {
  connect(): Promise<void>
  disconnect(): void
  onConnect(h: () => void): unknown
  onStatus(session: string, h: (s: SessionStatus) => void, o?: { includeTailContent?: boolean }): () => void
  getStatus(session: string): SessionStatus | undefined
  readonly isConnected: boolean
}

export interface PromptCollectorOptions {
  /** Capturer getter; returning null pauses storing (e.g. config disabled at runtime). */
  capturer: () => PromptCapturer | null
  /** Running ist session names (without 'ist--'). Default: tmux list-sessions. */
  listSessions?: () => Promise<string[]>
  /** Screen capture for the fallback path. Default: async tmux capture-pane. */
  captureScreen?: (session: string) => Promise<string | null>
  /** Use the detection-server. Default true (falls back to tmux when unreachable). */
  useServer?: boolean
  serverUrl?: string
  userId?: string
  /** Injected client factory (tests). */
  clientFactory?: () => CollectorClient
  /** Main tick (server-status processing). Default 1500ms. */
  interval?: number
  /** Per-session tmux fallback period. Default 5000ms. */
  fallbackInterval?: number
  /** Session discovery period. Default 10000ms. */
  discoverInterval?: number
  /** No server status for this long → tmux fallback for that session. Default 30000ms. */
  noStatusFallbackMs?: number
  /**
   * A server status not refreshed for this long is treated as absent → tmux
   * fallback for that session (half-open connection / publisher stopped).
   * Default 300000ms. A dropped connection (isConnected=false) switches every
   * session to the fallback immediately, regardless of this value.
   */
  staleStatusMs?: number
  /** Max concurrent tmux captures. Default 8. */
  concurrency?: number
  now?: () => number
  log?: (msg: string) => void
}

interface Tracked {
  status: SessionStatus | null
  /** When `status` was last received from the server. */
  statusAt: number
  /** Start of the current no-(fresh-)status period (grace before fallback). */
  since: number
  lastFallback: number
  unsubscribe: (() => void) | null
}

export interface CollectorStats {
  sessions: number
  serverSessions: number
  fallbackSessions: number
  captures: number
  fallbackCaptures: number
  lastTickMs: number
}

function execFileText(cmd: string, args: string[], timeout = 5000): Promise<string | null> {
  return new Promise((resolve) => {
    try {
      execFile(cmd, args, { encoding: 'utf-8', timeout, maxBuffer: 4 * 1024 * 1024 }, (err, stdout) => {
        resolve(err ? null : String(stdout))
      })
    } catch {
      resolve(null)
    }
  })
}

/** Running ist sessions via one `tmux list-sessions` call. Never throws. */
export async function listIstSessions(): Promise<string[]> {
  const out = await execFileText('tmux', ['list-sessions', '-F', '#S'])
  if (!out) return []
  return out
    .split('\n')
    .map((s) => s.trim())
    .filter((s) => s.startsWith('ist--') && s.length > 5)
    .map((s) => s.slice(5))
}

/** Read-only pane capture (exact-match target). Never throws. */
export async function capturePane(session: string, lines = 50): Promise<string | null> {
  const out = await execFileText('tmux', ['capture-pane', '-t', `=ist--${session}:`, '-p', '-S', `-${lines}`])
  return out && out.trim() ? out : null
}

/**
 * Stricter gate for the tmux fallback (no server 'waiting' signal): a LIVE
 * prompt sits at the very bottom of the pane. Rejects scrollback that merely
 * mentions "Do you want to proceed?" above an idle/working input box. Signals
 * come solely from noise.ts (PROMPT_SIGNALS / option block / TTY_PROMPT_SIGNALS).
 *   - tty prompts (sudo/ssh/git credentials, "(yes/no)?", [Y/n]) are accepted
 *     even above the agent's live input box — that is where they render;
 *   - otherwise: no empty input-box line (`❯` / `>` alone) within the last 5
 *     non-blank lines, and a prompt signal within the last 12.
 * Pure.
 */
export function isLivePromptScreen(screen: string): boolean {
  if (!screen || classifyWaitingScreen(screen) !== 'prompt') return false
  const lines = screen.split('\n').filter((l) => l.trim())
  if (hasTtyPrompt(lines.slice(-12).join('\n'))) return true
  if (lines.slice(-5).some((l) => /^\s*[❯>]\s*$/.test(l))) return false
  return hasPromptSignal(lines.slice(-12).join('\n'))
}

export class PromptCollector {
  private o: Required<Omit<PromptCollectorOptions, 'serverUrl' | 'userId' | 'clientFactory'>> &
    Pick<PromptCollectorOptions, 'serverUrl' | 'userId' | 'clientFactory'>
  private sessions = new Map<string, Tracked>()
  private client: CollectorClient | null = null
  private timer: NodeJS.Timeout | null = null
  private ticking = false
  private lastDiscover = 0
  private running = false
  /** captureIds already counted (onWaiting returns the existing id for repeats). */
  private counted = new Set<string>()
  readonly stats: CollectorStats = { sessions: 0, serverSessions: 0, fallbackSessions: 0, captures: 0, fallbackCaptures: 0, lastTickMs: 0 }

  constructor(opts: PromptCollectorOptions) {
    this.o = {
      listSessions: listIstSessions,
      captureScreen: (s) => capturePane(s),
      useServer: true,
      interval: 1500,
      fallbackInterval: 5000,
      discoverInterval: 10000,
      noStatusFallbackMs: 30000,
      staleStatusMs: 300000,
      concurrency: 8,
      now: () => Date.now(),
      log: () => {},
      ...opts,
    }
  }

  async start(): Promise<void> {
    if (this.running) return
    this.running = true
    if (this.o.useServer) {
      try {
        this.client = this.o.clientFactory
          ? this.o.clientFactory()
          : (new DetectionClient({
              serverUrl: this.o.serverUrl!,
              userId: this.o.userId!,
              autoReconnect: true,
              reconnectIntervalMs: 3000,
              maxReconnectAttempts: 10,
            }) as unknown as CollectorClient)
        this.client.onConnect(() => this.resubscribeAll())
        await this.client.connect()
        this.o.log(`[collector] detection-server connected`)
      } catch (e) {
        this.o.log(`[collector] detection-server unavailable (${(e as Error)?.message ?? e}) → tmux capture fallback`)
        try { this.client?.disconnect() } catch { /* ignore */ }
        this.client = null
      }
    }
    await this.tick()
    this.timer = setInterval(() => { void this.tick() }, this.o.interval)
  }

  stop(): void {
    this.running = false
    if (this.timer) clearInterval(this.timer)
    this.timer = null
    for (const t of this.sessions.values()) { try { t.unsubscribe?.() } catch { /* ignore */ } }
    this.sessions.clear()
    try { this.client?.disconnect() } catch { /* ignore */ }
    this.client = null
  }

  /** One collection cycle. Exposed for tests. Never throws. */
  async tick(): Promise<void> {
    if (this.ticking) return
    this.ticking = true
    const t0 = this.o.now()
    try {
      if (t0 - this.lastDiscover >= this.o.discoverInterval || this.sessions.size === 0) {
        this.lastDiscover = t0
        await this.discover()
      }
      const cap = this.o.capturer()
      const fallback: string[] = []
      let serverCount = 0
      const connected = !!this.client && this.client.isConnected
      for (const [name, t] of this.sessions) {
        let status: SessionStatus | null = null
        if (connected) {
          if (!t.status) {
            const cached = this.client!.getStatus(name)
            if (cached) { t.status = cached; t.statusAt = t0 }
          }
          if (t.status && t0 - t.statusAt < this.o.staleStatusMs) status = t.status
          else if (t.status) {
            // Stale: stop trusting it until a fresh status arrives.
            this.o.log(`[collector] ${name}: server status stale (${Math.round((t0 - t.statusAt) / 1000)}s) → tmux fallback`)
            t.status = null
            t.since = t0 - this.o.noStatusFallbackMs // fall back right away
          }
        } else if (t.status) {
          // Connection lost: never reuse the last status; next fresh one re-arms the server path.
          t.status = null
          t.since = t0
        }
        if (status) {
          serverCount++
          if (!cap) continue
          this.handleServerStatus(cap, name, status)
        } else if (!connected || t0 - t.since >= this.o.noStatusFallbackMs) {
          if (t0 - t.lastFallback >= this.o.fallbackInterval) fallback.push(name)
        }
      }
      this.stats.serverSessions = serverCount
      this.stats.fallbackSessions = this.sessions.size - serverCount
      if (cap && fallback.length) await this.runFallback(cap, fallback, t0)
    } catch (e) {
      this.o.log(`[collector] tick error (ignored): ${(e as Error)?.message ?? e}`)
    } finally {
      this.stats.lastTickMs = this.o.now() - t0
      this.ticking = false
    }
  }

  private handleServerStatus(cap: PromptCapturer, name: string, status: SessionStatus): void {
    const tail = status.tailContent ?? ''
    if (status.primary !== 'waiting' || !tail) {
      cap.resetEpisode(name)
      return
    }
    const kind = classifyWaitingScreen(tail)
    if (kind === 'active') {
      cap.resetEpisode(name)
      return
    }
    if (this.countNew(cap.onWaiting(name, tail, kind))) this.stats.captures++
  }

  private countNew(id: string | null): boolean {
    if (!id || this.counted.has(id)) return false
    if (this.counted.size > 10_000) this.counted.clear()
    this.counted.add(id)
    return true
  }

  private async runFallback(cap: PromptCapturer, names: string[], now: number): Promise<void> {
    const queue = [...names]
    const worker = async () => {
      while (queue.length) {
        const name = queue.shift()!
        const t = this.sessions.get(name)
        if (!t) continue
        t.lastFallback = now
        let screen: string | null = null
        try { screen = await this.o.captureScreen(name) } catch { screen = null }
        if (!screen) continue
        // No server 'waiting' signal here → only live prompts at the bottom.
        if (isLivePromptScreen(screen)) {
          if (this.countNew(cap.onWaiting(name, screen, 'prompt'))) { this.stats.captures++; this.stats.fallbackCaptures++ }
        } else {
          cap.resetEpisode(name)
        }
      }
    }
    await Promise.all(Array.from({ length: Math.min(this.o.concurrency, names.length) }, worker))
  }

  private async discover(): Promise<void> {
    let names: string[] = []
    try { names = await this.o.listSessions() } catch { return }
    const live = new Set(names)
    for (const [name, t] of this.sessions) {
      if (!live.has(name)) {
        try { t.unsubscribe?.() } catch { /* ignore */ }
        this.sessions.delete(name)
        try { this.o.capturer()?.forgetSession(name) } catch { /* ignore */ }
        this.o.log(`[collector] session ended: ${name}`)
      }
    }
    for (const name of names) {
      if (this.sessions.has(name)) continue
      const t: Tracked = { status: null, statusAt: 0, since: this.o.now(), lastFallback: 0, unsubscribe: null }
      this.sessions.set(name, t)
      this.subscribe(name, t)
      this.o.log(`[collector] session added: ${name}`)
    }
    this.stats.sessions = this.sessions.size
  }

  private subscribe(name: string, t: Tracked): void {
    if (!this.client || !this.client.isConnected) return
    try {
      t.unsubscribe?.()
      t.unsubscribe = this.client.onStatus(name, (s) => { t.status = s; t.statusAt = this.o.now() }, { includeTailContent: true })
    } catch {
      t.unsubscribe = null
    }
  }

  private resubscribeAll(): void {
    for (const [name, t] of this.sessions) this.subscribe(name, t)
  }
}
