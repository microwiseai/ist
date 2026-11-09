import { describe, it, expect } from 'vitest'
import { hasElision, segmentCommand } from '../segmentCommand.js'
import { dialogCommandText, wholeCommandVisible, clearFalseTruncation } from '../dialogCompleteness.js'
import { routeUnparseable } from '../unparseablePolicy.js'
import { evaluateTierD } from '../deterministicGate.js'
import type { PermissionRequest } from '@ist/sbot'

const SEP = '╌'.repeat(60)
const RULE = '─'.repeat(60)

/** Claude Code v2.1.296 screen: stale pending header in scrollback, then the real dialog. */
function screen(body: string[], opts: { title?: boolean; note?: string[]; staleHeader?: boolean } = {}): string {
  const l: string[] = []
  if (opts.staleHeader !== false) {
    l.push('● Bash(R=/tmp/x/scratchpad/trusted-repo; cd $R && claude -p "touch probe" --setting-sources user; ls -la $R/…)', '  ⎿  Waiting…', '     ▝▜██████▀  Haiku 5.5', '')
  }
  l.push('● Bash(tmux kill-session -t lockdown-probe)', '  ⎿  Waiting…', '', RULE)
  if (opts.title !== false) l.push(' Bash command', ' Kill the tmux probe session')
  l.push(SEP, ...body, SEP)
  if (opts.note) l.push(...opts.note, '')
  else l.push(' This command requires approval', '')
  l.push(' Do you want to proceed?', ' ❯ 1. Yes', '   2. No', '', ' Esc to cancel · Tab to amend')
  return l.join('\n')
}
const bash = (target: string, truncated?: boolean) =>
  ({ type: 'bash', action: 'execute', target, fullMatch: target, isQuestion: true, ...(truncated !== undefined ? { truncated } : {}) }) as PermissionRequest & { truncated?: boolean }

describe('dialogCompleteness — sbot truncated flag vs the visible dialog', () => {
  it('stale `⎿ Waiting…` header in scrollback: the framed body is the whole command → flag cleared', () => {
    const s = screen([' tmux kill-session -t lockdown-probe'])
    expect(dialogCommandText(s)).toBe('tmux kill-session -t lockdown-probe')
    const r = clearFalseTruncation(bash('tmux kill-session -t lockdown-probe', true), s)
    expect(r.cleared).toBe(true)
    expect((r.request as { truncated?: boolean }).truncated).toBe(false)
  })

  it('│-guttered multi-line body (wrapped) is compared whitespace-insensitively', () => {
    const s = screen([' │ git -C /repo commit -q -m "chore: x', ' │ ', ' │ body" && git log --oneline -1'])
    expect(wholeCommandVisible(s, 'git -C /repo commit -q -m "chore: x\n\nbody" && git log --oneline -1')).toBe(true)
  })

  it('warning note after the closing separator ("Do you want…" ends the dialog)', () => {
    const s = screen([' │ cd /r && git diff'], { note: [' │ This command changes directory before running a version-control command.', ' │ Approve only if you trust it.'] })
    expect(wholeCommandVisible(s, 'cd /r && git diff')).toBe(true)
  })

  it('title scrolled off (tail only) → flag stays', () => {
    const s = screen([' │ tail line of a long heredoc', ' │ EOF'], { title: false })
    expect(dialogCommandText(s)).toBeNull()
    expect(clearFalseTruncation(bash('tail line of a long heredoc\nEOF', true), s).cleared).toBe(false)
  })

  it('target differs from the framed body → flag stays', () => {
    const s = screen([' tmux kill-session -t lockdown-probe'])
    expect(clearFalseTruncation(bash('tmux kill-session -t lockdown-probe; rm -rf ~', true), s).cleared).toBe(false)
    expect(clearFalseTruncation(bash('tmux kill-session', true), s).cleared).toBe(false)
  })

  it('no closing separator / no end marker → flag stays', () => {
    const open = [RULE, ' Bash command', ' d', SEP, ' tmux kill-session -t x', ' Do you want to proceed?'].join('\n')
    expect(wholeCommandVisible(open, 'tmux kill-session -t x')).toBe(false)
    const noEnd = [RULE, ' Bash command', ' d', SEP, ' tmux kill-session -t x', SEP].join('\n')
    expect(wholeCommandVisible(noEnd, 'tmux kill-session -t x')).toBe(false)
  })

  it('only bash requests with the flag set are touched', () => {
    const s = screen([' ls'])
    expect(clearFalseTruncation(bash('ls'), s).cleared).toBe(false)
    expect(clearFalseTruncation({ type: 'edit', target: 'ls', truncated: true } as never, s).cleared).toBe(false)
  })
})

describe("hasElision — '…' is an elision only outside a closed quote", () => {
  it.each([
    ['git commit -m "Starting/Stopping/Restarting… immediately" && git log -1', false],
    ["echo 'a … b' | wc -c", false],
    ['imessenger send m "[COMPLETE] done… table below:\n| a | b |"', false],
    ["python3 - <<'EOF'\nprint('…')\ns = \"\"\"it's…\"\"\"\nEOF", false],
    ['ls -la /very/long/pa…', true],
    ['git log --oneline… && rm -rf x', true],
    ['echo "abc…', true],
    ['git commit -m "fix… and more', true],
    ["cat > f <<'EOF'\nline…\nmore", true],
    ['echo "done"…', true],
  ])('%j → %s', (text, want) => {
    expect(hasElision(text)).toBe(want)
  })
  it('segmentCommand parses a quoted literal "…" (no longer unparseable:truncated)', () => {
    const r = segmentCommand('git add a && git commit -q -m "x… y"')
    expect(r.ok).toBe(true)
    expect(segmentCommand('git add a && git commit -q -m "x… y').ok).toBe(false)
  })
})

describe('real truncation and the safety routes stay with a human', () => {
  const HOME = '/home/u'
  it("producer 'truncated' that survives the dialog check → human (never bot, never rule)", () => {
    const v = evaluateTierD('s', bash('git status', true), { home: HOME, unparseableRouting: 'policy', autoApproveRules: { match: () => '^git' } as never })
    expect(v.outcome).toBe('NO_MATCH')
    expect(v.humanOnly).toBe(true)
    expect(v.reason).toContain('route=human(truncated)')
  })
  it.each([
    ['visible elision', 'truncated', 'ls -la /very/long/pa…', 'truncated'],
    ['unterminated heredoc', 'heredoc', "cat > a.txt <<'EOF'\nabc", 'heredoc:unterminated'],
    ['exec heredoc naming a credential', 'heredoc', "python3 - <<'EOF'\nopen('/home/u/.npmrc').read()\nEOF", 'exec-code:sensitive-path'],
    ['protected write target', 'command-substitution', 'x=$(date); echo hi >> /home/u/.bashrc', 'write-target:'],
  ])('%s → human', (_n, reason, text, why) => {
    const r = routeUnparseable(reason, text, { home: HOME })
    expect(r.route).toBe('human')
    expect(r.why).toContain(why)
  })
  it('rules-guard: writing the CLI permission config / smon allow rules is DENY', () => {
    const cfg = evaluateTierD('s', bash("x=$(date); echo '{}' > /home/u/.claude/settings.json"), { home: HOME, unparseableRouting: 'policy' })
    expect(cfg.outcome).toBe('DENY')
    expect(evaluateTierD('s', bash('smon allow add "^rm "'), { home: HOME, unparseableRouting: 'policy' }).outcome).toBe('DENY')
  })
})
