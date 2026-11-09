/**
 * PromptCollector — read-only collection across all ist sessions.
 */
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest'
import { mkdtempSync, rmSync } from 'fs'
import { join } from 'path'
import { tmpdir } from 'os'

const execCalls: string[][] = []
vi.mock('child_process', () => ({
  execFile: vi.fn((cmd: string, args: string[], _o: any, cb: (e: any, out: string) => void) => {
    execCalls.push([cmd, ...args])
    if (args[0] === 'list-sessions') return cb(null, 'ist--mgr\nist--w1\nplain-shell\n')
    if (args[0] === 'capture-pane') {
      const t = args[2]
      return cb(null, t === '=ist--w1:' ? 'Allow command?\n(y/n)' : 'idle screen')
    }
    cb(new Error('unexpected'), '')
  }),
}))
vi.mock('@ist/detector-client', () => ({ DetectionClient: class {} }))

import { PromptCollector, listIstSessions, type CollectorClient } from '../promptCollector.js'
import { PromptCaptureStore, PromptCapturer, readPromptRecords, type PromptCaptureRecord } from '../promptCapture.js'

const BASH_PROMPT = `● Bash(npm run build)
────────────────────────────────────────
 Bash command
   npm run build
 Do you want to proceed?
 ❯ 1. Yes
   2. No
 Esc to cancel · Tab to amend`
const RUNNING = `✢ Osmosing… (11m 42s · ↓ 50.1k tokens)\n  esc to interrupt`

class FakeClient implements CollectorClient {
  isConnected = true
  handlers = new Map<string, (s: any) => void>()
  unsubscribed: string[] = []
  fail = false
  async connect() { if (this.fail) throw new Error('ECONNREFUSED') }
  disconnect() {}
  onConnect(h: () => void) { setTimeout(h, 0) }
  onStatus(s: string, h: (st: any) => void) { this.handlers.set(s, h); return () => { this.unsubscribed.push(s) } }
  getStatus() { return undefined }
  push(s: string, primary: string, tailContent?: string) { this.handlers.get(s)?.({ primary, tailContent }) }
}

let dir: string
let store: PromptCaptureStore
let capturer: PromptCapturer
let clock = 0
beforeEach(() => {
  execCalls.length = 0
  dir = mkdtempSync(join(tmpdir(), 'smon-coll-'))
  store = new PromptCaptureStore({ dir })
  capturer = new PromptCapturer({ store, source: 'collector' })
  clock = 1_000_000
})
afterEach(() => rmSync(dir, { recursive: true, force: true }))

const captures = () => readPromptRecords(dir).filter((r) => r.kind === 'capture') as PromptCaptureRecord[]

function make(opts: Partial<ConstructorParameters<typeof PromptCollector>[0]> & { sessions?: string[] } = {}) {
  let sessions = opts.sessions ?? ['mgr', 'w1']
  const client = new FakeClient()
  const screens = new Map<string, string>()
  const c = new PromptCollector({
    capturer: () => capturer,
    listSessions: async () => sessions,
    captureScreen: async (s) => screens.get(s) ?? null,
    clientFactory: () => client,
    now: () => clock,
    ...opts,
  })
  return { c, client, screens, setSessions: (s: string[]) => { sessions = s } }
}

