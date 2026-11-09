/**
 * feat/prompt-capture — CLI-agnostic question-screen capture.
 * Screens reuse noiseFix.test.ts constants (verbatim) + sbot claude-2.1.283
 * fixtures (copied to fixtures/prompts) + gemini/aider samples.
 */
import { describe, it, expect, beforeEach, afterEach } from 'vitest'
import { mkdtempSync, readFileSync, writeFileSync, readdirSync, existsSync, rmSync } from 'fs'
import { join } from 'path'
import { tmpdir } from 'os'
import {
  extractPromptBlock,
  rawTailOf,
  maskSecrets,
  promptSignature,
  promptSkeleton,
  PromptCaptureStore,
  PromptCapturer,
  readPromptRecords,
  aggregatePromptStats,
  type PromptCaptureRecord,
} from '../promptCapture.js'
import { classifyWaitingScreen } from '../noise.js'

const FIX = join(__dirname, 'fixtures', 'prompts')
const fixture = (n: string) => readFileSync(join(FIX, n), 'utf-8')

// ── Screens (same as noiseFix.test.ts) ──
const BASH_PROMPT = `● Bash(npm run build)
────────────────────────────────────────
 Bash command
   npm run build
 Do you want to proceed?
 ❯ 1. Yes
   2. Yes, and don't ask again for npm run build commands
   3. No
 Esc to cancel · Tab to amend`

const BASH_PROMPT_GIT = `● Bash(git -C /home/u/proj status --short)
────────────────────────────────────────
 Bash command
   git -C /home/u/proj status --short
 Do you want to proceed?
 ❯ 1. Yes
   2. Yes, and don't ask again for git status commands
   3. No
 Esc to cancel · Tab to amend`

const WEB_SEARCH_PROMPT = `● Web Search("LinkedIn API versioning")
────────────────────────────────────────
 Tool use
   Web Search("LinkedIn API versioning")
   Claude wants to search the web for: LinkedIn API versioning
 Do you want to proceed?
 ❯ 1. Yes
   2. Yes, and don't ask again for Web Search commands
   3. No
 Esc to cancel · Tab to amend`

const ASK_MENU = `  2. PR 생성
     push 후 두 repo에 대해 PR을 생성합니다.
  5. Type something.
────────────────────────────────────────
  6. Chat about this
Enter to select · ↑/↓ to navigate · Esc to cancel`

const CODEX_PROMPT = `Would you like to run the following command?
  $ git status
› 1. Yes, proceed (y)
  2. Yes, and don't ask again for this command (p)
  3. No, and tell Codex what to do differently (esc)
Press enter to confirm or esc to cancel`

const CODEX_PROMPT_2 = CODEX_PROMPT.replace('$ git status', '$ rm -rf /tmp/build-1234')

const COPILOT_PROMPT = `│ Execute shell command
│ ls -la
│ Do you want to run this command?
│ ❯ 1. Allow once
│   2. Always allow
│   3. No, and tell Copilot what to do differently`

const AGY_PROMPT = `Requesting permission for: run_command
Run this command?
  git status
> 1. Yes, run command
  2. No
tab Amend · ctrl+e edit/expand command`

const AGY_BUSY = `⣾  Generating...
esc to cancel`

const RUNNING_BASH = `     … +4 lines (ctrl+o to expand)
  Bash(cd /home/x/collector
      echo "=== collector status ==="; git status --short…)
  ⎿  Running…
✢ Osmosing… (11m 42s · ↓ 50.1k tokens)
────────────────────────────────────────
❯
────────────────────────────────────────
  ⏵⏵ accept edits on (shift+tab to cycle) · esc to interrupt`

const GEMINI_PROMPT = `✦ I'll check the repository status.
╭──────────────────────────────────────────────────────────────╮
│ ?  Shell git status (Check the working tree)                 │
│                                                              │
│ git status                                                   │
│                                                              │
│ Allow execution of: 'git'?                                   │
│                                                              │
│ ● 1. Yes, allow once                                         │
│   2. Yes, allow always ...                                   │
│   3. No, suggest changes (esc)                               │
╰──────────────────────────────────────────────────────────────╯
╭──────────────────────────────────────────────────────────────╮
│ >   Type your message or @path/to/file                       │
╰──────────────────────────────────────────────────────────────╯
~/proj (main*)          no sandbox          gemini-2.5-pro (98% context left)`

const AIDER_PROMPT = `aider> fix the build
src/app.py
Add file to the chat? (Y)es/(N)o/(D)on't ask again [Yes]:`

const IDLE_UNKNOWN = '● Done. All tests pass.\n────\n❯\n────\n  ? for shortcuts'

