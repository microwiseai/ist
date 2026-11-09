/**
 * v1 call-contract checks — all run BEFORE anything executes and are never swallowed by onError:
 * option keys (R-CAP), timeout values (no unlimited mode), session names (A8 normalization point),
 * capability paths (R-CAP), key names (pressKeys vocabulary).
 */
import { CapabilityUnsupportedError, InvalidNameError, InvalidOptionError } from './errors.js'
import { DEFAULT_TIMEOUTS, type Capabilities, type CapabilityPath, type LaunchSpec, type Timeouts, type TranscriptSpec } from './types.js'

export type KeyTable<T> = Readonly<Record<keyof Required<T>, true>>

/** Unknown keys → InvalidOptionError. undefined-valued keys request nothing and are ignored. */
export function checkKeys(backend: string, where: string, opts: unknown, allowed: Readonly<Record<string, true>>): void {
  if (opts === undefined) return
  if (opts === null || typeof opts !== 'object' || Array.isArray(opts)) {
    throw new InvalidOptionError(backend, where, ['<options>'], `options must be an object, got ${opts === null ? 'null' : Array.isArray(opts) ? 'array' : typeof opts}`)
  }
  const unknown = Object.keys(opts).filter(
    (k) => (opts as Record<string, unknown>)[k] !== undefined && !Object.prototype.hasOwnProperty.call(allowed, k),
  )
  if (unknown.length) throw new InvalidOptionError(backend, where, unknown)
}

/** A timeout must be a positive finite number. 0 / negative / null / NaN / Infinity → InvalidOption. */
export function checkTimeout(backend: string, where: string, key: string, v: unknown): void {
  if (v === undefined) return
  if (typeof v !== 'number' || !Number.isFinite(v) || v <= 0) {
    throw new InvalidOptionError(backend, where, [key], `must be a positive number of ms (no unlimited mode), got ${String(v)} —`)
  }
}

export function checkEnum(backend: string, where: string, key: string, v: unknown, allowed: readonly unknown[]): void {
  if (v === undefined) return
  if (!allowed.includes(v)) throw new InvalidOptionError(backend, where, [key], `must be one of ${allowed.map((a) => JSON.stringify(a)).join(' | ')}, got ${JSON.stringify(v)} —`)
}

export function checkBool(backend: string, where: string, key: string, v: unknown): void {
  if (v !== undefined && typeof v !== 'boolean') throw new InvalidOptionError(backend, where, [key], `must be boolean, got ${typeof v} —`)
}

export function checkPositiveInt(backend: string, where: string, key: string, v: unknown, allowZero = false): void {
  if (v === undefined) return
  if (typeof v !== 'number' || !Number.isInteger(v) || v < 0 || (!allowZero && v === 0)) {
    throw new InvalidOptionError(backend, where, [key], `must be a ${allowZero ? 'non-negative' : 'positive'} integer, got ${String(v)} —`)
  }
}

const TIMEOUT_KEYS: KeyTable<Timeouts> = { query: true, input: true, lifecycle: true }

/** Merge constructor `timeouts` over the defaults (each value validated). */
export function resolveTimeouts(backend: string, t: Partial<Timeouts> | undefined): Timeouts {
  checkKeys(backend, 'timeouts', t, TIMEOUT_KEYS)
  for (const k of Object.keys(TIMEOUT_KEYS) as Array<keyof Timeouts>) checkTimeout(backend, 'timeouts', k, t?.[k])
  return { ...DEFAULT_TIMEOUTS, ...Object.fromEntries(Object.entries(t ?? {}).filter(([, v]) => v !== undefined)) }
}

// ---- LaunchSpec (shared by every backend's createSession) ----

const LAUNCH_KEYS: KeyTable<LaunchSpec> = { argv: true, env: true, cwd: true, size: true, transcript: true, title: true }
const TRANSCRIPT_SPEC_KEYS: KeyTable<TranscriptSpec> = { file: true, format: true }
const SIZE_KEYS = { cols: true, rows: true } as const

