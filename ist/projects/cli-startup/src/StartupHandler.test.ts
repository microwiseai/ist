/**
 * processStartupPrompts (0.3.0): terminal access is injected (options.io). No tmux / child
 * process is used by this package — the fake io below is the only terminal.
 */
import { describe, it, expect } from 'vitest'
import * as fs from 'fs'
import * as path from 'path'
import { processStartupPrompts, handleStartup, planResponse, toBackendKey, promptStillShown } from './StartupHandler'
import { codexHandlers } from './handlers'
import { normalizeScreen, hasNumberedSelection } from './screen'
import type { StartupIO, StartupPromptHandler } from './types'

const FAST = { checkInterval: 1, maxAttempts: 3 }
const trust: StartupPromptHandler = { pattern: /Do you trust/, response: '1', description: 'trust', delayAfter: 1 }
const update: StartupPromptHandler = { pattern: /Update available/, response: '2', description: 'skip update', delayAfter: 1 }

type Call = { typeText: string } | { pressKeys: string[] }

/** responses: legacy view (text typed before an Enter); calls: every io call in order. */
function fakeIO(screens: Array<string | Error>): StartupIO & { responses: string[]; calls: Call[]; captures: number } {
  const io = {
    responses: [] as string[],
    calls: [] as Call[],
    captures: 0,
    async capture() {
      const s = screens[Math.min(io.captures++, screens.length - 1)]
      if (s instanceof Error) throw s
      return s
    },
    async typeText(t: string) {
      io.calls.push({ typeText: t })
      io.responses.push(t)
    },
    async pressKeys(k: string[]) {
      io.calls.push({ pressKeys: k })
    },
  }
  return io
}

describe('processStartupPrompts (io injection)', () => {
  it('answers the first matching handler via io.respond and stops', async () => {
    const io = fakeIO(['booting', 'Do you trust this folder?'])
    const r = await processStartupPrompts('ist-x', [update, trust], { ...FAST, io })
    expect(r).toEqual({ handled: true, description: 'trust', attempts: 2 })
    expect(io.responses).toEqual(['1'])
    expect(io.captures).toBe(2)
  })

  it('handler order decides when several match the same prompt region (overlapping)', async () => {
    const wide: StartupPromptHandler = { pattern: /Update available[\s\S]*Do you trust/, response: '9', description: 'wide', delayAfter: 1 }
    const io = fakeIO(['Update available … Do you trust'])
    await processStartupPrompts('ist-x', [wide, trust], { ...FAST, io })
    expect(io.responses).toEqual(['9'])
  })

  it('0.3.1: a stale prompt above a newer one is superseded — the bottom prompt is answered', async () => {
    const io = fakeIO(['Update available … Do you trust'])
    await processStartupPrompts('ist-x', [update, trust], { ...FAST, io })
    expect(io.responses).toEqual(['1'])
  })

  it('no match → handled:false after maxAttempts, nothing sent', async () => {
    const io = fakeIO(['plain prompt >'])
    expect(await processStartupPrompts('ist-x', [trust], { ...FAST, io })).toEqual({ handled: false, attempts: 3 })
    expect(io.responses).toEqual([])
    expect(io.captures).toBe(3)
  })

  it('a capture failure counts as an empty screen (loop continues)', async () => {
    const io = fakeIO([new Error('no session'), 'Do you trust'])
    const r = await processStartupPrompts('ist-x', [trust], { ...FAST, io })
    expect(r.handled).toBe(true)
    expect(io.responses).toEqual(['1'])
  })

  it('a respond failure propagates to the caller', async () => {
    const io = fakeIO(['Do you trust'])
    io.typeText = async () => {
      throw new Error('send failed')
    }
    await expect(processStartupPrompts('ist-x', [trust], { ...FAST, io })).rejects.toThrow('send failed')
  })

  it('no handlers → returns at once without touching io', async () => {
    const io = fakeIO(['x'])
    expect(await processStartupPrompts('ist-x', [], { ...FAST, io })).toEqual({ handled: false, attempts: 0 })
    expect(io.captures).toBe(0)
  })

  it('missing io (with handlers) → TypeError naming the 0.3.0 change', async () => {
    await expect(processStartupPrompts('ist-x', [trust], FAST)).rejects.toThrow(/options\.io .* required since 0\.3\.0/)
  })

  it('beta.0-style io { capture, respond } is rejected (needs typeText + pressKeys)', async () => {
    const io = { capture: async () => '', respond: async () => {} } as unknown as StartupIO
    await expect(processStartupPrompts('ist-x', [trust], { ...FAST, io })).rejects.toThrow(/typeText, pressKeys/)
  })

  it('handleStartup (built-in registry) also goes through io', async () => {
    const io = fakeIO(['Do you trust the contents of this directory?\n  1. Yes, continue'])
    const r = await handleStartup('ist-x', 'codex', { ...FAST, io })
    expect(r.handled).toBe(true)
    expect(io.responses).toEqual(['1'])
  })

  it('no source file imports child_process or builds a tmux command (DIP)', () => {
    const dir = path.join(__dirname)
    const files = fs.readdirSync(dir, { recursive: true }) as string[]
    const sources = files.filter((f) => f.endsWith('.ts') && !f.endsWith('.test.ts'))
    expect(sources.length).toBeGreaterThan(3)
    for (const f of sources) {
      const src = fs.readFileSync(path.join(dir, f), 'utf-8')
      expect(src, f).not.toMatch(/child_process/)
      expect(src, f).not.toMatch(/tmux (capture-pane|send-keys)/)
    }
  })
})