describe('extractPromptBlock — generic heuristic', () => {
  it('claude bash prompt → separator region', () => {
    const b = extractPromptBlock(BASH_PROMPT)
    expect(b.method).toBe('separator')
    expect(b.block.split('\n')[0]).toBe(' Bash command')
    expect(b.block).toContain('Esc to cancel')
    expect(b.block).not.toContain('● Bash(')
  })

  it('AskUserQuestion menu split by a separator → regions merged upward', () => {
    const b = extractPromptBlock(ASK_MENU)
    expect(b.method).toBe('separator')
    expect(b.block).toContain('2. PR 생성')
    expect(b.block).toContain('6. Chat about this')
  })

  it('claude fixtures: multiline-41 / parallel / stale-header / ellipsis → separator', () => {
    for (const f of ['multiline-41.txt', 'parallel.txt', 'stale-header.txt', 'ellipsis-wrapped.txt']) {
      const b = extractPromptBlock(fixture(f))
      expect(b.method, f).toBe('separator')
      expect(b.block, f).toMatch(/^ Bash command/)
      expect(b.block, f).toContain('Do you want to proceed?')
    }
  })

  it('claude non-permission modal (separator inside the menu) keeps title + all options', () => {
    const b = extractPromptBlock(fixture('non-permission-modal.txt'))
    expect(b.method).toBe('separator')
    expect(b.block).toMatch(/Model switch/)
    expect(b.block).toContain('1. Switch automatically')
    expect(b.block).toContain('4. Chat about this')
    expect(b.block).not.toContain('❯ /clear')
  })

  it('overflowed prompt (top separator scrolled off) → tail fallback', () => {
    const b = extractPromptBlock(fixture('overflow-92-lines.txt'))
    expect(b.method).toBe('tail')
    expect(b.block.split('\n').length).toBeLessThanOrEqual(30)
    expect(b.block).toContain('Esc to cancel')
  })

  it('gemini ╭…╰ box with affordance → box (input box ignored)', () => {
    const b = extractPromptBlock(GEMINI_PROMPT)
    expect(b.method).toBe('box')
    expect(b.block).toContain('Allow execution')
    expect(b.block).not.toContain('Type your message')
  })

  it('copilot │-gutter box → box', () => {
    const b = extractPromptBlock(COPILOT_PROMPT)
    expect(b.method).toBe('box')
    expect(b.block).toContain('Execute shell command')
  })

  it.each([
    ['codex', CODEX_PROMPT],
    ['agy', AGY_PROMPT],
    ['aider', AIDER_PROMPT],
  ])('%s (no separator/box) → tail fallback', (_n, screen) => {
    const b = extractPromptBlock(screen)
    expect(b.method).toBe('tail')
    expect(b.block).toBe(screen)
  })

  it('never throws on junk input', () => {
    expect(() => extractPromptBlock(undefined as any)).not.toThrow()
    expect(extractPromptBlock('').method).toBe('tail')
  })

  it('rawTailOf drops blank lines and keeps the last 60', () => {
    const screen = Array.from({ length: 100 }, (_, i) => (i % 2 ? '' : `l${i}`)).join('\n')
    const t = rawTailOf(screen).split('\n')
    expect(t.length).toBe(50)
    expect(rawTailOf(screen, 3)).toBe('l94\nl96\nl98')
  })
})

describe('promptSignature — structural grouping', () => {
  it('same claude Bash dialog with different commands/paths → same signature', () => {
    const a = extractPromptBlock(BASH_PROMPT).block
    const b = extractPromptBlock(BASH_PROMPT_GIT).block
    expect(promptSignature(a)).toBe(promptSignature(b))
  })

  it('claude fixtures with the same dialog shape group together', () => {
    const sigs = ['parallel.txt', 'stale-header.txt', 'ellipsis-wrapped.txt'].map((f) =>
      promptSignature(extractPromptBlock(fixture(f)).block)
    )
    expect(new Set(sigs).size).toBe(1)
  })

  it('codex prompts with different commands → same signature', () => {
    expect(promptSignature(extractPromptBlock(CODEX_PROMPT).block)).toBe(
      promptSignature(extractPromptBlock(CODEX_PROMPT_2).block)
    )
  })

  it('different dialogs → different signatures', () => {
    const sigs = [BASH_PROMPT, WEB_SEARCH_PROMPT, CODEX_PROMPT, COPILOT_PROMPT, AGY_PROMPT, GEMINI_PROMPT, AIDER_PROMPT, ASK_MENU].map(
      (s) => promptSignature(extractPromptBlock(s).block)
    )
    expect(new Set(sigs).size).toBe(sigs.length)
  })

  it('session names are normalized', () => {
    const a = 'Send to ist--worker-a?\n❯ 1. Yes\n  2. No'
    const b = 'Send to ist--other-b?\n❯ 1. Yes\n  2. No'
    expect(promptSignature(a)).toBe(promptSignature(b))
    expect(promptSignature('Resume my-sess now?', 'my-sess')).toBe(promptSignature('Resume x-sess now?', 'x-sess'))
  })

  it('skeleton keeps title/options/affordances, drops command bodies', () => {
    const sk = promptSkeleton(extractPromptBlock(BASH_PROMPT).block)
    expect(sk).toContain('T:Bash command')
    expect(sk).toContain('A:Do you want to proceed?')
    expect(sk).toContain('O:<n>. Yes')
    expect(sk).not.toContain('npm run build')
  })
})

// ── Store + capturer ──

let dir: string
beforeEach(() => { dir = mkdtempSync(join(tmpdir(), 'smon-prompts-')) })
afterEach(() => { rmSync(dir, { recursive: true, force: true }) })

const readAll = () => readPromptRecords(dir)
const fixedNow = () => new Date('2026-09-26T12:00:00')

