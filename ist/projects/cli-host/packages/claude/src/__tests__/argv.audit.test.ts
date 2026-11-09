/**
 * (C) argv special-character audit.
 *
 * Fixture = the special-character shapes found by scanning all 33 parseable
 * ~/.ist/profiles (2026-10-31, ClaudeCliHost.buildArgs, linux):
 *   --system-prompt   : space newline backtick ' " , ( ) * | < > & ; $ ^ = \
 *   --allowed-tools   : ( ) * and SPACE (44 patterns, e.g. foreman "Bash(foreman key:*)",
 *                       post-operator "Bash(post auth status:*)")
 *   --disallowed-tools: none in current profiles
 * Quotes in tool patterns do not occur today but are covered (3b) so they can't
 * silently break later.
 */
import { describe, it, expect } from 'vitest'
import * as fs from 'node:fs'
import * as os from 'node:os'
import * as path from 'node:path'
import { ClaudeCliHost, DEFAULT_SETTINGS_ENV } from '../ClaudeCliHost'

const ALLOW = [
  'Read',
  'Bash(pwd)',
  'Bash(git log:*)', // space (most common real shape)
  'Bash(post auth status:*)', // multiple spaces
  'Bash(echo "a b":*)', // double quotes + space
  "Bash(echo 'x y':*)", // single quotes + space
  'Bash(echo 100%:*)',
  'Bash(a ^ b & c | d < e > f !g:*)'
]
const DENY = ['Bash(rm -rf:*)', "Write(it's here)"]
const PROMPT = 'Line1 `tick` "dq" \'sq\' 100% ^ & | < > ! ; $HOME = \\back\nLine2\r\nLine3'

/** Minimal POSIX sh word splitter for single-quoted words (what buildCommand emits). */
function shSplit(cmd: string): string[] {
  const out: string[] = []
  let cur = ''
  let inWord = false
  for (let i = 0; i < cmd.length; i++) {
    const c = cmd[i]
    if (c === "'") {
      const end = cmd.indexOf("'", i + 1)
      if (end < 0) throw new Error(`unterminated quote at ${i}`)
      cur += cmd.slice(i + 1, end)
      i = end
      inWord = true
    } else if (c === '\\') {
      cur += cmd[++i]
      inWord = true
    } else if (c === ' ') {
      if (inWord) out.push(cur)
      cur = ''
      inWord = false
    } else {
      cur += c
      inWord = true
    }
  }
  if (inWord) out.push(cur)
  return out
}

const profile = { name: 'audit', systemPrompt: PROMPT, permissions: { allow: ALLOW, deny: DENY } }

describe('argv audit (non-win32)', () => {
  const h = new ClaudeCliHost({ platform: 'linux' })

  it('3b: buildArgs keeps every --allowed-tools / --disallowed-tools pattern as ONE untouched element', () => {
    const argv = h.buildArgs({ profile })
    const values = (flag: string) => argv.flatMap((a, i) => (argv[i - 1] === flag ? [a] : []))
    expect(values('--allowed-tools')).toEqual(ALLOW)
    expect(values('--disallowed-tools')).toEqual(DENY)
    expect(values('--system-prompt')).toEqual([PROMPT])
  })

  it('3b: buildCommand shell string splits back into exactly the buildArgs argv (spaces + quotes preserved)', () => {
    expect(shSplit(h.buildCommand({ profile }))).toEqual(h.buildArgs({ profile }))
  })

  it('settings: exactly ONE --settings (inline JSON) with default env; caller --settings merged, caller env keys win', () => {
    const argv = h.buildArgs({
      profile,
      extraArgs: ['--verbose', '--settings', '{"model":"m","env":{"CLAUDE_CODE_DISABLE_FEEDBACK_SURVEY":"0","A":"b c"}}', '--x']
    })
    expect(argv.filter((a) => a === '--settings')).toHaveLength(1)
    expect(argv.slice(-2)).toEqual(['--verbose', '--x'])
    expect(JSON.parse(argv[argv.indexOf('--settings') + 1])).toEqual({
      model: 'm',
      env: { CLAUDE_CODE_DISABLE_ALTERNATE_SCREEN: '1', CLAUDE_CODE_DISABLE_FEEDBACK_SURVEY: '0', A: 'b c' }
    })
    // permissions stay as flags on non-win32 (not folded into settings)
    expect(argv).toContain('--allowed-tools')
  })

  it('settings: caller --settings FILE is read and inlined; two --settings → Error', () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'cch-audit-'))
    try {
      const f = path.join(dir, 's.json')
      fs.writeFileSync(f, JSON.stringify({ hooks: { Stop: [] } }))
      const argv = h.buildArgs({ extraArgs: ['--settings', f] })
      expect(argv).toEqual(['claude', '--settings', JSON.stringify({ hooks: { Stop: [] }, env: DEFAULT_SETTINGS_ENV })])
    } finally {
      fs.rmSync(dir, { recursive: true, force: true })
    }
    expect(() => h.buildArgs({ extraArgs: ['--settings', '{}', '--settings', '{}'] })).toThrow(/more than one --settings/)
  })

  it('3b: buildCommand with caller --settings still splits back into the buildArgs argv', () => {
    const o = { profile, extraArgs: ['--settings', `{"env":{"Q":"it's"}}`, '--verbose'] }
    expect(shSplit(h.buildCommand(o))).toEqual(h.buildArgs(o))
  })

  it('non-win32 never writes temp files', () => {
    h.buildArgs({ sessionId: 's', profile })
    expect(h.getTempDirs()).toEqual([])
  })
})