describe('responses (text / named keys)', () => {
  it('string response = typeText then Enter', async () => {
    const io = fakeIO(['Do you trust'])
    await processStartupPrompts('ist-x', [trust], { ...FAST, io })
    expect(io.calls).toEqual([{ typeText: '1' }, { pressKeys: ['Enter'] }])
  })

  it("'' = Enter only (no typeText)", async () => {
    const io = fakeIO(['Do you trust'])
    await processStartupPrompts('ist-x', [{ ...trust, response: '' }], { ...FAST, io })
    expect(io.calls).toEqual([{ pressKeys: ['Enter'] }])
  })

  it('{ keys } presses named keys only, no implicit Enter; aliases mapped to backend names', async () => {
    const io = fakeIO(['Do you trust'])
    await processStartupPrompts('ist-x', [{ ...trust, response: { keys: ['ArrowDown', 'Down', 'Esc', 'Return', 'Enter'] } }], { ...FAST, io })
    expect(io.calls).toEqual([{ pressKeys: ['Down', 'Down', 'Escape', 'Enter', 'Enter'] }])
  })

  it('{ text, keys } types then presses', async () => {
    const io = fakeIO(['Do you trust'])
    await processStartupPrompts('ist-x', [{ ...trust, response: { text: 'y', keys: ['Enter'] } }], { ...FAST, io })
    expect(io.calls).toEqual([{ typeText: 'y' }, { pressKeys: ['Enter'] }])
  })

  it('empty object response → TypeError before any capture', async () => {
    const io = fakeIO(['Do you trust'])
    await expect(processStartupPrompts('ist-x', [{ ...trust, response: {} }], { ...FAST, io })).rejects.toThrow(/empty response/)
    expect(io.captures).toBe(0)
  })

  it('planResponse / toBackendKey', () => {
    expect(planResponse('2')).toEqual([{ typeText: '2' }, { pressKeys: ['Enter'] }])
    expect(planResponse({ keys: ['esc'] })).toEqual([{ pressKeys: ['Escape'] }])
    expect(toBackendKey('C-c')).toBe('C-c')
  })
})

describe('screen rules (plain text)', () => {
  const ESC = '\u001b'

  it('ANSI capture is normalized: ESC[nC → spaces, colors stripped', async () => {
    const h: StartupPromptHandler = { pattern: /Do you trust the contents/, response: '1', description: 't', delayAfter: 1 }
    // ESC[3C is three cells: a single-space pattern must NOT match (spacing is kept, not collapsed)
    const io = fakeIO([`${ESC}[1mDo${ESC}[1Cyou${ESC}[1Ctrust${ESC}[3Cthe contents${ESC}[0m`])
    expect(normalizeScreen(`a${ESC}[3Cb${ESC}[Cc`)).toBe('a   b c')
    const io2 = fakeIO([`${ESC}[32mDo${ESC}[1Cyou trust the contents${ESC}[0m`])
    expect((await processStartupPrompts('ist-x', [h], { ...FAST, io: io2 })).handled).toBe(true)
    expect((await processStartupPrompts('ist-x', [h], { ...FAST, io })).handled).toBe(false)
  })

  it('NBSP becomes a space', () => {
    expect(normalizeScreen('> 1. Yes')).toBe('> 1. Yes')
  })

  it('SELECTION_LINE accepts ❯ › and > (+NBSP) only before a numbered choice', () => {
    expect(hasNumberedSelection('Trust?\n❯ 1. Yes, proceed\n  2. No')).toBe(true)
    expect(hasNumberedSelection('Trust?\n› 1) Yes')).toBe(true)
    expect(hasNumberedSelection('Trust?\n> 1. Yes, I trust this folder\n  2. No, exit')).toBe(true)
    expect(hasNumberedSelection('  > 2. No')).toBe(true)
    // not a selection: echoed user input, survey, unnumbered
    expect(hasNumberedSelection('> please fix the bug')).toBe(false)
    expect(hasNumberedSelection('> 1: Bad    2: Fine    3: Good    0: Dismiss')).toBe(false)
    expect(hasNumberedSelection('How is Claude doing?\n 1: Bad 2: Fine 3: Good 0: Dismiss\n>')).toBe(false)
    expect(hasNumberedSelection('text > 1. inline')).toBe(false)
  })

  it('requireSelection gates a handler on a numbered selection line (Windows claude ">")', async () => {
    const h: StartupPromptHandler = { pattern: /trust this folder/, response: '1', description: 't', delayAfter: 1, requireSelection: true }
    const echoed = fakeIO(['> do you trust this folder?'])
    expect((await processStartupPrompts('ist-x', [h], { ...FAST, io: echoed })).handled).toBe(false)
    const win = fakeIO(['Do you trust this folder?\n> 1. Yes, I trust this folder\n  2. No, exit'])
    expect((await processStartupPrompts('ist-x', [h], { ...FAST, io: win })).handled).toBe(true)
    expect(win.calls).toEqual([{ typeText: '1' }, { pressKeys: ['Enter'] }])
  })

  it('a global (/g) pattern is not affected by lastIndex across attempts', async () => {
    const h: StartupPromptHandler = { pattern: /Do you trust/g, response: '1', description: 't', delayAfter: 1 }
    h.pattern.test('Do you trust') // advance lastIndex
    const io = fakeIO(['Do you trust'])
    expect((await processStartupPrompts('ist-x', [h], { ...FAST, io })).handled).toBe(true)
  })
})