function capturer(extra: Partial<ConstructorParameters<typeof PromptCapturer>[0]> = {}) {
  let n = 0
  const store = new PromptCaptureStore({ dir, now: fixedNow })
  const c = new PromptCapturer({ store, manager: 'mgr', now: fixedNow, idGen: () => `c${++n}`, ...extra })
  return { c, store }
}

describe('PromptCapturer — episode dedup + decisions', () => {
  it('writes one record per distinct block per waiting episode', async () => {
    const { c, store } = capturer({ enrich: async () => ({ cliType: 'claude', profile: 'tda-worker', requestType: 'bash', target: 'npm run build' }) })
    expect(c.onWaiting('w', BASH_PROMPT, 'prompt')).toBe('c1')
    expect(c.onWaiting('w', BASH_PROMPT, 'prompt')).toBe('c1') // polling duplicate
    expect(c.onWaiting('w', BASH_PROMPT_GIT, 'prompt')).toBe('c2')
    expect(c.onWaiting('w', BASH_PROMPT, 'prompt')).toBe('c1') // A→B→A still once
    expect(c.onWaiting('other', BASH_PROMPT, 'prompt')).toBe('c3') // per session
    c.resetEpisode('w')
    expect(c.onWaiting('w', BASH_PROMPT, 'prompt')).toBe('c4') // new episode
    await store.flush()
    const recs = readAll() as PromptCaptureRecord[]
    expect(recs.map((r) => r.captureId)).toEqual(['c1', 'c2', 'c3', 'c4'])
    const r = recs[0]
    expect(r).toMatchObject({
      kind: 'capture', session: 'w', manager: 'mgr', cliType: 'claude', profile: 'tda-worker',
      screenClass: 'prompt', method: 'separator', requestType: 'bash', target: 'npm run build',
    })
    expect(r.signature).toBe(recs[1].signature)
    expect(r.rawTail).toBeUndefined() // rawTail off by default
    expect(existsSync(join(dir, '2026-09-26.jsonl'))).toBe(true)
  })

  it("'active' is never stored; 'unknown' needs a stable repeat and is capped", async () => {
    const { c, store } = capturer({ maxUnknownPerEpisode: 1 })
    expect(classifyWaitingScreen(RUNNING_BASH)).toBe('active')
    expect(c.onWaiting('w', RUNNING_BASH, 'active')).toBeNull()
    expect(c.onWaiting('w', AGY_BUSY, 'active')).toBeNull()
    expect(c.onWaiting('w', IDLE_UNKNOWN, 'unknown')).toBeNull() // first sight
    expect(c.onWaiting('w', IDLE_UNKNOWN, 'unknown')).toBe('c1') // stable → stored
    expect(c.onWaiting('w', 'other screen A', 'unknown')).toBeNull()
    expect(c.onWaiting('w', 'other screen A', 'unknown')).toBeNull() // cap reached
    await store.flush()
    const recs = readAll() as PromptCaptureRecord[]
    expect(recs).toHaveLength(1)
    expect(recs[0].screenClass).toBe('unknown')
  })

  it('decision follow-up linked by captureId, deduped per action+reason', async () => {
    const { c, store } = capturer()
    const id = c.onWaiting('w', CODEX_PROMPT, 'prompt')
    c.onDecision('w', id, { action: 'escalated', reason: 'NO_MATCH', severity: 'manual' })
    c.onDecision('w', id, { action: 'escalated', reason: 'NO_MATCH' })
    c.onDecision('w', id, { action: 'approved', reason: 'Tier D: git status' })
    c.onDecision('w', null, { action: 'approved', reason: 'x' })
    await store.flush()
    const recs = readAll()
    expect(recs.map((r) => r.kind)).toEqual(['capture', 'decision', 'decision'])
    expect(recs[1]).toMatchObject({ captureId: id, action: 'escalated', reason: 'NO_MATCH', severity: 'manual' })
    expect(recs[1].signature).toBe(recs[0].signature)
  })

  it('removes sensitive lines from block / target before storing; counts them', async () => {
    const { c, store } = capturer({ enrich: async () => ({ target: 'curl -H "Authorization: Bearer abcdefghijklmnop"' }) })
    const screen = BASH_PROMPT.replace('npm run build\n', 'GITHUB_TOKEN=ghp_aaaaaaaaaaaaaaaaaaaaaaaa npm publish\n')
    c.onWaiting('w', screen, 'prompt')
    await store.flush()
    const raw = readFileSync(join(dir, '2026-09-26.jsonl'), 'utf-8')
    expect(raw).not.toContain('ghp_aaaa')
    expect(raw).not.toContain('abcdefghijklmnop')
    expect(raw).toContain('[line removed: sensitive]')
    const r = readAll()[0] as PromptCaptureRecord
    expect(r.redactedLines).toBe(1)
    expect(r.block).toContain('Do you want to proceed?')
  })

  it('rawTail only when enabled (redacted too)', async () => {
    const { c, store } = capturer({ rawTail: true })
    c.onWaiting('w', 'DB_PASS=hunter2 run\n' + BASH_PROMPT, 'prompt')
    await store.flush()
    const r = readAll()[0] as PromptCaptureRecord
    expect(r.rawTail).toContain('● Bash(npm run build)')
    expect(r.rawTail).not.toContain('hunter2')
  })

  it('enrich throwing does not prevent capture', async () => {
    const { c, store } = capturer({ enrich: async () => { throw new Error('boom') } })
    expect(c.onWaiting('w', AGY_PROMPT, 'prompt')).toBe('c1')
    await store.flush()
    expect(readAll()).toHaveLength(1)
  })
})