/** Validate a LaunchSpec (shape, types, env names, size, transcript) before anything runs. */
export function checkLaunchSpec(backend: string, where: string, spec: unknown): asserts spec is LaunchSpec {
  checkKeys(backend, where, spec, LAUNCH_KEYS)
  const s = spec as LaunchSpec | undefined
  if (!s || !Array.isArray(s.argv) || s.argv.length === 0 || !s.argv.every((a) => typeof a === 'string')) {
    throw new InvalidOptionError(backend, where, ['argv'], 'must be a non-empty string array —')
  }
  if (s.argv[0] === '') throw new InvalidOptionError(backend, where, ['argv'], 'argv[0] must not be empty —')
  if (s.cwd !== undefined && typeof s.cwd !== 'string') throw new InvalidOptionError(backend, where, ['cwd'], 'must be a string —')
  if (s.title !== undefined && typeof s.title !== 'string') throw new InvalidOptionError(backend, where, ['title'], 'must be a string —')
  if (s.env !== undefined) {
    if (s.env === null || typeof s.env !== 'object' || Array.isArray(s.env)) throw new InvalidOptionError(backend, where, ['env'], 'must be an object —')
    for (const [k, v] of Object.entries(s.env)) {
      if (!/^[A-Za-z_][A-Za-z0-9_]*$/.test(k) || typeof v !== 'string') throw new InvalidOptionError(backend, where, [`env.${k}`], 'invalid env entry —')
    }
  }
  if (s.size !== undefined) {
    checkKeys(backend, where, s.size, SIZE_KEYS)
    checkPositiveInt(backend, where, 'size.cols', s.size.cols)
    checkPositiveInt(backend, where, 'size.rows', s.size.rows)
    if (s.size.cols === undefined || s.size.rows === undefined) throw new InvalidOptionError(backend, where, ['size'], 'needs cols and rows —')
  }
  if (s.transcript !== undefined) {
    checkKeys(backend, where, s.transcript, TRANSCRIPT_SPEC_KEYS)
    checkEnum(backend, where, 'transcript.format', s.transcript.format, ['raw', 'rendered'])
    if (s.transcript.format === undefined) throw new InvalidOptionError(backend, where, ['transcript.format'], 'is required —')
    if (typeof s.transcript.file !== 'string' || !s.transcript.file) throw new InvalidOptionError(backend, where, ['transcript.file'], 'must be a non-empty path —')
  }
}

// ---- names (A8: keep today's rules; ONE normalization point) ----

/**
 * Logical session names: `^[A-Za-z0-9_-]{1,64}$`. Stricter than messenger's `[A-Za-z0-9._-]`
 * by '.', which tmux silently rewrites to '_' (`new-session -s a.b` → `a_b`) — a name that cannot
 * round-trip on tmux cannot be portable.
 */
export const NAME_RE = /^[A-Za-z0-9_-]{1,64}$/
const NAMESPACE_RE = /^[A-Za-z0-9_-]{0,16}$/

export interface Namer {
  readonly namespace: string
  /** Logical → backend name. A name already carrying the namespace is accepted as-is (0.4 rule). */
  toBackend(logical: string): string
  /** Backend → logical, or null when the name is outside this namespace. */
  fromBackend(backendName: string): string | null
}

export function createNamer(backend: string, namespace: string): Namer {
  if (typeof namespace !== 'string' || !NAMESPACE_RE.test(namespace)) {
    throw new InvalidOptionError(backend, 'options', ['namespace'], `must match ${NAMESPACE_RE}, got ${JSON.stringify(namespace)} —`)
  }
  const check = (name: unknown): string => {
    if (typeof name !== 'string') throw new InvalidNameError(backend, String(name), 'not a string')
    if (!NAME_RE.test(name)) {
      throw new InvalidNameError(backend, name, name.length === 0 ? 'empty' : name.length > 64 ? 'longer than 64' : `allowed characters are ${NAME_RE}`)
    }
    return name
  }
  return {
    namespace,
    toBackend(logical) {
      check(logical)
      if (namespace && logical.startsWith(namespace) && logical.length > namespace.length) return logical
      return namespace + logical
    },
    fromBackend(name) {
      if (!namespace) return name
      return name.startsWith(namespace) && name.length > namespace.length ? name.slice(namespace.length) : null
    },
  }
}