describe('codex handlers (0.166 + older)', () => {
  const DAEMON = [
    'Background server has incompatible feature settings',
    'This session requires mcp_oauth_refresh_coordination to be disabled',
    '› 1. Run without daemon this time',
    '  2. Restart with these settings',
  ].join('\n')
  const UPDATE = ['✨ Update available! 0.166.0 -> 0.167.0', '', '› 1. Update now', '  2. Skip', '  3. Skip until next version', '', '  Press enter to continue'].join('\n')
  const TRUST_166 = ['Trust this folder?', '/work/x', '› 1. Trust and continue', '  2. Quit'].join('\n')
  const TRUST_OLD = ['Do you trust the contents of this directory?', '', '› 1. Yes, continue', '  2. No, quit', '', '  Press enter to continue'].join('\n')
  const MAIN = ['>_ OpenAI Codex (v0.166.0)', '', '› Ask Codex to do anything', '', '  ? for shortcuts'].join('\n')
  const fast = { ...FAST, maxAttempts: 2 }
  const h = codexHandlers.map(x => ({ ...x, delayAfter: 1 }))

  it('daemon window → "1" without Enter (never 2); 0.166 commits so no follow-up Enter', async () => {
    const io = fakeIO([DAEMON, MAIN])
    const r = await processStartupPrompts('cx', h, { ...fast, io })
    expect(r.description).toMatch(/without the incompatible background server/)
    expect(io.calls).toEqual([{ typeText: '1' }])
  })

  it('0.166 trust "Trust this folder? … 1. Trust and continue" → "1" only', async () => {
    const io = fakeIO([TRUST_166, MAIN])
    expect((await processStartupPrompts('cx', h, { ...fast, io })).description).toBe('Trust directory prompt')
    expect(io.calls).toEqual([{ typeText: '1' }])
  })

  it('old codex: digit only moves the cursor → prompt still shown → Enter confirms', async () => {
    const io = fakeIO([TRUST_OLD, TRUST_OLD, MAIN])
    await processStartupPrompts('cx', h, { ...fast, io })
    expect(io.calls).toEqual([{ typeText: '1' }, { pressKeys: ['Enter'] }])
    const up = fakeIO([UPDATE, UPDATE])
    await processStartupPrompts('cx', h, { ...fast, io: up })
    expect(up.calls).toEqual([{ typeText: '2' }, { pressKeys: ['Enter'] }])
  })

  it('no Enter lands on the next screen: daemon answered, update window appears below it', async () => {
    const io = fakeIO([DAEMON, `${DAEMON}\n\n${UPDATE}`])
    await processStartupPrompts('cx', h, { ...fast, io })
    expect(io.calls).toEqual([{ typeText: '1' }])
  })

  it('stale daemon prompt in scrollback above a live update window → "2" (skip), not "1" (Update now)', async () => {
    const io = fakeIO([`${DAEMON}\n\n${UPDATE}`, `${DAEMON}\n\n${UPDATE}\n\n${MAIN}`])
    const r = await processStartupPrompts('cx', h, { ...fast, io })
    expect(r.description).toBe('Skip Codex update prompt')
    expect(io.calls).toEqual([{ typeText: '2' }])
  })

  it('promptStillShown: stale copy far up in history does not count', () => {
    const t = h[2]
    const history = Array.from({ length: 20 }, (_, i) => `line ${i}`).join('\n')
    expect(promptStillShown(t, TRUST_OLD, h)).toBe(true)
    expect(promptStillShown(t, `${TRUST_OLD}\n${history}`, h)).toBe(false)
    expect(promptStillShown(t, MAIN, h)).toBe(false)
    // stale prompt right above the composer: last cursor line `› Ask Codex…` is not a choice
    expect(promptStillShown(t, `${TRUST_OLD}\n${MAIN}`, h)).toBe(false)
  })
})