describe('PromptCaptureStore — never-throw, retention, size cap', () => {
  it('write failure (dir path is a file) is swallowed', async () => {
    const bad = join(dir, 'not-a-dir')
    writeFileSync(bad, 'x')
    const logs: string[] = []
    const store = new PromptCaptureStore({ dir: bad, log: (m) => logs.push(m) })
    const c = new PromptCapturer({ store })
    expect(() => c.onWaiting('w', BASH_PROMPT, 'prompt')).not.toThrow()
    await expect(store.flush()).resolves.toBeUndefined()
    expect(logs.join('\n')).toMatch(/write failed/)
  })

  it('prunes day files older than the retention window', async () => {
    writeFileSync(join(dir, '2026-08-01.jsonl'), '{}\n') // 56 days old
    writeFileSync(join(dir, '2026-08-27.jsonl'), '{}\n') // exactly 30 days → kept
    writeFileSync(join(dir, 'notes.txt'), 'keep')
    const store = new PromptCaptureStore({ dir, now: fixedNow })
    new PromptCapturer({ store }).onWaiting('w', BASH_PROMPT, 'prompt')
    await store.flush()
    expect(readdirSync(dir).filter((f) => !f.startsWith('.')).sort()).toEqual(['2026-08-27.jsonl', '2026-09-26.jsonl', 'notes.txt'])
  })

  it('stops writing for the day once the daily cap would be exceeded', async () => {
    const logs: string[] = []
    const store = new PromptCaptureStore({ dir, now: fixedNow, maxFileBytes: 3000, log: (m) => logs.push(m) })
    const c = new PromptCapturer({ store })
    for (const s of [BASH_PROMPT, WEB_SEARCH_PROMPT, CODEX_PROMPT, COPILOT_PROMPT, AGY_PROMPT, GEMINI_PROMPT]) {
      c.onWaiting('w', s, 'prompt')
    }
    await store.flush()
    expect(readFileSync(join(dir, '2026-09-26.jsonl')).length).toBeLessThanOrEqual(3000)
    expect(logs.join('\n')).toMatch(/daily cap/)
  })
})

describe('aggregatePromptStats', () => {
  it('groups by signature with cliType distribution and joined actions', async () => {
    const { c, store } = capturer({ enrich: async (sess) => ({ cliType: sess === 'c' ? 'codex' : 'claude' }) })
    const id1 = c.onWaiting('a', BASH_PROMPT, 'prompt')
    c.onWaiting('b', BASH_PROMPT_GIT, 'prompt')
    const id3 = c.onWaiting('c', CODEX_PROMPT, 'prompt')
    c.onDecision('a', id1, { action: 'approved', reason: 'r' })
    c.onDecision('c', id3, { action: 'escalated', reason: 'r' })
    await store.flush()
    const stats = aggregatePromptStats(readAll())
    expect(stats.total).toBe(3)
    expect(stats.cliTypes).toEqual({ claude: 2, codex: 1 })
    expect(stats.signatures[0]).toMatchObject({ count: 2, sessions: 2, cliTypes: { claude: 2 }, actions: { approved: 1 } })
    expect(stats.signatures[1]).toMatchObject({ count: 1, cliTypes: { codex: 1 }, actions: { escalated: 1 } })
    expect(aggregatePromptStats(readAll(), { cliType: 'codex' }).total).toBe(1)
  })
})

describe('signature — claude "ask again for" variants', () => {
  it('multiline-41 ("for <cmd> commands") groups with parallel ("for: <cmd>")', () => {
    const a = promptSignature(extractPromptBlock(fixture('multiline-41.txt')).block)
    const b = promptSignature(extractPromptBlock(fixture('parallel.txt')).block)
    expect(a).toBe(b)
  })
  it('in-dialog separators are shortened in the stored block', () => {
    const b = extractPromptBlock(fixture('non-permission-modal.txt')).block
    expect(b).toContain('\n────\n')
    expect(b).not.toMatch(/─{10,}/)
  })
})

// ── QA round 2/3 regressions ──
import { statSync } from 'fs'
import { blockHash } from '../promptCapture.js'

describe('store permissions', () => {
  it('stored files are 0600 and the directory 0700', async () => {
    const sub = join(dir, 'p')
    const store = new PromptCaptureStore({ dir: sub, now: fixedNow })
    new PromptCapturer({ store }).onWaiting('w', BASH_PROMPT, 'prompt')
    await store.flush()
    expect(statSync(sub).mode & 0o777).toBe(0o700)
    expect(statSync(join(sub, '2026-09-26.jsonl')).mode & 0o777).toBe(0o600)
  })
})

