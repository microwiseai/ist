import { mkdir, readFile, rename, writeFile } from 'node:fs/promises'
import { dirname, join } from 'node:path'
import {
  applyEdits,
  modify,
  parse,
  printParseErrorCode,
  type ParseError,
  type FormattingOptions,
} from 'jsonc-parser'
import { resolveUserSettingsPath, type ResolveOptions } from './paths.js'

export interface InjectOptions extends ResolveOptions {
  /**
   * Create the settings file (and parent directories) if it does not exist.
   * Default: `true`. When `false` and the file is missing, the call fails with
   * `ok: false`.
   */
  create?: boolean
  /**
   * Formatting used when jsonc-parser inserts new keys. Applied only to the
   * edited region; existing formatting/comments are preserved.
   */
  formatting?: FormattingOptions
}

/** Result of a single-key injection. */
export interface InjectResult {
  /** True if the file was written (value was added or changed). */
  changed: boolean
  /** Absolute settings.json path that was targeted. */
  path: string
  /** Value at the key before the operation (`undefined` if absent). */
  before: unknown
  /** Value at the key after the operation. */
  after: unknown
  /** False when the operation failed (e.g. corrupted JSON, missing file with create:false). */
  ok: boolean
  /** Failure reason when `ok` is false. */
  error?: string
}

/** Result of a multi-key injection. `before`/`after` are keyed maps of the affected keys. */
export interface InjectManyResult {
  changed: boolean
  path: string
  before: Record<string, unknown>
  after: Record<string, unknown>
  ok: boolean
  error?: string
}

const DEFAULT_FORMATTING: FormattingOptions = {
  tabSize: 2,
  insertSpaces: true,
  eol: '\n',
}

/** Structural deep equality good enough for JSON values (scalars/arrays/plain objects). */
function jsonEqual(a: unknown, b: unknown): boolean {
  if (a === b) return true
  if (typeof a !== typeof b) return false
  if (a === null || b === null) return a === b
  if (typeof a !== 'object') return false

  if (Array.isArray(a) || Array.isArray(b)) {
    if (!Array.isArray(a) || !Array.isArray(b)) return false
    if (a.length !== b.length) return false
    return a.every((v, i) => jsonEqual(v, b[i]))
  }

  const ao = a as Record<string, unknown>
  const bo = b as Record<string, unknown>
  const aKeys = Object.keys(ao)
  const bKeys = Object.keys(bo)
  if (aKeys.length !== bKeys.length) return false
  return aKeys.every((k) => Object.prototype.hasOwnProperty.call(bo, k) && jsonEqual(ao[k], bo[k]))
}

interface LoadedSettings {
  text: string
  exists: boolean
  data: Record<string, unknown>
}

/**
 * Read + JSONC-parse the settings file. Comments and trailing commas are
 * tolerated; a genuinely malformed file throws (so the caller can fail cleanly
 * without a partial write).
 */
async function loadSettings(path: string, create: boolean): Promise<LoadedSettings> {
  let text: string
  try {
    text = await readFile(path, 'utf8')
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === 'ENOENT') {
      if (!create) {
        throw new Error(`settings.json not found and create=false: ${path}`)
      }
      return { text: '{}\n', exists: false, data: {} }
    }
    throw err
  }

  // Blank/whitespace-only file is treated as an empty object (valid, editable).
  if (text.trim() === '') {
    return { text: '{}\n', exists: true, data: {} }
  }

  const errors: ParseError[] = []
  const data = parse(text, errors, {
    allowTrailingComma: true,
    disallowComments: false,
  }) as unknown

  if (errors.length > 0) {
    const detail = errors
      .map((e) => `${printParseErrorCode(e.error)}@${e.offset}`)
      .join(', ')
    throw new Error(`Malformed JSON/JSONC in ${path}: ${detail}`)
  }

  if (data === null || typeof data !== 'object' || Array.isArray(data)) {
    throw new Error(`settings.json root is not a JSON object: ${path}`)
  }

  return { text, exists: true, data: data as Record<string, unknown> }
}

/** Atomic write: write to a sibling temp file, then rename over the target. */
async function atomicWrite(path: string, contents: string): Promise<void> {
  await mkdir(dirname(path), { recursive: true })
  const tmp = join(dirname(path), `.settings.json.${process.pid}.tmp`)
  await writeFile(tmp, contents, 'utf8')
  await rename(tmp, path)
}

