/**
 * Inbox delivery guard:
 *  - ALL sessions: never paste+Enter into a pane showing a permission dialog /
 *    selection menu / confirm prompt (that would ANSWER it); fail closed when the
 *    screen can't be checked; deliver normally at an idle input box.
 *  - notify-only sessions: never deliver; tell the manager once per hold episode.
 * Held messages stay queued and are retried on the next poll.
 */
import { describe, it, expect, vi, beforeEach } from 'vitest'
import { readFileSync } from 'fs'
import { join, dirname } from 'path'
import { fileURLToPath } from 'url'

const send = vi.fn(async () => ({ success: true }))
const queue: Record<string, Array<{ id: string; from: string; to: string; content: string; timestamp: number }>> = {}

// Minimal stand-in with the real InboxProcessor control flow
// (processSession → deliverMessage → sender.send, remove on success).
vi.mock('@ist/messenger-inbox', () => {
  class InboxProcessor {
    inbox = {
      peek: (s: string) => queue[s]?.[0] ?? null,
      count: (s: string) => queue[s]?.length ?? 0,
      remove: (s: string, id: string) => { queue[s] = (queue[s] ?? []).filter((m) => m.id !== id) },
      listSessions: () => Object.keys(queue).filter((s) => queue[s].length > 0),
    }
    constructor(_o?: unknown) {}
    get manager() { return this.inbox }
    async processAll() {
      const out = []
      for (const s of this.inbox.listSessions()) {
        const r = await this.processSession(s)
        if (r) out.push(r)
      }
      return out
    }
    async processSession(s: string) {
      const m = this.inbox.peek(s)
      return m ? this.deliverMessage(m) : null
    }
    async processOnce(s: string) { return this.processSession(s) }
    async deliverMessage(m: { id: string; to: string; content: string }) {
      await send(m.to, m.content)
      this.inbox.remove(m.to, m.id)
      return { delivered: true, messageId: m.id }
    }
  }
  return { InboxProcessor }
})

const { GuardedInboxProcessor, inboxTmuxTarget } = await import('../inboxGuard.js')
const { isPromptScreen, hasIdleInputBox } = await import('../promptSignal.js')

const FX = join(dirname(fileURLToPath(import.meta.url)), 'fixtures')
const fx = (n: string) => readFileSync(join(FX, n), 'utf8')
const SCREENS = {
  permission: fx('claude-permission-2.1.283.txt'), // real Bash permission dialog
  menu: fx('claude-menu-2.1.283.txt'), // real AskUserQuestion-style modal menu
  codex: [
    '• Ran the tests.',
    '',
    'Would you like to run the following command?',
    '',
    '  $ npm run build',
    '',
    '› 1. Yes, proceed (y)',
    "  2. Yes, and don't ask again for commands that start with `npm` (p)",
    '  3. No, and tell Codex what to do differently (esc)',
    '',
    'Press enter to confirm or esc to cancel',
  ].join('\n'),
  agy: ['Requesting permission for:', '', '  Run this command?', '  $ npm run build', '', '  1. Yes, run command', '  2. No', '', 'esc to cancel'].join('\n'),
  idleFresh: fx('claude-idle-fresh-2.1.283.txt'),
  // Idle input box, but the assistant's last reply contains question words.
  idleQuestionText: fx('claude-idle-question-text-2.1.283.txt'),
}

function enqueue(to: string, id: string) {
  ;(queue[to] ??= []).push({ id, from: 'someone', to, content: `msg ${id}`, timestamp: 0 })
}

function proc(screen: string | (() => string | null), extra: Record<string, unknown> = {}) {
  const log = vi.fn()
  const capture = vi.fn(typeof screen === 'function' ? screen : () => screen)
  const p = new GuardedInboxProcessor({}, { captureScreen: capture, log, ...extra })
  return { p, log, capture }
}

beforeEach(() => {
  send.mockClear()
  for (const k of Object.keys(queue)) delete queue[k]
})

