/**
 * tmux-only extensions (interface-v1 §2) — `import { createTmuxExtensions } from '@ist/terminal-backend/tmux'`.
 * Importing this marks the caller as "tmux-aware" (arch-lint baseline). Only constructible on a
 * v1 TmuxCore; any other backend → CapabilityUnsupportedError (consumers decide via capabilities(),
 * never by OS).
 */
import { CapabilityUnsupportedError, InvalidOptionError, ServerUnavailableError } from '../errors.js'
import type { CallOptions, TerminalBackend } from '../types.js'
import { checkEnum, checkKeys, checkTimeout, type KeyTable } from '../validate.js'
import { TmuxCore } from './TmuxCore.js'
import { tmuxValue } from './argv.js'

const B = 'tmux'

export interface PaneInfo {
  /** tmux `%N`. */
  paneId: string
  panePid: number
  /** Logical session name (namespace stripped). */
  session: string
  windowIndex: number
  paneIndex: number
  active: boolean
}

export interface ListPanesOptions extends CallOptions {
  /** 'current-window' (default — legacy smon-approval `list-panes -t =S`, G8) or 'session' (all windows, `-s`). */
  scope?: 'current-window' | 'session'
}

export interface TmuxExtensions {
  /** Live session env (`set-environment`). ConPTY has no equivalent — core uses LaunchSpec.env. */
  setSessionEnvironment(name: string, env: Record<string, string>, opts?: CallOptions): Promise<void>
  /** Session option (`set-option -t <session> <option> <value>`), value = ONE argv element. */
  setOption(name: string, option: string, value: string, opts?: CallOptions): Promise<void>
  /** Server-global option (`set-option -g`). */
  setGlobalOption(option: string, value: string, opts?: CallOptions): Promise<void>
  /** `show-option -g -v <option>`. */
  getGlobalOption(option: string, opts?: CallOptions): Promise<string>
  /** Active window title (`rename-window`). */
  renameWindow(name: string, title: string, opts?: CallOptions): Promise<void>
  /** Panes of one session (scope) or of the whole server (no name; namespace-filtered). */
  listPanes(name?: string, opts?: ListPanesOptions): Promise<PaneInfo[]>
  /** Logical session owning a `%N` pane, or null (no such pane / outside the namespace / no server). */
  getSessionOfPane(paneId: string, opts?: CallOptions): Promise<string | null>
  /** `%N` of a session's active pane, or of the CURRENT client pane when `name` is omitted. */
  getPaneId(name?: string, opts?: CallOptions): Promise<string>
}

const CALL_KEYS: KeyTable<CallOptions> = { timeoutMs: true }
const LIST_PANES_KEYS: KeyTable<ListPanesOptions> = { timeoutMs: true, scope: true }
const OPTION_NAME_RE = /^@?[A-Za-z0-9][A-Za-z0-9_-]*(\[\d+\])?$/
const ENV_NAME_RE = /^[A-Za-z_][A-Za-z0-9_]*$/
const PANE_ID_RE = /^%\d+$/
const PANE_FORMAT = '#{pane_id}\t#{pane_pid}\t#{session_name}\t#{window_index}\t#{pane_index}\t#{pane_active}'

function optionName(where: string, option: unknown): string {
  if (typeof option !== 'string' || !OPTION_NAME_RE.test(option)) throw new InvalidOptionError(B, where, ['option'], `invalid tmux option name ${JSON.stringify(option)} —`)
  return option
}

/** Extension feature names consumers may declare (interface-v1 §1.7: unknown names are missing). */
export const TMUX_EXTENSION_FEATURES = ['sessionEnvironment', 'option', 'globalOption', 'windowTitle', 'panes', 'paneId'] as const
export type TmuxExtensionFeature = (typeof TMUX_EXTENSION_FEATURES)[number]

export interface TmuxExtensionsOptions {
  /** Declared needs — any unknown name → CapabilityUnsupportedError at construction. */
  require?: readonly TmuxExtensionFeature[]
}
const EXT_KEYS: KeyTable<TmuxExtensionsOptions> = { require: true }