/**
 * Idempotently ensure a set of VSCode user settings keys have the given values.
 *
 * VSCode settings keys are FLAT dotted strings (e.g. `terminal.integrated.tabs.title`)
 * — they are treated as single object keys, not nested paths.
 *
 * - No-write when every key already equals the requested value.
 * - JSONC-safe: comments and trailing commas in the existing file are preserved.
 * - Fails (no partial write) if the existing file is malformed.
 */
export async function ensureVSCodeUserSettings(
  map: Record<string, unknown>,
  opts: InjectOptions = {},
): Promise<InjectManyResult> {
  const path = resolveUserSettingsPath(opts)
  const create = opts.create ?? true
  const formatting = { ...DEFAULT_FORMATTING, ...opts.formatting }

  const before: Record<string, unknown> = {}
  const after: Record<string, unknown> = {}

  let loaded: LoadedSettings
  try {
    loaded = await loadSettings(path, create)
  } catch (err) {
    return {
      changed: false,
      path,
      before,
      after,
      ok: false,
      error: err instanceof Error ? err.message : String(err),
    }
  }

  let text = loaded.text
  let changed = false

  for (const [key, value] of Object.entries(map)) {
    const current = loaded.data[key]
    before[key] = current
    if (jsonEqual(current, value)) {
      after[key] = current
      continue
    }
    // Flat key: pass as a single path segment so dotted keys stay flat.
    const edits = modify(text, [key], value, { formattingOptions: formatting })
    text = applyEdits(text, edits)
    after[key] = value
    changed = true
  }

  if (changed) {
    try {
      await atomicWrite(path, text)
    } catch (err) {
      return {
        changed: false,
        path,
        before,
        after,
        ok: false,
        error: err instanceof Error ? err.message : String(err),
      }
    }
  }

  return { changed, path, before, after, ok: true }
}

/**
 * Idempotently ensure a single VSCode user setting key has the given value.
 * Thin wrapper over {@link ensureVSCodeUserSettings}.
 */
export async function ensureVSCodeUserSetting(
  key: string,
  value: unknown,
  opts: InjectOptions = {},
): Promise<InjectResult> {
  const many = await ensureVSCodeUserSettings({ [key]: value }, opts)
  return {
    changed: many.changed,
    path: many.path,
    before: many.before[key],
    after: many.after[key],
    ok: many.ok,
    error: many.error,
  }
}

/** Outcome of {@link ensureVSCodeUserSettingIfAbsent}. */
export type IfAbsentStatus =
  /** Key was absent and has been written. */
  | 'inserted'
  /** Key already equals the requested value — nothing written. */
  | 'unchanged'
  /** Key holds a different, user-chosen value — left untouched (caller may notify). */
  | 'kept-user-value'
  /** Could not read/parse/write (file untouched). */
  | 'error'

export interface IfAbsentResult {
  status: IfAbsentStatus
  /** Absolute settings.json path that was targeted. */
  path: string
  /** Value at the key before the call (`undefined` if absent). */
  before: unknown
  /** Value at the key after the call. */
  after: unknown
  ok: boolean
  error?: string
}

/**
 * Write `key = value` ONLY when the key is absent. Never overwrites a value the
 * user already set (reported as `kept-user-value`). JSONC-safe, atomic, and a
 * byte-for-byte no-op unless it actually inserts.
 */
export async function ensureVSCodeUserSettingIfAbsent(
  key: string,
  value: unknown,
  opts: InjectOptions = {},
): Promise<IfAbsentResult> {
  let path: string
  try {
    path = resolveUserSettingsPath(opts)
  } catch (err) {
    return { status: 'error', path: '', before: undefined, after: undefined, ok: false, error: errMsg(err) }
  }
  const create = opts.create ?? true
  const formatting = { ...DEFAULT_FORMATTING, ...opts.formatting }

  let loaded: LoadedSettings
  try {
    loaded = await loadSettings(path, create)
  } catch (err) {
    return { status: 'error', path, before: undefined, after: undefined, ok: false, error: errMsg(err) }
  }

  if (Object.prototype.hasOwnProperty.call(loaded.data, key)) {
    const current = loaded.data[key]
    return {
      status: jsonEqual(current, value) ? 'unchanged' : 'kept-user-value',
      path,
      before: current,
      after: current,
      ok: true,
    }
  }

  const text = applyEdits(loaded.text, modify(loaded.text, [key], value, { formattingOptions: formatting }))
  try {
    await atomicWrite(path, text)
  } catch (err) {
    return { status: 'error', path, before: undefined, after: undefined, ok: false, error: errMsg(err) }
  }
  return { status: 'inserted', path, before: undefined, after: value, ok: true }
}

function errMsg(err: unknown): string {
  return err instanceof Error ? err.message : String(err)
}
