/**
 * tmux key-name → VT input bytes (ConPTY `send(..., { asKeyName: true })`).
 *
 * Mirrors the tmux `send-keys` key-name system (key-string.c) so a consumer written against
 * tmux (`imessenger key S Down Enter`, smon approvals, sbot) behaves identically on win32:
 *   - Named keys are matched case-insensitively (tmux uses strcasecmp): Enter, Escape, Tab,
 *     BTab, Space, BSpace, Up/Down/Left/Right, Home, End, IC/Insert, DC/Delete,
 *     PPage/PageUp/PgUp, NPage/PageDown/PgDn, F1–F12, KP0–KP9, KP/ KP* KP- KP+ KP. KPEnter.
 *   - Modifier prefixes `C-` / `M-` / `S-` (any order, case-insensitive) and the `^x` ctrl form.
 *   - A single character (one code point) is sent as itself — tmux accepts it as a key.
 *   - Bytes follow tmux's input_key_defaults (input-keys.c), e.g. Home = `ESC[1~`, F1 = `ESC OP`,
 *     modified cursor/function keys use the xterm `CSI 1;<mod>X` / `CSI <n>;<mod>~` forms.
 *   - Arrow keys honour the app's DECCKM (application cursor keys) mode, like tmux:
 *     normal `ESC[A`, application `ESC OA`.
 *
 * Anything else THROWS `UnknownKeyNameError` — it is never typed as literal text (the previous
 * MVP passed unknown tokens through, so `Down` was typed as the word "Down": a silent misfire on
 * an approval dialog). Literal text belongs to `send` without `asKeyName`.
 */

export class UnknownKeyNameError extends Error {
  constructor(public readonly key: string, detail?: string) {
    super(`unknown key name: ${JSON.stringify(key)}${detail ? ` (${detail})` : ''}`)
    this.name = 'UnknownKeyNameError'
  }
}

export interface KeyModes {
  /** DECCKM — application cursor keys (`CSI ? 1 h`). Default false. */
  applicationCursorKeys?: boolean
}

const ESC = '\x1b'

/** Canonical key → { base bytes, modified-form builder }. */
type KeyDef =
  | { kind: 'plain'; bytes: string } // no CSI-modifier form (Enter, Tab, KP digits …)
  | { kind: 'cursor'; final: string } // arrows / Home / End: CSI <final>, CSI 1;m <final>
  | { kind: 'tilde'; code: number } // CSI <code> ~, CSI <code>;m ~
  | { kind: 'ss3'; final: string } // F1–F4: ESC O <final>, CSI 1;m <final>

const KEYS = new Map<string, { name: string; def: KeyDef }>()
function def(names: string[], d: KeyDef): void {
  for (const n of names) KEYS.set(n.toLowerCase(), { name: names[0], def: d })
}

def(['Enter'], { kind: 'plain', bytes: '\r' })
def(['Escape'], { kind: 'plain', bytes: ESC })
def(['Tab'], { kind: 'plain', bytes: '\t' })
def(['BTab'], { kind: 'plain', bytes: `${ESC}[Z` })
def(['Space'], { kind: 'plain', bytes: ' ' })
def(['BSpace'], { kind: 'plain', bytes: '\x7f' })
def(['Up'], { kind: 'cursor', final: 'A' })
def(['Down'], { kind: 'cursor', final: 'B' })
def(['Right'], { kind: 'cursor', final: 'C' })
def(['Left'], { kind: 'cursor', final: 'D' })
// tmux sends Home/End as the tilde forms unmodified, CSI 1;m H/F when modified.
def(['Home'], { kind: 'tilde', code: 1 })
def(['End'], { kind: 'tilde', code: 4 })
def(['IC', 'Insert'], { kind: 'tilde', code: 2 })
def(['DC', 'Delete'], { kind: 'tilde', code: 3 })
def(['PPage', 'PageUp', 'PgUp'], { kind: 'tilde', code: 5 })
def(['NPage', 'PageDown', 'PgDn'], { kind: 'tilde', code: 6 })
def(['F1'], { kind: 'ss3', final: 'P' })
def(['F2'], { kind: 'ss3', final: 'Q' })
def(['F3'], { kind: 'ss3', final: 'R' })
def(['F4'], { kind: 'ss3', final: 'S' })
const FTILDE: Array<[string, number]> = [
  ['F5', 15], ['F6', 17], ['F7', 18], ['F8', 19], ['F9', 20], ['F10', 21], ['F11', 23], ['F12', 24],
]
for (const [n, code] of FTILDE) def([n], { kind: 'tilde', code })
// Keypad (numeric / non-application keypad mode — tmux's default output).
for (let i = 0; i <= 9; i++) def([`KP${i}`], { kind: 'plain', bytes: String(i) })
def(['KP/'], { kind: 'plain', bytes: '/' })
def(['KP*'], { kind: 'plain', bytes: '*' })
def(['KP-'], { kind: 'plain', bytes: '-' })
def(['KP+'], { kind: 'plain', bytes: '+' })
def(['KP.'], { kind: 'plain', bytes: '.' })
// tmux emits LF for KPEnter, but a ConPTY cooked console swallows a bare LF — CR is what
// actually submits on win32 (same reason ConPtyBackend.sendText normalizes \n → \r).
def(['KPEnter'], { kind: 'plain', bytes: '\r' })