describe('QA MEDIUM-2 — prompt flood guard', () => {
  const withClock = (s: string, i: number) =>
    `${['✢', '✳', '✶', '✻', '✽', '*'][i % 6]} Waiting… (${i}m ${i % 60}s · ↓ ${i}.${i % 10}k tokens) 12:${String(i % 60).padStart(2, '0')}:07\n` + BASH_PROMPT

  it('clock/counter/spinner churn does not change blockHash', () => {
    const b = (i: number) => blockHash(extractPromptBlock(withClock(BASH_PROMPT, i)).block + `\nretry in ${i}s`)
    expect(new Set([1, 2, 3, 17, 59].map(b)).size).toBe(1)
  })

  it('a 1h waiting prompt with churn is stored once', async () => {
    const { c, store } = capturer()
    // tail fallback path: the churn line is inside the block
    const screen = (i: number) => `Allow this? (${i}s elapsed) ${['✢', '✻', '*'][i % 3]}\n(y/n)`
    for (let i = 0; i < 2400; i++) c.onWaiting('w', screen(i), 'prompt')
    await store.flush()
    expect(readAll()).toHaveLength(1)
  })

  it('per-episode cap bounds even genuinely distinct prompt blocks', async () => {
    const { c, store } = capturer({ maxPromptPerEpisode: 5 })
    for (let i = 0; i < 50; i++) c.onWaiting('w', `Run command ${'abcdefghijklmnopqrstuvwxyz'[i % 26]}${'xyz'[i % 3]}?\n(y/n)`, 'prompt')
    await store.flush()
    expect(readAll()).toHaveLength(5)
    c.resetEpisode('w')
    c.onWaiting('w', 'Something new?\n(y/n)', 'prompt')
    await store.flush()
    expect(readAll()).toHaveLength(6)
  })
})

describe('QA LOW-3 — bounded queue / prune at start / session state', () => {
  it('queue beyond maxPending is dropped (never throws)', async () => {
    const logs: string[] = []
    const store = new PromptCaptureStore({ dir, now: fixedNow, maxPending: 3, log: (m) => logs.push(m) })
    const c = new PromptCapturer({ store, maxPromptPerEpisode: 100 })
    for (let i = 0; i < 10; i++) c.onWaiting(`s${i}`, `Q${'abcdefghij'[i]}?\n(y/n)`, 'prompt')
    await store.flush()
    expect(readAll()).toHaveLength(3)
    expect(store.dropped).toBe(7)
    expect(logs.join('\n')).toMatch(/queue full/)
  })

  it('expired day files are pruned at store start without any write', async () => {
    writeFileSync(join(dir, '2026-07-01.jsonl'), '{}\n')
    const store = new PromptCaptureStore({ dir, now: fixedNow })
    await store.flush()
    expect(existsSync(join(dir, '2026-07-01.jsonl'))).toBe(false)
  })

  it('forgetSession drops per-session state; tracked sessions are bounded', () => {
    const { c } = capturer({ maxSessions: 3 })
    for (const s of ['a1', 'a2', 'a3', 'a4', 'a5']) c.onWaiting(s, BASH_PROMPT, 'prompt')
    expect(c.trackedSessions).toBe(3)
    c.forgetSession('a5')
    expect(c.trackedSessions).toBe(2)
  })
})

describe('QA3 MEDIUM-1 — enrichment is off the caller (approver) path', () => {
  it('onWaiting returns without invoking enrich; record still gets enriched, decision stays after capture', async () => {
    let calls = 0
    const { c, store } = capturer({ enrich: async () => { calls++; await new Promise((r) => setTimeout(r, 20)); return { cliType: 'aider', requestType: 'bash' } } })
    const id = c.onWaiting('w', AIDER_PROMPT, 'prompt')
    expect(calls).toBe(0) // synchronous path did no enrichment
    c.onDecision('w', id, { action: 'escalated', reason: 'r' })
    await store.flush()
    const recs = readAll()
    expect(recs.map((r) => r.kind)).toEqual(['capture', 'decision'])
    expect(recs[0]).toMatchObject({ cliType: 'aider', requestType: 'bash' })
    expect(recs[1]).toMatchObject({ requestType: 'bash' })
  })

  it('enrich that hangs is abandoned after the timeout (record written without it)', async () => {
    const { c, store } = capturer({ enrichTimeoutMs: 30, enrich: () => new Promise(() => {}) })
    c.onWaiting('w', AIDER_PROMPT, 'prompt')
    await store.flush()
    const recs = readAll() as PromptCaptureRecord[]
    expect(recs).toHaveLength(1)
    expect(recs[0].cliType).toBeUndefined()
  })
})