describe('prompt on the target screen → no delivery (all sessions)', () => {
  for (const [name, screen] of Object.entries({
    'Claude permission dialog': SCREENS.permission,
    'AskUserQuestion-style menu': SCREENS.menu,
    'codex confirm': SCREENS.codex,
    'agy run prompt': SCREENS.agy,
  })) {
    it(`${name}: held, kept queued, retried each poll, logged once`, async () => {
      const { p, log, capture } = proc(screen)
      enqueue('w', 'a')
      await p.processAll()
      await p.processAll()
      expect(send).not.toHaveBeenCalled()
      expect(queue.w.map((m) => m.id)).toEqual(['a'])
      expect(capture).toHaveBeenCalledTimes(2) // re-checked every poll
      expect(log.mock.calls.filter((c) => String(c[0]).includes('[INBOX-HOLD] w: prompt/menu on screen'))).toHaveLength(1)
    })
  }

  it('prompt resolves → delivered on the next poll', async () => {
    let screen = SCREENS.permission
    const { p } = proc(() => screen)
    enqueue('w', 'a')
    await p.processAll()
    expect(send).not.toHaveBeenCalled()
    screen = SCREENS.idleFresh
    await p.processAll()
    expect(send).toHaveBeenCalledWith('w', 'msg a')
    expect(queue.w).toEqual([])
  })
})

describe('idle input box → normal delivery', () => {
  it('fresh idle Claude screen', async () => {
    const { p } = proc(SCREENS.idleFresh)
    enqueue('w', 'a')
    await p.processAll()
    expect(send).toHaveBeenCalledWith('w', 'msg a')
  })
  it('idle box with question words in the transcript (not a dialog)', async () => {
    const { p } = proc(SCREENS.idleQuestionText)
    enqueue('w', 'a')
    await p.processAll()
    expect(send).toHaveBeenCalledTimes(1)
  })
})

describe('fail-closed', () => {
  it('capture throws (e.g. no such tmux session) → held', async () => {
    const { p, log } = proc(() => { throw new Error("can't find session") })
    enqueue('w', 'a')
    await p.processAll()
    expect(send).not.toHaveBeenCalled()
    expect(log.mock.calls[0][0]).toMatch(/screen capture failed/)
  })
  it('capture returns null → held', async () => {
    const { p } = proc(() => null)
    enqueue('w', 'a')
    await p.processAll()
    expect(send).not.toHaveBeenCalled()
  })
  it('detector throws → held', async () => {
    const { p } = proc(SCREENS.idleFresh, { isPromptScreen: () => { throw new Error('x') } })
    enqueue('w', 'a')
    await p.processAll()
    expect(send).not.toHaveBeenCalled()
  })
  it('direct deliverMessage is guarded too', async () => {
    const { p } = proc(SCREENS.permission)
    enqueue('w', 'a')
    const r = await p.deliverMessage(queue.w[0])
    expect(r.delivered).toBe(false)
    expect(send).not.toHaveBeenCalled()
  })
})

describe('notify-only sessions', () => {
  it('held regardless of screen; manager told ONCE per hold episode', async () => {
    const onHold = vi.fn()
    let notify = true
    const { p } = proc(SCREENS.idleFresh, { isNotifyOnly: (s: string) => s === 'exp' && notify, onNotifyOnlyHold: onHold })
    enqueue('exp', 'a')
    enqueue('exp', 'b')
    enqueue('normal', 'c')
    await p.processAll()
    await p.processAll()
    expect(send).toHaveBeenCalledTimes(1)
    expect(send).toHaveBeenCalledWith('normal', 'msg c')
    expect(onHold).toHaveBeenCalledTimes(1)
    expect(onHold.mock.calls[0].slice(0, 2)).toEqual(['exp', 2])
    // marker cleared → released (subject to the prompt check: idle → delivered)
    notify = false
    await p.processAll()
    expect(send).toHaveBeenCalledWith('exp', 'msg a')
    // a NEW hold episode notifies again
    notify = true
    await p.processAll()
    expect(onHold).toHaveBeenCalledTimes(2)
  })
  it('throwing policy fails closed', async () => {
    const { p } = proc(SCREENS.idleFresh, { isNotifyOnly: () => { throw new Error('x') } })
    enqueue('exp', 'a')
    await p.processAll()
    expect(send).not.toHaveBeenCalled()
  })
  it('a throwing onNotifyOnlyHold never breaks the guard', async () => {
    const { p } = proc(SCREENS.idleFresh, { isNotifyOnly: () => true, onNotifyOnlyHold: () => { throw new Error('x') } })
    enqueue('exp', 'a')
    await expect(p.processAll()).resolves.toEqual([])
  })
})