describe('PromptCollector — server path', () => {
  it('stores waiting prompts from every session with source=collector and no decision fields', async () => {
    const { c, client } = make()
    await c.start()
    client.push('mgr', 'waiting', BASH_PROMPT)
    client.push('w1', 'waiting', RUNNING) // active → not stored
    await c.tick(); await c.tick()
    c.stop()
    await store.flush()
    const caps = captures()
    expect(caps).toHaveLength(1)
    expect(caps[0]).toMatchObject({ session: 'mgr', source: 'collector', screenClass: 'prompt' })
    expect(readPromptRecords(dir).some((r) => r.kind === 'decision')).toBe(false)
    expect((caps[0] as any).action).toBeUndefined()
  })

  it('episode resets when the session leaves waiting', async () => {
    const { c, client } = make()
    await c.start()
    client.push('mgr', 'waiting', BASH_PROMPT); await c.tick()
    client.push('mgr', 'waiting', BASH_PROMPT); await c.tick() // same episode
    client.push('mgr', 'active'); await c.tick()
    client.push('mgr', 'waiting', BASH_PROMPT); await c.tick() // new episode
    c.stop()
    await store.flush()
    expect(captures()).toHaveLength(2)
  })

  it('follows new sessions and drops ended ones', async () => {
    const { c, client, setSessions } = make({ discoverInterval: 1000 })
    await c.start()
    expect(c.stats.sessions).toBe(2)
    setSessions(['w1', 'w2'])
    clock += 1000
    await c.tick()
    expect(c.stats.sessions).toBe(2)
    expect(client.unsubscribed).toEqual(['mgr'])
    expect(client.handlers.has('w2')).toBe(true)
    c.stop()
  })

  it('capturer getter returning null (config disabled) stores nothing', async () => {
    const { c, client } = make({ capturer: () => null })
    await c.start()
    client.push('mgr', 'waiting', BASH_PROMPT)
    await c.tick()
    c.stop()
    await store.flush()
    expect(captures()).toHaveLength(0)
  })
})

describe('PromptCollector — tmux fallback', () => {
  it('server unreachable → capture-pane polling, only confirmed prompts stored', async () => {
    const client = new FakeClient()
    client.fail = true
    const { c, screens } = make({ clientFactory: () => client })
    screens.set('mgr', BASH_PROMPT)
    screens.set('w1', 'just some output\n❯')
    await c.start()
    c.stop()
    await store.flush()
    const caps = captures()
    expect(caps).toHaveLength(1)
    expect(caps[0].session).toBe('mgr')
    expect(c.stats.fallbackCaptures).toBe(1)
  })

  it('session without server status for noStatusFallbackMs falls back individually', async () => {
    const { c, client, screens } = make({ noStatusFallbackMs: 30_000, fallbackInterval: 5000 })
    screens.set('w1', BASH_PROMPT)
    await c.start()
    client.push('mgr', 'idle')
    await c.tick()
    await store.flush()
    expect(captures()).toHaveLength(0) // w1 still within the no-status grace
    clock += 30_000
    await c.tick()
    c.stop()
    await store.flush()
    expect(captures().map((r) => r.session)).toEqual(['w1'])
  })

  it('fallback respects the concurrency limit across dozens of sessions', async () => {
    const names = Array.from({ length: 60 }, (_, i) => `s${i}`)
    let inflight = 0
    let peak = 0
    const client = new FakeClient()
    client.fail = true
    const c = new PromptCollector({
      capturer: () => capturer,
      listSessions: async () => names,
      clientFactory: () => client,
      concurrency: 8,
      captureScreen: async () => {
        inflight++; peak = Math.max(peak, inflight)
        await new Promise((r) => setTimeout(r, 2))
        inflight--
        return 'idle'
      },
    })
    await c.start()
    c.stop()
    expect(peak).toBeLessThanOrEqual(8)
    expect(c.stats.sessions).toBe(60)
  })
})

describe('PromptCollector — read-only guarantee', () => {
  it('default tmux helpers only list sessions / capture panes (never send-keys)', async () => {
    expect(await listIstSessions()).toEqual(['mgr', 'w1'])
    const client = new FakeClient()
    client.fail = true
    const c = new PromptCollector({ capturer: () => capturer, clientFactory: () => client })
    await c.start()
    c.stop()
    await store.flush()
    const verbs = new Set(execCalls.map((a) => `${a[0]} ${a[1]}`))
    expect([...verbs].sort()).toEqual(['tmux capture-pane', 'tmux list-sessions'])
    expect(execCalls.flat().join(' ')).not.toMatch(/send-keys|paste-buffer|kill/)
    expect(captures().map((r) => r.session)).toEqual(['w1'])
  })
})

import { isLivePromptScreen } from '../promptCollector.js'
import { readFileSync } from 'fs'