describe('cross-process dedup (store level)', () => {
  it('second producer within TTL is suppressed; its decisions are remapped to the winner', async () => {
    const watchStore = new PromptCaptureStore({ dir, now: fixedNow })
    const collStore = new PromptCaptureStore({ dir, now: fixedNow })
    const collector = new PromptCapturer({ store: collStore, source: 'collector', idGen: () => 'col1' })
    const watch = new PromptCapturer({ store: watchStore, source: 'watch', idGen: () => 'w1' })
    collector.onWaiting('s', BASH_PROMPT, 'prompt')
    await collStore.flush()
    const id = watch.onWaiting('s', BASH_PROMPT, 'prompt')
    watch.onDecision('s', id, { action: 'approved', reason: 'ok' })
    await watchStore.flush()
    const recs = readAll()
    expect(recs.filter((r) => r.kind === 'capture')).toHaveLength(1)
    expect(recs[0]).toMatchObject({ source: 'collector', captureId: 'col1' })
    expect(recs[1]).toMatchObject({ kind: 'decision', captureId: 'col1', action: 'approved' })
  })

  it('other session or other block is not suppressed', async () => {
    const a = new PromptCaptureStore({ dir, now: fixedNow })
    const b = new PromptCaptureStore({ dir, now: fixedNow })
    new PromptCapturer({ store: a }).onWaiting('s1', BASH_PROMPT, 'prompt')
    await a.flush()
    const cb = new PromptCapturer({ store: b })
    cb.onWaiting('s2', BASH_PROMPT, 'prompt')
    cb.onWaiting('s1', CODEX_PROMPT, 'prompt')
    await b.flush()
    expect(readAll().filter((r) => r.kind === 'capture')).toHaveLength(3)
  })

  it('expired marker (TTL) lets the other producer write again', async () => {
    const a = new PromptCaptureStore({ dir, now: fixedNow, dedupTtlMs: 1 })
    const b = new PromptCaptureStore({ dir, now: fixedNow, dedupTtlMs: 1 })
    new PromptCapturer({ store: a }).onWaiting('s', BASH_PROMPT, 'prompt')
    await a.flush()
    await new Promise((r) => setTimeout(r, 15))
    new PromptCapturer({ store: b }).onWaiting('s', BASH_PROMPT, 'prompt')
    await b.flush()
    expect(readAll().filter((r) => r.kind === 'capture')).toHaveLength(2)
  })

  it('same process: new episode is still recorded (episode semantics unchanged)', async () => {
    const { c, store } = capturer()
    c.onWaiting('w', BASH_PROMPT, 'prompt')
    c.resetEpisode('w')
    c.onWaiting('w', BASH_PROMPT, 'prompt')
    await store.flush()
    expect(readAll()).toHaveLength(2)
  })
})

// ── QA re-review (cap-qa-recheck-task.md): line-level removal, regex-free ──
import { redactSensitive, isSensitiveLine, capText, REMOVED_LINE, hasLongOpaqueRun, LONG_TOKEN, replaceLongTokens } from '../promptCapture.js'
import { mkdirSync, chmodSync } from 'fs'

describe('redactSensitive — whole-line removal', () => {
  it.each([
    'export DB_PASS=hunter2',
    'MYSQL_ROOT_PASS=x',
    'passphrase: hunter2',
    'curl -u admin:hunter2 https://x',
    'curl --user admin:hunter2 https://x',
    'Cookie: session=abcdef0123456789',
    'https://s3.amazonaws.com/b/k?X-Amz-Signature=abcdef0123',
    'token: "abc',
    'Authorization: Bearer abcdefghijklmnop',
    'git clone https://alice:pa55w0rd@gitlab.com/x/y.git',
    'mysql -u root -pSecret db',
    'psql -pS3cret',
    'sshpass -p hunter2 ssh host',
    'echo ghp_aaaaaaaaaaaaaaaaaaaaaaaa',
    'STRIPE=sk_live_51Habcdefghij',
    'npm config set //registry/:_auth npm_abcdefghijklmnopqrstuvwxyz',
    'curl -X POST https://hooks.slack.com/services/T000/B000/XXXX',
  ])('%s → removed', (line) => {
    const r = redactSensitive(`before\n${line}\nafter`)
    expect(r.text).toBe(`before\n${REMOVED_LINE}\nafter`)
    expect(r.removed).toBe(1)
  })

  it('PGP block: everything BEGIN..END removed', () => {
    const pgp = `gpg --import\n-----BEGIN PGP PRIVATE KEY BLOCK-----\n\nlQOYBF0AAAABCADtqwertyuiopasdfghjk\nzxcvbnmQWERTYUIOPASDFGH12345678\n=AbCd\n-----END PGP PRIVATE KEY BLOCK-----\nDo you want to proceed?`
    const r = redactSensitive(pgp)
    expect(r.text.split('\n')).toEqual(['gpg --import', ...Array(6).fill(REMOVED_LINE), 'Do you want to proceed?'])
  })

  it('body + END without BEGIN (scrolled away): base64 lines above END removed', () => {
    const t = `MIIEvQIBADANBgkqhkiG9w0BAQEFAASCBKcwggSjAgEAAoIBAQC7\nqwertyuiopASDFGHJKLzxcvbnm1234567890\n-----END RSA PRIVATE KEY-----\n❯ 1. Yes`
    const r = redactSensitive(t)
    expect(r.text).toBe(`${REMOVED_LINE}\n${REMOVED_LINE}\n${REMOVED_LINE}\n❯ 1. Yes`)
  })

  it('ordinary permission prompts are NOT removed', () => {
    for (const s of [BASH_PROMPT, WEB_SEARCH_PROMPT, CODEX_PROMPT, COPILOT_PROMPT, AGY_PROMPT, GEMINI_PROMPT, AIDER_PROMPT, ASK_MENU]) {
      expect(redactSensitive(s)).toEqual({ text: s, removed: 0, longTokens: 0 })
    }
    const b = redactSensitive(extractPromptBlock(fixture('multiline-41.txt')).block).text
    for (const keep of [' Bash command', ' Do you want to proceed?', ' ❯ 1. Yes', '   4. No', ' Esc to cancel · Tab to amend']) {
      expect(b.split('\n')).toContain(keep)
    }
  })

  it('input caps: 2,000 chars per line, 12KB total (bottom kept, marked)', () => {
    const long = capText('x'.repeat(5000))
    expect(long.length).toBeLessThan(2100)
    expect(long).toContain('[line truncated]')
    const big = capText(Array.from({ length: 2000 }, (_, i) => `line ${i}`).join('\n'))
    expect(Buffer.byteLength(big)).toBeLessThanOrEqual(12 * 1024)
    expect(big.startsWith('…[truncated above]')).toBe(true)
    expect(big.endsWith('line 1999')).toBe(true)
  })
})

