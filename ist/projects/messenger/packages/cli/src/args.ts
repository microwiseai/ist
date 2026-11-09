/**
 * Strict argv parsing shared by all subcommands (pure, testable).
 *
 * Rules:
 *  - Only the options a command declares are accepted. Any other `--xxx`
 *    token is an error. Before this, unknown options such as `--no-wait`
 *    were silently glued onto the message body.
 *  - A bare `--` ends option parsing. Every token after it is positional,
 *    even if it starts with `--` (e.g. `send w -- --literal text`).
 *  - Value options (e.g. `--from <s>`) consume the next token, which must exist.
 */

export interface ArgSpec {
  /** Boolean options, e.g. ['--skip-verify'] */
  flags?: string[]
  /** Options taking one value, e.g. ['--from'] */
  values?: string[]
}

export interface ParsedArgs {
  positional: string[]
  flags: Set<string>
  values: Map<string, string>
}

export function parseArgs(args: string[], spec: ArgSpec = {}): ParsedArgs | { error: string } {
  const flagSet = new Set(spec.flags ?? [])
  const valueSet = new Set(spec.values ?? [])
  const positional: string[] = []
  const flags = new Set<string>()
  const values = new Map<string, string>()
  const unknown: string[] = []

  for (let i = 0; i < args.length; i++) {
    const a = args[i]
    if (a === '--') {
      positional.push(...args.slice(i + 1))
      break
    }
    if (!a.startsWith('--')) {
      positional.push(a)
      continue
    }
    if (flagSet.has(a)) {
      flags.add(a)
    } else if (valueSet.has(a)) {
      if (i + 1 >= args.length) return { error: `Option ${a} requires a value` }
      values.set(a, args[++i])
    } else {
      unknown.push(a)
    }
  }

  if (unknown.length > 0) {
    const known = [...flagSet, ...valueSet]
    return {
      error:
        `Unsupported option${unknown.length > 1 ? 's' : ''}: ${unknown.join(', ')} — nothing sent` +
        ` (supported: ${known.length ? known.join(', ') : 'none'}; put '--' before text that starts with '--')`,
    }
  }
  return { positional, flags, values }
}

/**
 * Event-log options accepted by every command that types into a session
 * (send, cancel, key, approve, approve-key). They only fill the log line.
 */
export const LOG_VALUES = ['--from', '--caller']
/** send also takes --kind (explicit message classification for the log). */
export const SEND_LOG_VALUES = [...LOG_VALUES, '--kind', '--file']

export interface LogMeta {
  /** First positional token (the target session), if any */
  target?: string
  from?: string
  caller?: string
  kind?: string
}

/**
 * Lenient pre-scan for the event log: picks --from/--caller/--kind and the
 * target even when the argv is otherwise invalid (so a bad-args line still
 * names who and what). `values` = every value option of the command, so their
 * values are not mistaken for the target. Never fails.
 */
export function scanLogMeta(args: string[], values: string[]): LogMeta {
  const out: LogMeta = {}
  const take = (name: string, v: string) => {
    if (name === '--from') out.from = v
    else if (name === '--caller') out.caller = v
    else if (name === '--kind') out.kind = v
  }
  for (let i = 0; i < args.length; i++) {
    const a = args[i]
    if (a === '--') {
      if (out.target === undefined && i + 1 < args.length) out.target = args[i + 1]
      break
    }
    if (a.startsWith('--')) {
      if (values.includes(a) && i + 1 < args.length) take(a, args[++i])
      continue
    }
    if (out.target === undefined) out.target = a
  }
  return out
}

export const SEND_USAGE = 'Usage: imessenger send <session> <message> | --file <path|-> [--from <session>] [--caller <name>] [--kind <kind>] [--skip-verify] [-- <text starting with -->]'
export const APPROVE_USAGE = 'Usage: imessenger approve <session> [option] [--force] [--from <session>] [--caller <name>]'
export const CANCEL_USAGE = 'Usage: imessenger cancel <session> [--from <session>] [--caller <name>]'

export interface SendArgs {
  target: string
  /** '' when the text comes from --file */
  message: string
  /** --file <path>: read the message from the file; '-' = stdin (long texts, Windows 8KB argv limit) */
  file?: string
  from?: string
  skipVerify: boolean
}

/** send <session> <message...> — message tokens are joined with spaces */
export function parseSendArgs(args: string[]): SendArgs | { error: string } {
  const p = parseArgs(args, { flags: ['--skip-verify'], values: SEND_LOG_VALUES })
  if ('error' in p) return p
  const file = p.values.get('--file')
  if (file !== undefined) {
    if (file === '') return { error: 'Option --file needs a path (or - for stdin)' }
    if (p.positional.length !== 1) return { error: 'With --file, give only the session (the message comes from the file / stdin)' }
    return { target: p.positional[0], message: '', file, from: p.values.get('--from'), skipVerify: p.flags.has('--skip-verify') }
  }
  if (p.positional.length < 2) return { error: SEND_USAGE }
  return {
    target: p.positional[0],
    message: p.positional.slice(1).join(' '),
    from: p.values.get('--from'),
    skipVerify: p.flags.has('--skip-verify'),
  }
}

export const SUBMIT_USAGE =
  "Usage: printf '%s' \"<text>\" | imessenger submit <session> --text-stdin [--sha12 <12hex>] [--json] [--from <session>] [--caller <name>]"
/** All value options of `submit` (for the log pre-scan) */
export const SUBMIT_VALUES = ['--sha12', ...LOG_VALUES]

export interface SubmitArgs {
  target: string
  textStdin: boolean
  sha12?: string
  json: boolean
}

/**
 * submit <session> --text-stdin [--sha12 <12hex>] [--json]. --text-stdin is required.
 * The text itself is read from stdin by the caller.
 */
export function parseSubmitArgs(args: string[]): SubmitArgs | { error: string } {
  const p = parseArgs(args, { flags: ['--text-stdin', '--json'], values: SUBMIT_VALUES })
  if ('error' in p) return p
  if (p.positional.length !== 1) return { error: SUBMIT_USAGE }
  if (!p.flags.has('--text-stdin')) return { error: 'Option --text-stdin is required (the text is read from stdin)' }
  const sha12 = p.values.get('--sha12')
  if (sha12 !== undefined && !/^[0-9a-f]{12}$/.test(sha12)) return { error: 'Option --sha12 needs 12 lowercase hex characters' }
  return { target: p.positional[0], textStdin: true, ...(sha12 !== undefined ? { sha12 } : {}), json: p.flags.has('--json') }
}

export interface ApproveArgs {
  target: string
  option: string
  force: boolean
}

/** approve <session> [option] [--force] */
export function parseApproveArgs(args: string[]): ApproveArgs | { error: string } {
  const p = parseArgs(args, { flags: ['--force'], values: LOG_VALUES })
  if ('error' in p) return p
  if (p.positional.length < 1 || p.positional.length > 2) return { error: APPROVE_USAGE }
  return { target: p.positional[0], option: p.positional[1] || '1', force: p.flags.has('--force') }
}

/** cancel <session> — only the log options, exactly one positional */
export function parseCancelArgs(args: string[]): { target: string } | { error: string } {
  const p = parseArgs(args, { values: LOG_VALUES })
  if ('error' in p) return p
  if (p.positional.length !== 1) return { error: CANCEL_USAGE }
  return { target: p.positional[0] }
}
