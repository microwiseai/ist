import { describe, it, expect } from 'vitest'
import { readFileSync, readdirSync } from 'fs'
import { join } from 'path'
import { parseDialog } from './dialog'
import { dialogFingerprint } from './fingerprint'

const FX = join(__dirname, '__fixtures__')
const fixture = (n: string) => readFileSync(join(FX, n), 'utf-8')
const DAY = '2026-10-30'

describe('parseDialog', () => {
  it('folder-trust (unnumbered start-up confirmation, default ends the session)', () => {
    const d = parseDialog(fixture(`${DAY}/dialog-folder-trust.txt`))!
    expect(d).toMatchObject({
      kind: 'startup',
      reason: 'startup-dialog',
      title: null,
      command: null,
      question: null,
      numbered: false,
      focused: { n: null, text: 'No, exit', focused: true },
      footer: 'Enter to confirm · Esc to cancel',
      endsSessionOnEnter: true,
      fingerprint: null,
    })
    expect(d.options).toEqual([
      { n: null, text: 'No, exit', focused: true },
      { n: null, text: 'Yes, I trust this folder', focused: false },
    ])
    expect(d.note).toMatch(/^Accessing workspace:\n\/home\/.*\/installer\n/)
  })

  it('folder-trust with focus moved to Yes → still startup, Enter no longer ends it', () => {
    const moved = fixture(`${DAY}/dialog-folder-trust.txt`)
      .replace('❯ No, exit', '  No, exit')
      .replace('  Yes, I trust this folder', '❯ Yes, I trust this folder')
    const d = parseDialog(moved)!
    expect(d).toMatchObject({ kind: 'startup', endsSessionOnEnter: false })
    expect(d.focused?.text).toBe('Yes, I trust this folder')
  })

  it('command permission dialog: title, command, note, question, options, fingerprint', () => {
    const d = parseDialog(fixture(`${DAY}/dialog-lgs-mgr.txt`))!
    expect(d).toMatchObject({
      kind: 'command',
      reason: 'esc-footer',
      title: 'Bash command / Check session state, conventions, monitor status, workspace',
      note: 'This command requires approval',
      question: 'Do you want to proceed?',
      numbered: true,
      footer: 'Esc to cancel · Tab to amend',
      endsSessionOnEnter: false,
      fingerprint: 'd0faab64e9be',
    })
    expect(d.command).toMatch(/^istate list --scope session; skit prompt show conventions/)
    expect(d.options.map((o) => [o.n, o.focused])).toEqual([
      [1, true],
      [2, false],
      [3, false],
    ])
    // wrapped option text is joined
    expect(d.options[1].text).toMatch(/commands in \/home\/.*loggable-session$/)
  })

  it('unframed one-line command', () => {
    const d = parseDialog(fixture(`${DAY}/dialog-smon-mgr-dip-approval.txt`))!
    expect(d.command).toBe('npx tsc --noEmit -p . 2>&1 | head')
    expect(d.title).toBe('Bash command / Typecheck approver changes')
  })

  it('long command whose frame top scrolled off → visible command tail, kind command', () => {
    const d = parseDialog(fixture(`${DAY}/dialog-win-dev-e2e.txt`))!
    expect(d.kind).toBe('command')
    expect(d.title).toBeNull()
    expect(d.command).toMatch(/env -u TMUX tmux ls \| wc -l$/)
    expect(d.note).toBe('Contains brace with quote character (expansion obfuscation)')
  })

  it('every captured dialog parses with a focused option and a question', () => {
    const files = readdirSync(join(FX, DAY)).filter((f) => f.startsWith('dialog-') && f !== 'dialog-folder-trust.txt')
    for (const f of files) {
      const d = parseDialog(fixture(`${DAY}/${f}`))!
      expect(d, f).not.toBeNull()
      expect(d.focused, f).not.toBeNull()
      expect(d.question, f).toBe('Do you want to proceed?')
      expect(d.kind, f).toBe('command')
    }
  })

  it('file write / edit permission (Create / Edit / Overwrite file) → kind edit, not command (Linux + Windows)', () => {
    const cases: [string, string, string][] = [
      ['linux-2.1.318/dialog-write.txt', 'Create file / note.txt', 'Do you want to create note.txt?'],
      ['linux-2.1.318/dialog-edit.txt', 'Edit file / note.txt', 'Do you want to make this edit to note.txt?'],
      ['linux-2.1.318/dialog-overwrite.txt', 'Overwrite file / note.txt', 'Do you want to overwrite note.txt?'],
      ['win-2.1.317/dialog-write.txt', 'Create file / hello.txt', 'Do you want to create hello.txt?'],
    ]
    for (const [f, title, question] of cases) {
      const d = parseDialog(fixture(f))!
      expect(d, f).toMatchObject({ kind: 'edit', title, question, numbered: true })
      expect(d.options.map((o) => o.n), f).toEqual([1, 2, 3])
      expect(d.command, f).not.toBeNull() // framed file content is still reported
    }
  })

  it('Bash command dialogs stay kind command (Linux + Windows), and a frame without a file heading is command', () => {
    expect(parseDialog(fixture('win-2.1.317/dialog-bash.txt'))!.kind).toBe('command')
    expect(parseDialog(fixture('claude-bash-dialog.txt'))!.kind).toBe('command')
    const RULE = '─'.repeat(40)
    const DASH = '╌'.repeat(40)
    const framed = (heading: string) => [RULE, ` ${heading}`, ' note.txt', DASH, ' echo hi', DASH, ' Do you want to proceed?', ' ❯ 1. Yes', '   2. No', '', ' Esc to cancel'].join('\n')
    expect(parseDialog(framed('Bash command'))!.kind).toBe('command')
    expect(parseDialog(framed('PowerShell command'))!.kind).toBe('command')
    expect(parseDialog(framed('Create file permissions'))!.kind).toBe('command') // whole-line heading only
    expect(parseDialog(framed('Edit file'))!.kind).toBe('edit')
    // top rule off screen: heading unknown → command (fail closed)
    const noRule = framed('Create file').split('\n').slice(1).join('\n')
    expect(parseDialog(noRule)!.kind).toBe('command')
  })

  it('edit / question / yn kinds', () => {
    const edit = [' Edit file', ' Do you want to make this edit to a.ts?', ' ❯ 1. Yes', '   2. No', '', ' Esc to cancel'].join('\n')
    expect(parseDialog(edit)?.kind).toBe('edit')
    const q = [' Which one?', ' ❯ 1. A', '   2. B', '', ' Enter to select · ↑/↓ to navigate · Esc to cancel'].join('\n')
    expect(parseDialog(q)).toMatchObject({ kind: 'question', question: 'Which one?' })
    const yn = parseDialog('output\nOverwrite file? (y/n)')
    expect(yn).toMatchObject({ kind: 'yn', question: 'Overwrite file? (y/n)', options: [] })
  })

  it('no dialog (idle, working, ghost text) → null', () => {
    for (const f of [
      'claude-idle-after-dialog.txt',
      `${DAY}/working-server-waiting-empty.txt`,
      `${DAY}/working-server-waiting-typed1.txt`,
    ]) {
      expect(parseDialog(fixture(f)), f).toBeNull()
    }
  })
})