describe('performance (no backtracking)', () => {
  const time = (fn: () => void) => { const t = performance.now(); fn(); return performance.now() - t }
  it.each([
    ['token x640 (QA repro)', 'token'.repeat(640)],
    ['10k single line', 'a'.repeat(10_000)],
    ['100k single line', 'a'.repeat(100_000)],
    ['100k spaces', ' '.repeat(100_000)],
    ['100k mixed', 'ab:/@'.repeat(20_000)],
    ['100k digits', '1.'.repeat(50_000)],
    ['100k quotes', '"a'.repeat(50_000)],
  ])('%s: redaction < 50ms, full capture pipeline < 200ms', (_n, input) => {
    expect(time(() => redactSensitive(input))).toBeLessThan(50)
    expect(time(() => isSensitiveLine(input))).toBeLessThan(50)
    expect(time(() => hasLongOpaqueRun(input))).toBeLessThan(50)
    const c = new PromptCapturer({ store: new PromptCaptureStore({ dir, now: fixedNow }) })
    expect(time(() => c.onWaiting('w', input + '\n(y/n)', 'prompt'))).toBeLessThan(200)
  })
})

describe('episode cap: 20 distinct blocks, same block once', () => {
  it('default cap is 20 distinct blockHashes', async () => {
    const { c, store } = capturer()
    for (let i = 0; i < 40; i++) c.onWaiting('w', `Delete file${i}.txt?\n(y/n)`, 'prompt')
    for (let i = 0; i < 40; i++) c.onWaiting('w', `Delete file0.txt?\n(y/n)`, 'prompt')
    await store.flush()
    expect(readAll()).toHaveLength(20)
  })
})

describe('blockHash — only churn is normalized (LOW-4)', () => {
  it('ordinary numbers differ; clocks/durations/tokens/spinners do not', () => {
    expect(blockHash('Delete file1?')).not.toBe(blockHash('Delete file2?'))
    expect(blockHash('print(101)')).not.toBe(blockHash('print(102)'))
    expect(blockHash('✢ Working… (1m 3s · ↓ 1.2k tokens) 12:01:07\nAllow?')).toBe(blockHash('✻ Working… (12s · ↓ 530 tokens) 12:09:55\nAllow?'))
    expect(blockHash('retry in 40s · 55%')).toBe(blockHash('retry in 2m 3s · 60%'))
  })
})

describe('permissions (LOW-5b)', () => {
  it('existing directory permissions are not changed', async () => {
    const sub = join(dir, 'existing')
    mkdirSync(sub)
    chmodSync(sub, 0o755)
    const store = new PromptCaptureStore({ dir: sub, now: fixedNow })
    new PromptCapturer({ store }).onWaiting('w', BASH_PROMPT, 'prompt')
    await store.flush()
    expect(statSync(sub).mode & 0o777).toBe(0o755)
  })
})

describe('≥40-char opaque runs → token-level [long-token] (line kept)', () => {
  it.each([
    ['x = dGhpc2lzYXZlcnlsb25nYmFzZTY0c3RyaW5nd2l0aG91dHNwYWNlcw==', `x = ${'[long-token]'}`],
    ['sha 3f786850e387550fdab836ed7e6dc881de23001b3f786850 ok', 'sha [long-token] ok'],
    ['   cd /tmp/claude-1000/-home-crimson-manager24-workspace-center-integrated && npm test', '   cd [long-token] && npm test'],
    ['echo line_00_xxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxx\tdone', 'echo [long-token]\tdone'],
    ['a=b "--key=QWERTYUIOPASDFGHJKLZXCVBNM1234567890abcdefgh" c', 'a=b [long-token] c'],
  ])('%s', (input, want) => {
    const r = redactSensitive(input)
    expect(r.text).toBe(want)
    expect(r.removed).toBe(0)
    expect(r.longTokens).toBe(1)
  })

  it('short tokens, spacing and structure untouched; multiple tokens counted', () => {
    const line = '  ls -la  /tmp/a  ' + 'A'.repeat(41) + ' ' + 'b'.repeat(45)
    const r = replaceLongTokens(line)
    expect(r.text).toBe(`  ls -la  /tmp/a  ${LONG_TOKEN} ${LONG_TOKEN}`)
    expect(r.replaced).toBe(2)
    expect(replaceLongTokens('ls -la').replaced).toBe(0)
  })

  it('keyword/prefix/PEM/curl rules still delete the whole line', () => {
    expect(redactSensitive('curl -u admin:hunter2 ' + 'Z'.repeat(50)).text).toBe(REMOVED_LINE)
    expect(redactSensitive('echo ghp_' + 'a'.repeat(40)).text).toBe(REMOVED_LINE)
  })

  it('claude multiline fixture: command lines kept with [long-token], structure intact; record counts tokens', async () => {
    const block = extractPromptBlock(fixture('multiline-41.txt')).block
    const r = redactSensitive(block)
    expect(r.removed).toBe(0)
    expect(r.longTokens).toBeGreaterThan(30)
    expect(r.text).toContain('│ echo [long-token]')
    expect(r.text).toContain('│ echo LONG_TAIL_MARKER')
    const { c, store } = capturer()
    c.onWaiting('w', fixture('multiline-41.txt'), 'prompt')
    await store.flush()
    const rec = readAll()[0] as PromptCaptureRecord
    expect(rec.redactedTokens).toBe(r.longTokens)
    expect(rec.redactedLines).toBeUndefined()
  })

  it('100k single-token line stays fast', () => {
    const t = performance.now()
    replaceLongTokens('a'.repeat(100_000))
    redactSensitive(('ab '.repeat(10) + 'c'.repeat(60) + ' ').repeat(1500))
    expect(performance.now() - t).toBeLessThan(50)
  })
})