describe('isLivePromptScreen (fallback gate)', () => {
  const idleAfterPrompt = `● Bash(tmux capture-pane -p -t ist--x | tail -10)
  ⎿     This command requires approval
      Do you want to proceed?
     … +13 lines (ctrl+o to expand)
  ⎿  Allowed by auto mode classifier
✻ Flummoxing… (4s · ↓ 189 tokens)
────────────────────────────────────────
❯
────────────────────────────────────────
  ⏵⏵ auto mode on (shift+tab to cycle) · esc to interrupt · ← for agents`

  it('rejects scrollback mentions above an idle input box (e2e false positive)', () => {
    expect(isLivePromptScreen(idleAfterPrompt)).toBe(false)
  })

  it.each([
    ['claude bash', BASH_PROMPT],
    ['claude fixture multiline-41', readFileSync(join(__dirname, 'fixtures', 'prompts', 'multiline-41.txt'), 'utf-8')],
    ['codex', `Would you like to run the following command?\n  $ git status\n› 1. Yes, proceed (y)\n  2. No (esc)\nPress enter to confirm or esc to cancel`],
    ['agy', `Requesting permission for: run_command\nRun this command?\n  git status\n> 1. Yes, run command\n  2. No\ntab Amend · ctrl+e edit/expand command`],
    ['aider', `src/app.py\nAdd file to the chat? (Y)es/(N)o/(D)on't ask again [Yes]:`],
  ])('accepts live %s prompt', (_n, screen) => {
    expect(isLivePromptScreen(screen)).toBe(true)
  })

  it('stats count distinct captures, not repeat polls', async () => {
    const client = new FakeClient()
    client.fail = true
    const c = new PromptCollector({
      capturer: () => capturer,
      listSessions: async () => ['a'],
      captureScreen: async () => BASH_PROMPT,
      clientFactory: () => client,
      fallbackInterval: 0,
    })
    await c.start()
    await c.tick(); await c.tick()
    c.stop()
    expect(c.stats.captures).toBe(1)
  })
})

describe('isLivePromptScreen — noise.ts signals only (post noise-fix-qa)', () => {
  it('tty prompt above the live input box is accepted', () => {
    const scr = `● Bash(git push)\n  ⎿  Password for 'https://gitlab.com':\n✢ Running… (12s · ↓ 20 tokens)\n────\n❯\n────\n  esc to interrupt`
    expect(isLivePromptScreen(scr)).toBe(true)
  })
  it('ssh host-key (yes/no)? accepted', () => {
    expect(isLivePromptScreen(`Are you sure you want to continue connecting (yes/no/[fingerprint])?`)).toBe(true)
  })
})

describe('QA LOW-4 — server outage mid-run switches to tmux fallback', () => {
  it('connection lost → fallback immediately; reconnect + fresh status → server path again', async () => {
    const { c, client, screens } = make({ fallbackInterval: 0 })
    await c.start()
    client.push('mgr', 'idle')
    client.push('w1', 'idle')
    await c.tick()
    expect(c.stats.serverSessions).toBe(2)
    // server dies: last statuses must NOT be reused
    client.isConnected = false
    screens.set('w1', BASH_PROMPT)
    await c.tick()
    expect(c.stats.fallbackSessions).toBe(2)
    await store.flush()
    expect(captures().map((r) => r.session)).toEqual(['w1'])
    // server back: fresh status re-arms the server path
    client.isConnected = true
    client.push('mgr', 'idle')
    client.push('w1', 'idle')
    await c.tick()
    expect(c.stats.serverSessions).toBe(2)
    c.stop()
  })

  it('status not refreshed for staleStatusMs → that session falls back', async () => {
    const { c, client, screens } = make({ staleStatusMs: 60_000, fallbackInterval: 0 })
    await c.start()
    client.push('mgr', 'idle')
    client.push('w1', 'idle')
    await c.tick()
    clock += 30_000
    client.push('mgr', 'idle') // mgr fresh, w1 not
    clock += 31_000
    screens.set('w1', BASH_PROMPT)
    await c.tick()
    expect(c.stats.serverSessions).toBe(1)
    expect(c.stats.fallbackSessions).toBe(1)
    c.stop()
    await store.flush()
    expect(captures().map((r) => r.session)).toEqual(['w1'])
  })
})