/**
 * dialogFingerprint moved from @ist/messenger-cli (dialogRecheck.ts). Values
 * computed with the cli's own implementation (cli dist, 2026-10-30), and kept
 * by v0.5.3 (see fingerprint.ts) with one exception:
 * dialog-win-dev-e2e was 07bffcb71ef3. Its frame top is above the pane, and only
 * the last 20 lines above the question were hashed. Now the whole visible command is.
 */
describe('dialogFingerprint = cli dialogRecheck values', () => {
  const expected: Record<string, string | null> = {
    [`${DAY}/dialog-folder-trust.txt`]: null,
    [`${DAY}/dialog-foreman-1.txt`]: '7a3ceaa4cccd',
    [`${DAY}/dialog-general2-mgr.txt`]: '46f72f96e7cd',
    [`${DAY}/dialog-lgs-mgr.txt`]: 'd0faab64e9be',
    [`${DAY}/dialog-msg-mgr-srfix2.txt`]: '551e11003e5d',
    [`${DAY}/dialog-sesh-mgr-sesh.txt`]: '187a51c124a6',
    [`${DAY}/dialog-smon-mgr-approver-design.txt`]: '091036014f20',
    [`${DAY}/dialog-smon-mgr-dip-approval.txt`]: '3e0aa5a4d632',
    [`${DAY}/dialog-win-dev-e2e.txt`]: 'f9a25f7a0d37',
    [`${DAY}/dialog-win-dev-lint.txt`]: 'df85d02f5102',
    [`${DAY}/ghost-foreman-mgr.ansi.txt`]: '118a55091282',
    [`${DAY}/ghost-general-mgr.ansi.txt`]: 'b3647f50bd24',
    [`${DAY}/working-server-waiting-empty.txt`]: null,
    'claude-bash-dialog.txt': '9490e0c57122',
    'claude-idle-after-dialog.txt': null,
  }
  for (const [f, fp] of Object.entries(expected)) {
    it(f, () => expect(dialogFingerprint(fixture(f))).toBe(fp))
  }
  it('moving the focus does not change it', () => {
    const t = fixture(`${DAY}/dialog-foreman-1.txt`)
    const moved = t.replace('❯ 1. Yes', '  1. Yes').replace('  3. No', '❯ 3. No')
    expect(moved).not.toBe(t)
    expect(dialogFingerprint(moved)).toBe('7a3ceaa4cccd')
  })
})