// ---- capabilities ----

export const CAPABILITY_PATHS: readonly CapabilityPath[] = [
  'interactiveAttach',
  'input.bracketedPaste',
  'input.keyNames',
  'capture.ansi',
  'capture.joinWrapped',
  'capture.history',
  'watch.screen',
  'watch.raw',
  'transcript.raw',
  'transcript.rendered',
  'transcript.atCreate.raw',
  'transcript.atCreate.rendered',
  'session.rename',
  'identity.processTree',
]

/** Value at a dotted path; anything not a literal `true` (or an unknown path) is unsupported. */
export function hasCapability(c: Capabilities, path: string): boolean {
  if (!(CAPABILITY_PATHS as readonly string[]).includes(path)) return false
  let v: unknown = c
  for (const part of path.split('.')) {
    if (v === null || typeof v !== 'object' || !Object.prototype.hasOwnProperty.call(v, part)) return false
    v = (v as Record<string, unknown>)[part]
  }
  return v === true
}

export function assertCapabilities(backend: string, version: string, c: Capabilities, caps: readonly string[]): void {
  if (!Array.isArray(caps)) throw new InvalidOptionError(backend, 'requireCapabilities', ['caps'], 'must be an array —')
  const missing = [...new Set(caps)].filter((p) => !hasCapability(c, p))
  if (missing.length) throw new CapabilityUnsupportedError(backend, missing, version)
}

// ---- key names (pressKeys vocabulary; mirrors @ist/conpty-supervisor keys.ts) ----

const NAMED_KEYS = [
  'Enter', 'Escape', 'Tab', 'BTab', 'Space', 'BSpace',
  'Up', 'Down', 'Right', 'Left', 'Home', 'End',
  'IC', 'Insert', 'DC', 'Delete', 'PPage', 'PageUp', 'PgUp', 'NPage', 'PageDown', 'PgDn',
  'F1', 'F2', 'F3', 'F4', 'F5', 'F6', 'F7', 'F8', 'F9', 'F10', 'F11', 'F12',
  'KP0', 'KP1', 'KP2', 'KP3', 'KP4', 'KP5', 'KP6', 'KP7', 'KP8', 'KP9',
  'KP/', 'KP*', 'KP-', 'KP+', 'KP.', 'KPEnter',
] as const
export const KEY_NAMES: readonly string[] = NAMED_KEYS
const NAMED_LOWER = new Set(NAMED_KEYS.map((k) => k.toLowerCase()))

/**
 * A key token: optional `C-`/`M-`/`S-` modifiers, then a named key or ONE printable character.
 * Unknown tokens → InvalidOptionError (never typed as text — that is typeText's job).
 */
export function checkKeyName(backend: string, key: unknown): void {
  const bad = (why: string) => new InvalidOptionError(backend, 'pressKeys', [String(key)], `unknown key name (${why}) —`)
  if (typeof key !== 'string' || key.length === 0) throw bad('empty')
  let rest = key
  while (rest.length > 2 && rest[1] === '-' && 'CMScms'.includes(rest[0])) rest = rest.slice(2)
  if (NAMED_LOWER.has(rest.toLowerCase())) return
  const cps = [...rest]
  if (cps.length !== 1) throw bad('not a key name')
  const cp = cps[0].codePointAt(0)!
  if (cp < 0x20 || cp === 0x7f || /\s/u.test(cps[0])) throw bad('control/whitespace character — use a named key')
}