describe('promptSignal helpers', () => {
  it('isPromptScreen on real screens', () => {
    expect(isPromptScreen(SCREENS.permission)).toBe(true)
    expect(isPromptScreen(SCREENS.menu)).toBe(true)
    expect(isPromptScreen(SCREENS.codex)).toBe(true)
    expect(isPromptScreen(SCREENS.idleFresh)).toBe(false)
    expect(isPromptScreen(SCREENS.idleQuestionText)).toBe(false)
  })
  it('the menu cursor line is not mistaken for the idle input box', () => {
    expect(hasIdleInputBox(SCREENS.menu)).toBe(false)
    expect(hasIdleInputBox(SCREENS.permission)).toBe(false)
    expect(hasIdleInputBox(SCREENS.idleQuestionText)).toBe(true)
  })
  it('inboxTmuxTarget', () => {
    expect(inboxTmuxTarget('w')).toBe('ist--w')
    expect(inboxTmuxTarget('ist--w')).toBe('ist--w')
  })
})

describe('name aliases (QA HIGH-1): a prefixed inbox name cannot bypass the guard', () => {
  it("inbox queued under 'ist--exp' / '=ist--exp:' is held when policy says 'exp' is notify-only", async () => {
    const seen: string[] = []
    const onHold = vi.fn()
    const { p } = proc(SCREENS.idleFresh, {
      isNotifyOnly: (s: string) => { seen.push(s); return s === 'exp' },
      onNotifyOnlyHold: onHold,
    })
    enqueue('ist--exp', 'a')
    enqueue('=ist--exp:', 'b')
    await p.processAll()
    expect(send).not.toHaveBeenCalled()
    expect(new Set(seen)).toEqual(new Set(['exp'])) // policy only ever sees the canonical name
    expect(onHold.mock.calls.every((c) => c[0] === 'exp')).toBe(true)
    // direct delivery with a prefixed target is held too
    expect((await p.deliverMessage({ id: 'z', from: 'x', to: 'ist--exp', content: 'c', timestamp: 0 } as never)).delivered).toBe(false)
  })
  it('prompt check captures the canonical pane for a prefixed inbox name', async () => {
    const { p, capture } = proc(SCREENS.permission)
    enqueue('ist--w', 'a')
    await p.processAll()
    expect(capture).toHaveBeenCalledWith('w')
    expect(send).not.toHaveBeenCalled()
  })
})

describe('hold episode is per canonical session (e2e finding)', () => {
  it('two alias inbox dirs → ONE manager notice counting both; each message logged once over many passes', async () => {
    const onHold = vi.fn()
    const { p, log } = proc(SCREENS.idleFresh, { isNotifyOnly: (s: string) => s === 'exp', onNotifyOnlyHold: onHold })
    enqueue('exp', 'a')
    enqueue('ist--exp', 'b')
    for (let i = 0; i < 4; i++) await p.processAll()
    expect(send).not.toHaveBeenCalled()
    expect(onHold).toHaveBeenCalledTimes(1)
    expect(onHold.mock.calls[0].slice(0, 2)).toEqual(['exp', 2])
    const held = log.mock.calls.map((c) => String(c[0])).filter((m) => m.startsWith('[INBOX-HOLD]'))
    expect(held).toHaveLength(2) // a and b, once each
  })
})