// ── QA re-re-review (qa-capture-recheck-6a1be53-32d975e) ──
describe('MED-1 remaining masking misses → line removed', () => {
  it.each([
    'export DB_PWD=hunter2',
    'PASS: hunter2',
    'pw=hunter2',
    'login pw=hunter2',
    'AKIAIOSFODNN7EXAMPLE',
    'curl -uadmin:hunter2 https://x',
    'curl -H "X-Auth: hunter2" https://x',
    '{"auth": "x"}',
    'git clone https://hunter2tok@github.com/o/r.git',
    'docker login -u me -p hunter2',
    'docker login -u me -phunter2',
    'redis-cli -a hunter2',
    'openssl enc -k hunter2 -in f',
    'echo hunter2 | sudo -S apt update',
    'xoxs-123-abc', 'xoxa-2-abc', 'xoxr-abc',
    'ghs_abcdef', 'ghu_abcdef', 'ghr_abcdef',
    'HF=hf_abcdefghij',
    'key sk-ant-api03-short', 'key sk-proj-short',
  ])('%s', (line) => {
    expect(redactSensitive(`a\n${line}\nb`).text).toBe(`a\n${REMOVED_LINE}\nb`)
  })

  it("YAML 'password: |' → value line removed too", () => {
    expect(redactSensitive('db:\n  password: |\n    hunter2\n  host: x').text).toBe(`db:\n${REMOVED_LINE}\n${REMOVED_LINE}\n  host: x`)
  })

  it('tmux-wrapped secret split across lines is caught', () => {
    const w = 80
    const l1 = ('export SOME_VERY_LONG_VARIABLE_NAME_THAT_KEEPS_GOING_AND_GOING_LONG_VAR_PASSW').padEnd(w, 'W').slice(0, w)
    const filler = 'x'.repeat(w)
    const out = redactSensitive(`${filler}\n${l1}\nORD=hunter2\nDo you want to proceed?`).text.split('\n')
    expect(out[1]).toBe(REMOVED_LINE)
    expect(out[2]).toBe(REMOVED_LINE)
    expect(out[3]).toBe('Do you want to proceed?')
  })

  it('no over-redaction of common commands', () => {
    for (const line of [
      'cd "$(pwd)/build" && npm test',
      'git log --author=alice',
      'Configure OAuth login flow',
      'docker run -p 8080:80 nginx',
      'git clone git@github.com:o/r.git',
      'ssh://git@gitlab.com/o/r.git',
      'curl https://example.com/api',
      'mysql -h db -u root -p',
    ]) {
      expect(redactSensitive(line).text, line).toBe(line)
    }
  })
})

describe('LOW-2 — affordance line hit only via a file name is kept', () => {
  it.each([
    ' Do you want to make this edit to src/tokenizer.ts?',
    ' Do you want to create cookie-banner.tsx?',
    ' Allow reading secrets.md?',
  ])('%s', (line) => {
    expect(redactSensitive(line).text).toBe(line)
  })
  it('affordance line with a real secret is still removed', () => {
    expect(redactSensitive(' Do you want to run TOKEN=abc npm publish?').text).toBe(REMOVED_LINE)
  })
})

describe('LOW-3 — blockHash keeps file:line:col', () => {
  it('different line numbers → different hashes; real clocks still normalized', () => {
    expect(blockHash('Edit src/a.ts:10:20?')).not.toBe(blockHash('Edit src/a.ts:11:30?'))
    expect(blockHash('at 12:00:01 Allow?')).toBe(blockHash('at 12:00:02 Allow?'))
  })
})

describe('LOW-6 — no quadratic trim in extraction', () => {
  it('60 lines of 2000 spaces + x, uncapped extractPromptBlock < 100ms', () => {
    const screen = Array.from({ length: 60 }, () => ' '.repeat(2000) + 'x').join('\n')
    const t = performance.now()
    extractPromptBlock(screen)
    expect(performance.now() - t).toBeLessThan(100)
  })
})
