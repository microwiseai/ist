/**
 * v1 tmux core (interface-v1 §1–§4). Built directly on argv execution (CommandExecutor.runArgv) —
 * not on the 0.4 TmuxBackend, whose quoting conventions cannot express "each argv element
 * single-quoted exactly once" (owner-approved, task 13).
 *
 * Fixed safe shape (§4): every target anchored (`=ns+name` for session ops, `=ns+name:` for the
 * active pane), argv only, names grammar-checked, values passed as ONE argv element, D2 cold-start
 * env deny ON by default, every call bounded by a timeout.
 */
import { spawn } from 'child_process'
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'fs'
import { tmpdir } from 'os'
import { join } from 'path'
import { execFile } from 'child_process'
import { defaultExecutor, type CommandExecutor, type ExecResult } from '../../exec.js'
import { stripAnsi } from '../../ansi.js'
import {
  CapabilityUnsupportedError,
  CommandFailedError,
  InvalidOptionError,
  ServerUnavailableError,
  SessionNotFoundError,
  TerminalError,
  TimeoutError,
  isSwallowable,
} from '../errors.js'
import {
  INTERFACE_VERSION,
  type AttachInteractiveOptions,
  type CallOptions,
  type RenameOptions,
  type Capabilities,
  type CapabilityPath,
  type CaptureOptions,
  type CaptureResult,
  type HasOptions,
  type InfoOptions,
  type LaunchSpec,
  type ListOptions,
  type PasteOptions,
  type ProcessIdentity,
  type SessionDetails,
  type StopTranscriptOptions,
  type TerminalBackend,
  type Timeouts,
  type TranscriptSpec,
  type WatchHandle,
  type WatchOptions,
} from '../types.js'
import {
  assertCapabilities,
  checkBool,
  checkLaunchSpec,
  checkEnum,
  checkKeyName,
  checkKeys,
  checkPositiveInt,
  checkTimeout,
  createNamer,
  resolveTimeouts,
  type KeyTable,
  type Namer,
} from '../validate.js'
import { PACKAGE_VERSION } from '../version.js'
import { keyArg, tmuxValue } from './argv.js'

const B = 'tmux'

export interface TmuxCoreOptions {
  /** Session-name namespace. Default 'ist--'. '' = no namespace (loggable convention, A8). */
  namespace?: string
  /** Default timeouts per call class (positive ms). Default 5000/5000/15000. */
  timeouts?: Partial<Timeouts>
  /** capture-pane output limit in bytes. Default 16 MiB; beyond → CommandFailed('output too large'). */
  maxBuffer?: number
  /**
   * EXTRA env names / patterns stripped from the server-booting new-session (D2). The built-in
   * deny list (IST_SESSION_TOKEN, JWT_SECRET, *_TOKEN, *_SECRET, *_KEY) is always applied.
   */
  coldStartEnvDeny?: Array<string | RegExp>
  /** Test-only executor seam (runArgv). */
  exec?: CommandExecutor
}

export const TMUX_CORE_KEYS: KeyTable<TmuxCoreOptions> = { namespace: true, timeouts: true, maxBuffer: true, coldStartEnvDeny: true, exec: true }
const CALL_KEYS: KeyTable<CallOptions> = { timeoutMs: true }
const CAPTURE_KEYS: KeyTable<CaptureOptions> = { timeoutMs: true, history: true, ansi: true, joinWrapped: true, onError: true }
const LIST_KEYS: KeyTable<ListOptions> = { timeoutMs: true, onError: true }
const HAS_KEYS: KeyTable<HasOptions> = { timeoutMs: true, onError: true }
const INFO_KEYS: KeyTable<InfoOptions> = { timeoutMs: true, onError: true }
const PASTE_KEYS: KeyTable<PasteOptions> = { timeoutMs: true, submit: true }
const WATCH_KEYS: KeyTable<WatchOptions> = { mode: true, intervalMs: true, onError: true }
const STOP_TRANSCRIPT_KEYS: KeyTable<StopTranscriptOptions> = { timeoutMs: true, format: true }
const TRANSCRIPT_KEYS: KeyTable<TranscriptSpec> = { file: true, format: true }

/** D2 built-in cold-start deny list (§4: default ON, extend only). */
export const BUILTIN_COLD_START_DENY: ReadonlyArray<string | RegExp> = ['IST_SESSION_TOKEN', 'JWT_SECRET', /_TOKEN$/, /_SECRET$/, /_KEY$/]