export function createTmuxExtensions(backend: TerminalBackend, options?: TmuxExtensionsOptions): TmuxExtensions {
  checkKeys(B, 'createTmuxExtensions', options, EXT_KEYS)
  if (options?.require !== undefined && !Array.isArray(options.require)) throw new InvalidOptionError(B, 'createTmuxExtensions', ['require'], 'must be an array —')
  if (!(backend instanceof TmuxCore)) {
    throw new CapabilityUnsupportedError(String((backend as { type?: string })?.type ?? 'unknown'), ['tmux-extensions'], String((backend as { version?: string })?.version ?? '?'))
  }
  const missing = [...new Set(options?.require ?? [])].filter((f) => !(TMUX_EXTENSION_FEATURES as readonly string[]).includes(f))
  if (missing.length) throw new CapabilityUnsupportedError(B, missing, backend.version)
  const core = backend
  const t = (where: string, kind: 'query' | 'lifecycle', opts?: CallOptions, keys: Readonly<Record<string, true>> = CALL_KEYS): number => {
    checkKeys(B, where, opts, keys)
    checkTimeout(B, where, 'timeoutMs', opts?.timeoutMs)
    return opts?.timeoutMs ?? core._timeouts[kind]
  }
  const parsePanes = (stdout: string): PaneInfo[] =>
    stdout
      .split('\n')
      .filter(Boolean)
      .map((line) => {
        const [paneId, pid, s, w, p, a] = line.split('\t')
        const session = core._namer.fromBackend(s)
        return session === null ? null : { paneId, panePid: Number(pid), session, windowIndex: Number(w), paneIndex: Number(p), active: a === '1' }
      })
      .filter((x): x is PaneInfo => x !== null)

  return {
    async setSessionEnvironment(name, env, opts) {
      const ms = t('setSessionEnvironment', 'lifecycle', opts)
      if (env === null || typeof env !== 'object') throw new InvalidOptionError(B, 'setSessionEnvironment', ['env'], 'must be an object —')
      const entries = Object.entries(env).map(([k, v]) => {
        if (!ENV_NAME_RE.test(k)) throw new InvalidOptionError(B, 'setSessionEnvironment', [k], 'invalid env name —')
        return [k, tmuxValue('setSessionEnvironment', k, v)] as const
      })
      const target = core._sessionTarget(name)
      for (const [k, v] of entries) await core._tmux(['set-environment', '-t', target, k, v], ms, { session: name })
    },

    async setOption(name, option, value, opts) {
      const ms = t('setOption', 'lifecycle', opts)
      const o = optionName('setOption', option)
      const v = tmuxValue('setOption', 'value', value)
      // tmux 3.4 rejects `-t =name` on set-option but accepts the anchored location form `=name:`
      // (measured) — exact match, no prefix fallback.
      await core._tmux(['set-option', '-t', core._paneTarget(name), o, v], ms, { session: name })
    },

    async setGlobalOption(option, value, opts) {
      const ms = t('setGlobalOption', 'lifecycle', opts)
      await core._tmux(['set-option', '-g', optionName('setGlobalOption', option), tmuxValue('setGlobalOption', 'value', value)], ms)
    },

    async getGlobalOption(option, opts) {
      const ms = t('getGlobalOption', 'query', opts)
      const { stdout } = await core._tmux(['show-option', '-g', '-v', optionName('getGlobalOption', option)], ms)
      return stdout.replace(/\n$/, '')
    },

    async renameWindow(name, title, opts) {
      const ms = t('renameWindow', 'lifecycle', opts)
      await core._tmux(['rename-window', '-t', core._paneTarget(name), tmuxValue('renameWindow', 'title', title)], ms, { session: name })
    },

    async listPanes(name, opts) {
      const ms = t('listPanes', 'query', opts, LIST_PANES_KEYS)
      checkEnum(B, 'listPanes', 'scope', opts?.scope, ['current-window', 'session'])
      if (name === undefined) {
        try {
          return parsePanes((await core._tmux(['list-panes', '-a', '-F', PANE_FORMAT], ms)).stdout)
        } catch (e) {
          if (e instanceof ServerUnavailableError) return []
          throw e
        }
      }
      const args = (opts?.scope ?? 'current-window') === 'session'
        ? ['list-panes', '-s', '-t', core._sessionTarget(name), '-F', PANE_FORMAT]
        : ['list-panes', '-t', core._paneTarget(name), '-F', PANE_FORMAT]
      return parsePanes((await core._tmux(args, ms, { session: name })).stdout)
    },

    async getSessionOfPane(paneId, opts) {
      const ms = t('getSessionOfPane', 'query', opts)
      if (typeof paneId !== 'string' || !PANE_ID_RE.test(paneId)) throw new InvalidOptionError(B, 'getSessionOfPane', ['paneId'], 'must be a tmux pane id (%N) —')
      try {
        const { stdout } = await core._tmux(['display-message', '-p', '-t', paneId, '#{session_name}'], ms)
        const s = stdout.trim()
        return s ? core._namer.fromBackend(s) : null // tmux prints an empty line for an unknown pane
      } catch (e) {
        if (e instanceof ServerUnavailableError) return null
        if (/can't find pane/.test(String((e as { stderr?: string }).stderr ?? ''))) return null
        throw e
      }
    },

    async getPaneId(name, opts) {
      const ms = t('getPaneId', 'query', opts)
      const target = name === undefined ? [] : ['-t', core._paneTarget(name)]
      const { stdout } = await core._tmux(['display-message', ...target, '-p', '#{pane_id}'], ms, name === undefined ? undefined : { session: name })
      return stdout.trim()
    },
  }
}