interface Mods {
  ctrl: boolean
  meta: boolean
  shift: boolean
}

/** xterm modifier parameter: 1 + shift(1) + meta(2) + ctrl(4). */
function modParam(m: Mods): number {
  return 1 + (m.shift ? 1 : 0) + (m.meta ? 2 : 0) + (m.ctrl ? 4 : 0)
}

/** Ctrl applied to a single character (C-a → 0x01, C-[ → ESC, C-Space/C-@ → NUL …). */
function ctrlChar(ch: string, original: string): string {
  if (ch === ' ' || ch === '@' || ch === '2') return '\x00'
  if (ch === '?') return '\x7f'
  const lower = ch.toLowerCase()
  if (lower >= 'a' && lower <= 'z') return String.fromCharCode(lower.charCodeAt(0) - 0x60)
  const map: Record<string, string> = { '[': '\x1b', '\\': '\x1c', ']': '\x1d', '^': '\x1e', _: '\x1f', '3': '\x1b', '4': '\x1c', '5': '\x1d', '6': '\x1e', '7': '\x1f', '8': '\x7f' }
  const b = map[ch]
  if (b === undefined) throw new UnknownKeyNameError(original, `no control code for ${JSON.stringify(ch)}`)
  return b
}

/** Split `C-M-x` / `^x` into modifiers + base token (tmux key_string_get_modifiers). */
function splitModifiers(key: string): { mods: Mods; base: string } {
  const mods: Mods = { ctrl: false, meta: false, shift: false }
  let rest = key
  for (;;) {
    if (rest.length > 2 && rest[1] === '-') {
      const m = rest[0].toUpperCase()
      if (m === 'C') mods.ctrl = true
      else if (m === 'M') mods.meta = true
      else if (m === 'S') mods.shift = true
      else break
      rest = rest.slice(2)
      continue
    }
    if (rest.length === 2 && rest[0] === '^') {
      mods.ctrl = true
      rest = rest.slice(1)
    }
    break
  }
  return { mods, base: rest }
}

function isSingleCodePoint(s: string): boolean {
  return s.length > 0 && [...s].length === 1
}

/**
 * Translate one tmux key-name token to the bytes to write to the pty.
 * @throws UnknownKeyNameError for a token tmux would not accept as a key name.
 */
export function keyNameToBytes(key: string, modes: KeyModes = {}): string {
  if (typeof key !== 'string' || key.length === 0) throw new UnknownKeyNameError(String(key), 'empty')
  const { mods, base } = splitModifiers(key)
  const anyMod = mods.ctrl || mods.meta || mods.shift
  const named = KEYS.get(base.toLowerCase())

  if (named) {
    const d = named.def
    if (!anyMod) {
      switch (d.kind) {
        case 'plain':
          return d.bytes
        case 'cursor':
          return modes.applicationCursorKeys ? `${ESC}O${d.final}` : `${ESC}[${d.final}`
        case 'tilde':
          return `${ESC}[${d.code}~`
        case 'ss3':
          return `${ESC}O${d.final}`
      }
    }
    const m = modParam(mods)
    switch (d.kind) {
      case 'cursor':
      case 'ss3':
        return `${ESC}[1;${m}${d.final}`
      case 'tilde':
        // Home/End use the cursor-style final when modified (tmux: CSI 1;m H / CSI 1;m F).
        if (d.code === 1) return `${ESC}[1;${m}H`
        if (d.code === 4) return `${ESC}[1;${m}F`
        return `${ESC}[${d.code};${m}~`
      case 'plain': {
        // Modifiers on plain keys: S-Tab = BTab, C-Space = NUL, meta = ESC prefix.
        let bytes = d.bytes
        let shift = mods.shift
        let ctrl = mods.ctrl
        if (named.name === 'Tab' && shift) {
          bytes = `${ESC}[Z`
          shift = false
        }
        if (named.name === 'Space' && ctrl) {
          bytes = '\x00'
          ctrl = false
        }
        if (shift || ctrl) {
          throw new UnknownKeyNameError(key, `modifier not representable for ${named.name}`)
        }
        return mods.meta ? `${ESC}${bytes}` : bytes
      }
    }
  }

  if (isSingleCodePoint(base)) {
    let bytes = base
    if (mods.shift) bytes = bytes.toUpperCase()
    if (mods.ctrl) bytes = ctrlChar(bytes, key)
    return mods.meta ? `${ESC}${bytes}` : bytes
  }

  throw new UnknownKeyNameError(key)
}