const NO_SERVER_RE = /no server running on|error connecting to .*\((No such file or directory|Connection refused)\)/
const NOT_FOUND_RE = /can't find (session|window|pane)/

/** One format for create (-P), info (display-message) and list (list-sessions). TAB-separated. */
const INFO_FORMAT = [
  '#{session_name}',
  '#{session_created}',
  '#{pane_pid}',
  '#{pane_current_path}',
  '#{pane_current_command}',
  '#{pane_width}',
  '#{pane_height}',
  '#{window_panes}',
].join('\t')

/** POSIX single-quote ONE argv element (escape exactly once; `'` → `'\''`). */
export function shQuote(s: string): string {
  return `'${s.replace(/'/g, `'\\''`)}'`
}

let bufferSeq = 0

export class TmuxCore implements TerminalBackend {
  readonly type = 'tmux' as const
  readonly interfaceVersion = INTERFACE_VERSION
  readonly version = PACKAGE_VERSION

  /** @internal — read by the /tmux extension only. */
  readonly _namer: Namer
  private readonly timeouts: Timeouts
  private readonly maxBuffer: number
  private readonly deny: ReadonlyArray<string | RegExp>
  private readonly exec: CommandExecutor

  constructor(opts: TmuxCoreOptions = {}) {
    checkKeys(B, 'TmuxCore', opts, TMUX_CORE_KEYS)
    checkPositiveInt(B, 'TmuxCore', 'maxBuffer', opts.maxBuffer)
    if (opts.coldStartEnvDeny !== undefined && !Array.isArray(opts.coldStartEnvDeny)) {
      throw new InvalidOptionError(B, 'TmuxCore', ['coldStartEnvDeny'], 'must be an array —')
    }
    this._namer = createNamer(B, opts.namespace ?? 'ist--')
    this.timeouts = resolveTimeouts(B, opts.timeouts)
    this.maxBuffer = opts.maxBuffer ?? 16 * 1024 * 1024
    this.deny = [...BUILTIN_COLD_START_DENY, ...(opts.coldStartEnvDeny ?? [])]
    this.exec = opts.exec ?? defaultExecutor
  }

  /** @internal configured default timeouts (read by the /tmux extension). */
  get _timeouts(): Readonly<Timeouts> {
    return this.timeouts
  }

  // ---- capabilities ----

  capabilities(): Capabilities {
    return {
      interactiveAttach: true,
      input: { bracketedPaste: true, keyNames: true },
      capture: { ansi: true, joinWrapped: true, history: true },
      watch: { screen: true, raw: false },
      transcript: { raw: true, rendered: false, atCreate: { raw: true, rendered: false } },
      session: { rename: true },
      identity: { processTree: true },
    }
  }

  requireCapabilities(caps: readonly CapabilityPath[]): void {
    assertCapabilities(B, this.version, this.capabilities(), caps)
  }

  // ---- execution ----

  /** @internal Run tmux with a bounded timeout; failures become typed errors. */
  async _tmux(args: string[], timeoutMs: number, extra?: { env?: NodeJS.ProcessEnv; maxBuffer?: number; session?: string }): Promise<ExecResult> {
    const argv = ['tmux', ...args]
    let guard: ReturnType<typeof setTimeout> | undefined
    const deadline = new Promise<never>((_, reject) => {
      // Guard (+250ms) in case an executor ignores its timeout; defaultExecutor SIGKILLs at timeoutMs.
      guard = setTimeout(() => reject(new TimeoutError(B, args[0], timeoutMs)), timeoutMs + 250)
    })
    try {
      return await Promise.race([
        this.exec.runArgv('tmux', args, {
          timeoutMs,
          maxBuffer: extra?.maxBuffer ?? 1024 * 1024,
          ...(extra?.env ? { env: extra.env } : {}),
        }),
        deadline,
      ])
    } catch (e) {
      throw this.classify(e, argv, timeoutMs, extra?.session)
    } finally {
      clearTimeout(guard)
    }
  }

  private classify(e: unknown, argv: string[], timeoutMs: number, session?: string): TerminalError {
    if (e instanceof TerminalError) return e
    const err = e as { stderr?: string; message?: string; code?: number | string; timedOut?: boolean }
    if (err.timedOut) return new TimeoutError(B, argv[1] ?? 'tmux', timeoutMs)
    const stderr = String(err.stderr ?? '')
    if (/maxBuffer/i.test(String(err.message ?? '')) || err.code === 'ERR_CHILD_PROCESS_STDIO_MAXBUFFER') {
      return new CommandFailedError(B, argv, 'output too large', stderr, err.code)
    }
    // A session-addressed op with no server: the session cannot exist.
    if (session !== undefined && (NOT_FOUND_RE.test(stderr) || NO_SERVER_RE.test(stderr))) {
      return new SessionNotFoundError(B, session, stderr)
    }
    if (NO_SERVER_RE.test(stderr)) return new ServerUnavailableError(B, stderr.trim())
    return new CommandFailedError(B, argv, stderr.trim() || String(err.message ?? e), stderr, err.code)
  }

  private timeout(kind: keyof Timeouts, where: string, opts?: CallOptions): number {
    checkTimeout(B, where, 'timeoutMs', opts?.timeoutMs)
    return opts?.timeoutMs ?? this.timeouts[kind]
  }

  /** @internal `=ns+name` (session ops). */
  _sessionTarget(name: string): string {
    return `=${this._namer.toBackend(name)}`
  }
  /** @internal `=ns+name:` (active pane of the active window). */
  _paneTarget(name: string): string {
    return `=${this._namer.toBackend(name)}:`
  }

  private coldStartEnv(): NodeJS.ProcessEnv {
    const env: NodeJS.ProcessEnv = {}
    for (const [k, v] of Object.entries(process.env)) {
      if (!this.deny.some((r) => (typeof r === 'string' ? r === k : r.test(k)))) env[k] = v
    }
    return env
  }

  private details(line: string): SessionDetails | null {
    const [sname, created, pid, cwd, cmd, w, h, panes] = line.replace(/\n$/, '').split('\t')
    if (!sname) return null
    const logical = this._namer.fromBackend(sname)
    if (logical === null) return null
    const num = (s: string | undefined) => (s !== undefined && /^\d+$/.test(s) ? Number(s) : null)
    const c = num(created)
    const p = num(pid)
    const width = num(w)
    const height = num(h)
    return {
      name: logical,
      createdAt: c ? new Date(c * 1000).toISOString() : null,
      pid: p && p > 0 ? p : null,
      cwd: cwd ? cwd : null,
      currentCommand: cmd ? cmd : null,
      size: width && height ? { cols: width, rows: height } : null,
      paneCount: num(panes) ?? 1,
    }
  }

  // ---- lifecycle ----

  async createSession(name: string, spec: LaunchSpec, opts?: CallOptions): Promise<SessionDetails> {
    const where = 'createSession'
    checkKeys(B, where, opts, CALL_KEYS)
    checkLaunchSpec(B, where, spec)
    const timeoutMs = this.timeout('lifecycle', where, opts)
    // R-CAP: fail BEFORE the session exists (never "session created, log silently missing").
    if (spec.transcript) this.requireCapabilities([`transcript.atCreate.${spec.transcript.format}`])
    const full = this._namer.toBackend(name)

    const args = ['new-session', '-d', '-P', '-F', INFO_FORMAT, '-s', full]
    // Free-form values keep a trailing ';' (tmux would eat it as a command separator).
    if (spec.cwd) args.push('-c', tmuxValue(where, 'cwd', spec.cwd))
    if (spec.size) args.push('-x', String(spec.size.cols), '-y', String(spec.size.rows))
    for (const [k, v] of Object.entries(spec.env ?? {})) args.push('-e', tmuxValue(where, `env.${k}`, `${k}=${v}`))
    // The pane command: each argv element single-quoted ONCE; tmux hands it to the pane shell.
    args.push(spec.argv.map(shQuote).join(' '))
    if (spec.transcript) {
      // Same tmux invocation (`;` = command separator argv element): the pipe is attached before
      // tmux returns, minimizing lost initial output.
      args.push(';', 'pipe-pane', '-t', `=${full}:`, `cat >> ${shQuote(spec.transcript.file)}`)
    }
    const { stdout } = await this._tmux(args, timeoutMs, { env: this.coldStartEnv() })
    const d = this.details(stdout.split('\n')[0] ?? '')
    if (!d) throw new CommandFailedError(B, ['tmux', ...args], `unexpected new-session output: ${JSON.stringify(stdout)}`)
    return d
  }

  async killSession(name: string, opts?: CallOptions): Promise<void> {
    checkKeys(B, 'killSession', opts, CALL_KEYS)
    const t = this.timeout('lifecycle', 'killSession', opts)
    await this._tmux(['kill-session', '-t', this._sessionTarget(name)], t, { session: name })
  }

  async hasSession(name: string, opts?: HasOptions): Promise<boolean> {
    checkKeys(B, 'hasSession', opts, HAS_KEYS)
    checkEnum(B, 'hasSession', 'onError', opts?.onError, ['false'])
    const t = this.timeout('query', 'hasSession', opts)
    try {
      await this._tmux(['has-session', '-t', this._sessionTarget(name)], t, { session: name })
      return true
    } catch (e) {
      if (e instanceof SessionNotFoundError) return false // confirmed absence (incl. no server)
      if (opts?.onError === 'false' && isSwallowable(e)) return false
      throw e
    }
  }

  async listSessions(opts?: ListOptions): Promise<SessionDetails[]> {
    checkKeys(B, 'listSessions', opts, LIST_KEYS)
    checkEnum(B, 'listSessions', 'onError', opts?.onError, ['empty'])
    const t = this.timeout('query', 'listSessions', opts)
    try {
      const { stdout } = await this._tmux(['list-sessions', '-F', INFO_FORMAT], t)
      return stdout
        .split('\n')
        .filter(Boolean)
        .map((l) => this.details(l))
        .filter((d): d is SessionDetails => d !== null)
    } catch (e) {
      if (e instanceof ServerUnavailableError) return [] // no server = 0 sessions (normal empty state)
      if (opts?.onError === 'empty' && isSwallowable(e)) return []
      throw e
    }
  }

  async renameSession(name: string, newName: string, opts?: RenameOptions): Promise<void> {
    // `title` is accepted for interface parity and ignored: tmux tab titles come from set-titles.
    checkKeys(B, 'renameSession', opts, { timeoutMs: true, title: true })
    const t = this.timeout('lifecycle', 'renameSession', opts)
    const to = this._namer.toBackend(newName)
    await this._tmux(['rename-session', '-t', this._sessionTarget(name), to], t, { session: name })
  }

  async getSessionInfo(name: string, opts?: InfoOptions): Promise<SessionDetails | null> {
    checkKeys(B, 'getSessionInfo', opts, INFO_KEYS)
    checkEnum(B, 'getSessionInfo', 'onError', opts?.onError, ['null'])
    const t = this.timeout('query', 'getSessionInfo', opts)
    try {
      const { stdout } = await this._tmux(['display-message', '-p', '-t', this._paneTarget(name), INFO_FORMAT], t, { session: name })
      const d = this.details(stdout)
      if (!d) throw new SessionNotFoundError(B, name)
      return d
    } catch (e) {
      if (opts?.onError === 'null' && isSwallowable(e)) return null
      throw e
    }
  }

  // ---- identity ----

  async currentSession(): Promise<string | null> {
    const marker = process.env.IST_SESSION_NAME
    if (marker) return this._namer.fromBackend(marker) ?? marker
    if (!process.env.TMUX) return null
    try {
      const { stdout } = await this._tmux(['display-message', '-p', '#{session_name}'], this.timeouts.query)
      const raw = stdout.trim()
      return raw ? (this._namer.fromBackend(raw) ?? raw) : null
    } catch {
      return null // display only: unidentifiable is not an error
    }
  }

  async identifyProcess(pid: number = process.pid, opts?: CallOptions): Promise<ProcessIdentity | null> {
    checkKeys(B, 'identifyProcess', opts, CALL_KEYS)
    checkPositiveInt(B, 'identifyProcess', 'pid', pid)
    const t = this.timeout('query', 'identifyProcess', opts)
    let roots: Map<number, string>
    try {
      const { stdout } = await this._tmux(['list-panes', '-a', '-F', '#{pane_pid}\t#{session_name}'], t)
      roots = new Map()
      for (const line of stdout.split('\n')) {
        const [p, s] = line.split('\t')
        if (p && s && /^\d+$/.test(p)) roots.set(Number(p), s)
      }
    } catch (e) {
      if (e instanceof ServerUnavailableError) return null // no server → certainly not inside one
      throw e // fail-closed: cannot decide
    }
    // Walk pid → ppid (env markers are ignored on purpose: G5).
    let cur = pid
    for (let hops = 0; hops < 128 && cur > 1; hops++) {
      const s = roots.get(cur)
      if (s !== undefined) {
        const logical = this._namer.fromBackend(s)
        return logical === null ? null : { session: logical, via: 'process-tree' }
      }
      cur = await parentPid(cur, t)
    }
    return null
  }

  // ---- input ----

  async pasteText(name: string, text: string, opts?: PasteOptions): Promise<void> {
    checkKeys(B, 'pasteText', opts, PASTE_KEYS)
    checkBool(B, 'pasteText', 'submit', opts?.submit)
    if (typeof text !== 'string') throw new InvalidOptionError(B, 'pasteText', ['text'], 'must be a string —')
    const t = this.timeout('input', 'pasteText', opts)
    const target = this._paneTarget(name)
    // Private temp dir (0700) so the buffer file is never readable by others.
    const dir = mkdtempSync(join(tmpdir(), 'ist-tb-paste-'))
    const file = join(dir, 'buf')
    const buf = `ist-${process.pid}-${Date.now()}-${++bufferSeq}`
    try {
      writeFileSync(file, text, { encoding: 'utf-8', mode: 0o600 })
      await this._tmux(['load-buffer', '-b', buf, file], t)
      try {
        // -p: tmux adds ESC[200~…ESC[201~ only when the app enabled bracketed paste.
        await this._tmux(['paste-buffer', '-p', '-d', '-b', buf, '-t', target], t, { session: name })
      } catch (e) {
        await this._tmux(['delete-buffer', '-b', buf], t).catch(() => {})
        throw e
      }
      if (opts?.submit) await this._tmux(['send-keys', '-t', target, 'Enter'], t, { session: name })
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
  }

  async typeText(name: string, text: string, opts?: CallOptions): Promise<void> {
    checkKeys(B, 'typeText', opts, CALL_KEYS)
    if (typeof text !== 'string') throw new InvalidOptionError(B, 'typeText', ['text'], 'must be a string —')
    const t = this.timeout('input', 'typeText', opts)
    const target = this._paneTarget(name)
    // A trailing ';' run would be eaten as a tmux command separator — send it as hex bytes.
    const m = /;+$/.exec(text)
    const body = m ? text.slice(0, m.index) : text
    if (body) await this._tmux(['send-keys', '-t', target, '-l', '--', body], t, { session: name })
    if (m) await this._tmux(['send-keys', '-t', target, '-H', ...Array(m[0].length).fill('3b')], t, { session: name })
  }

  async pressKeys(name: string, keys: readonly string[], opts?: CallOptions): Promise<void> {
    checkKeys(B, 'pressKeys', opts, CALL_KEYS)
    if (!Array.isArray(keys)) throw new InvalidOptionError(B, 'pressKeys', ['keys'], 'must be an array —')
    for (const k of keys) checkKeyName(B, k) // all validated before anything is sent
    const t = this.timeout('input', 'pressKeys', opts)
    if (keys.length === 0) return
    await this._tmux(['send-keys', '-t', this._paneTarget(name), '--', ...keys.map(keyArg)], t, { session: name })
  }

  // ---- observe ----

  async capture(name: string, opts?: CaptureOptions): Promise<CaptureResult> {
    checkKeys(B, 'capture', opts, CAPTURE_KEYS)
    checkEnum(B, 'capture', 'onError', opts?.onError, ['empty'])
    checkPositiveInt(B, 'capture', 'history', opts?.history, true)
    checkBool(B, 'capture', 'ansi', opts?.ansi)
    checkBool(B, 'capture', 'joinWrapped', opts?.joinWrapped)
    const t = this.timeout('query', 'capture', opts)
    const args = ['capture-pane', '-p', '-t', this._paneTarget(name)]
    if (opts?.ansi) args.push('-e')
    if (opts?.joinWrapped) args.push('-J')
    if (opts?.history !== undefined) args.push('-S', `-${opts.history}`)
    let raw: string
    try {
      raw = (await this._tmux(args, t, { session: name, maxBuffer: this.maxBuffer })).stdout
    } catch (e) {
      if (opts?.onError === 'empty' && isSwallowable(e)) raw = ''
      else throw e
    }
    const text = opts?.ansi ? stripAnsi(raw) : raw
    return {
      text,
      ...(opts?.ansi ? { ansi: raw } : {}),
      lineCount: text === '' ? 0 : text.replace(/\n$/, '').split('\n').length,
      capturedAt: new Date().toISOString(),
    }
  }

  watch(name: string, cb: (chunk: string) => void, opts: WatchOptions): WatchHandle {
    checkKeys(B, 'watch', opts, WATCH_KEYS)
    if (opts === undefined) throw new InvalidOptionError(B, 'watch', ['mode'], 'is required —')
    checkEnum(B, 'watch', 'mode', opts.mode, ['screen', 'raw'])
    if (opts.mode === undefined) throw new InvalidOptionError(B, 'watch', ['mode'], 'is required —')
    checkPositiveInt(B, 'watch', 'intervalMs', opts.intervalMs)
    if (opts.onError !== undefined && typeof opts.onError !== 'function') throw new InvalidOptionError(B, 'watch', ['onError'], 'must be a function —')
    if (opts.mode === 'raw') this.requireCapabilities(['watch.raw'])
    this._namer.toBackend(name) // InvalidName now, not on the first tick
    const interval = opts.intervalMs ?? 500
    let running = true
    let timer: ReturnType<typeof setTimeout> | undefined
    let last: string | undefined
    const tick = async () => {
      if (!running) return
      try {
        const { text } = await this.capture(name)
        if (running && text !== last) {
          last = text
          cb(text)
        }
      } catch (e) {
        // Never silently keep polling a dead session: stop and report.
        running = false
        opts.onError?.(e as TerminalError)
        return
      }
      if (running) timer = setTimeout(tick, interval)
    }
    void tick()
    return {
      stop() {
        running = false
        if (timer) clearTimeout(timer)
      },
    }
  }

  async startTranscript(name: string, spec: TranscriptSpec, opts?: CallOptions): Promise<void> {
    checkKeys(B, 'startTranscript', opts, CALL_KEYS)
    checkKeys(B, 'startTranscript', spec, TRANSCRIPT_KEYS)
    checkEnum(B, 'startTranscript', 'format', spec?.format, ['raw', 'rendered'])
    if (!spec || typeof spec.file !== 'string' || !spec.file) throw new InvalidOptionError(B, 'startTranscript', ['file'], 'must be a non-empty path —')
    if (spec.format === undefined) throw new InvalidOptionError(B, 'startTranscript', ['format'], 'is required —')
    this.requireCapabilities([spec.format === 'raw' ? 'transcript.raw' : 'transcript.rendered'])
    const t = this.timeout('lifecycle', 'startTranscript', opts)
    // Replaces any existing pipe on the pane (tmux pipe-pane semantics).
    await this._tmux(['pipe-pane', '-t', this._paneTarget(name), `cat >> ${shQuote(spec.file)}`], t, { session: name })
  }

  async stopTranscript(name: string, opts?: StopTranscriptOptions): Promise<void> {
    checkKeys(B, 'stopTranscript', opts, STOP_TRANSCRIPT_KEYS)
    checkEnum(B, 'stopTranscript', 'format', opts?.format, ['raw', 'rendered'])
    if (opts?.format === 'rendered') this.requireCapabilities(['transcript.rendered'])
    const t = this.timeout('lifecycle', 'stopTranscript', opts)
    await this._tmux(['pipe-pane', '-t', this._paneTarget(name)], t, { session: name })
  }

  async attachInteractive(name: string, opts?: AttachInteractiveOptions): Promise<void> {
    // `title` is ignored on tmux (tab title comes from set-titles).
    checkKeys(B, 'attachInteractive', opts, { title: true })
    const target = this._sessionTarget(name)
    if (!(await this.hasSession(name))) throw new SessionNotFoundError(B, name)
    await new Promise<void>((resolve, reject) => {
      const child = spawn('tmux', ['attach-session', '-t', target], { stdio: 'inherit' })
      child.on('error', (e) => reject(new CommandFailedError(B, ['tmux', 'attach-session', '-t', target], String(e.message))))
      child.on('exit', () => resolve())
    })
  }

  async dispose(): Promise<void> {
    /* stateless client */
  }
}

/** ppid of `pid`: /proc on Linux, `ps` elsewhere. Unknown → throws (fail-closed). */
async function parentPid(pid: number, timeoutMs: number): Promise<number> {
  try {
    const stat = readFileSync(`/proc/${pid}/stat`, 'utf8')
    // comm may contain spaces/parens — fields after the LAST ')' are fixed: state ppid …
    const after = stat.slice(stat.lastIndexOf(')') + 2).split(' ')
    const ppid = Number(after[1])
    if (Number.isInteger(ppid)) return ppid
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code === 'ENOENT' && process.platform === 'linux') return 0 // process gone
  }
  return await new Promise<number>((resolve, reject) => {
    execFile('ps', ['-o', 'ppid=', '-p', String(pid)], { timeout: timeoutMs }, (err, stdout) => {
      const n = Number(String(stdout).trim())
      if (!err && Number.isInteger(n)) resolve(n)
      else if (err && (err as { code?: unknown }).code === 1) resolve(0) // no such process
      else reject(new CommandFailedError(B, ['ps', '-o', 'ppid=', '-p', String(pid)], String(err?.message ?? 'bad output')))
    })
  })
}
