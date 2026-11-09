/**
 * A / C5 — @ist/cli-startup 0.3 io over terminal-backend v1.
 *
 * 1. startupIO maps 1:1 onto the backend (plain `.text`, history 50, onError 'empty').
 * 2. The REAL installed adapters' handlers (0.2.1-era string responses) still produce the
 *    0.2.1 behavior under 0.3 — type the text, then press Enter.
 * 3. Linux end-to-end: real tmux (isolated server) + real v1 backend (namespace '') +
 *    processStartupPrompts answers a numbered prompt.
 */
import { describe, it, expect, afterAll } from 'vitest'
import { execSync } from 'child_process'
import * as fs from 'fs'
import * as os from 'os'
import * as path from 'path'
import { processStartupPrompts } from '@ist/cli-startup'
import type { StartupPromptHandler } from '@ist/cli-startup'
import { startupIO, getV1Backend, type StartupInputBackend } from './terminal-backend-bridge'
import { isolateTmux, killTestSession, rmOwnTempDir } from './test-support/test-cleanup'
import { shellQuote } from './shell-escape'

const iso = isolateTmux()
afterAll(() => iso.teardown())

function fakeBackend(screen: string) {
  const calls: unknown[][] = []
  const b: StartupInputBackend = {
    capture: async (name, opts) => (calls.push(['capture', name, opts]), { text: screen }),
    typeText: async (name, t) => void calls.push(['typeText', name, t]),
    pressKeys: async (name, k) => void calls.push(['pressKeys', name, [...k]]),
  }
  return { b, calls, inputs: () => calls.filter((c) => c[0] !== 'capture') }
}

const FAST = { maxAttempts: 2, checkInterval: 1 }

describe('startupIO — 1:1 onto terminal-backend v1', () => {
  it('capture → .text with { history: 50, onError: "empty" }; typeText / pressKeys pass through', async () => {
    const f = fakeBackend('screen')
    const io = startupIO(f.b, 'ist--demo')
    expect(await io.capture()).toBe('screen')
    await io.typeText('1')
    await io.pressKeys(['Down', 'Enter'])
    expect(f.calls).toEqual([
      ['capture', 'ist--demo', { history: 50, onError: 'empty' }],
      ['typeText', 'ist--demo', '1'],
      ['pressKeys', 'ist--demo', ['Down', 'Enter']],
    ])
  })

  it('typeText / pressKeys errors propagate (e.g. ConPTY without input.keyNames)', async () => {
    const err = new Error('input.keyNames unsupported')
    const io = startupIO({ capture: async () => ({ text: '' }), typeText: async () => { throw err }, pressKeys: async () => { throw err } }, 's')
    await expect(io.typeText('x')).rejects.toBe(err)
    await expect(io.pressKeys(['Enter'])).rejects.toBe(err)
  })
})

/** The installed adapter's startup handlers (empty if the adapter has none). */
function adapterHandlers(pkg: string): StartupPromptHandler[] {
  // eslint-disable-next-line @typescript-eslint/no-var-requires
  const mod = require(pkg)
  const Cls = Object.values(mod).find(
    (v: any) => typeof v === 'function' && v.prototype?.getStartupPromptHandlers,
  ) as any
  return Cls ? new Cls().getStartupPromptHandlers() : []
}

const ADAPTERS = ['codex', 'gemini', 'agy', 'aider'].map((a) => `@ist/adapters-${a}`)

describe('real adapter handlers (0.2.1 string responses) under cli-startup 0.3', () => {
  for (const pkg of ADAPTERS) {
    it(`${pkg}: each handler → typeText(response) + pressKeys(['Enter']) as in 0.2.1`, async () => {
      const handlers = adapterHandlers(pkg)
      expect(handlers.length).toBeGreaterThan(0)
      for (const h of handlers) {
        expect(typeof h.response).toBe('string') // the legacy form this test locks
        // Same response / requireSelection; only the trigger is made deterministic so the
        // test checks the RESPONSE path, not each adapter's regex.
        const probe = { ...h, pattern: /__PROBE__/, delayAfter: 0 }
        const screen = '__PROBE__\n❯ 1. Yes\n  2. No\n'
        const f = fakeBackend(screen)
        const r = await processStartupPrompts('ist--demo', [probe], { io: startupIO(f.b, 'ist--demo'), ...FAST })
        expect(r.handled).toBe(true)
        const r0 = h.response as string
        expect(f.inputs()).toEqual(
          r0 === ''
            ? [['pressKeys', 'ist--demo', ['Enter']]]
            : [['typeText', 'ist--demo', r0], ['pressKeys', 'ist--demo', ['Enter']]],
        )
      }
    })
  }

  it('real codex trust handler matches a plain-text codex screen end-to-end (regex + response)', async () => {
    const trust = adapterHandlers('@ist/adapters-codex').find((h) => /trust/i.test(String(h.pattern)))!
    const f = fakeBackend('> Do you trust the contents of this directory?\n\n› 1. Yes, continue\n  2. No, quit\n')
    const r = await processStartupPrompts('ist--demo', [{ ...trust, delayAfter: 0 }], { io: startupIO(f.b, 'ist--demo'), ...FAST })
    expect(r.handled).toBe(true)
    expect(f.inputs()).toEqual([['typeText', 'ist--demo', '1'], ['pressKeys', 'ist--demo', ['Enter']]])
  })

  it('the 0.3.0-beta.0 shape { capture, respond } is rejected (TypeError)', async () => {
    const h: StartupPromptHandler = { pattern: /x/, response: '1', description: 'x' }
    await expect(
      processStartupPrompts('s', [h], { io: { capture: async () => '', respond: async () => {} } as any, ...FAST }),
    ).rejects.toThrow(TypeError)
  })
})

let hasTmux = false
try {
  execSync('which tmux', { stdio: 'ignore' })
  hasTmux = true
} catch {
  hasTmux = false
}
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms))

describe.skipIf(!hasTmux)('Linux E2E — real tmux + terminal-backend v1 (namespace "")', () => {
  it('answers a numbered prompt with the legacy string response "1"', async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ist-startupio-'))
    const out = path.join(dir, 'answer')
    const name = `ist--startupio-${process.pid}`
    const script = `printf 'Do you trust the contents of this directory?\\n\\n› 1. Yes, continue\\n  2. No, quit\\n'; read a; printf '%s' "$a" > ${shellQuote(out)}; sleep 5`
    try {
      execSync(`tmux new-session -d -s ${shellQuote(name)} -x 120 -y 30 ${shellQuote(`bash -c ${shellQuote(script)}`)}`)
      const trust = adapterHandlers('@ist/adapters-codex').find((h) => /trust/i.test(String(h.pattern)))!
      const b = await getV1Backend()
      const r = await processStartupPrompts(name, [{ ...trust, delayAfter: 0 }], {
        io: startupIO(b, name),
        maxAttempts: 10,
        checkInterval: 200,
      })
      expect(r.handled).toBe(true)
      for (let i = 0; i < 50 && !fs.existsSync(out); i++) await sleep(100)
      expect(fs.readFileSync(out, 'utf8')).toBe('1')
    } finally {
      await killTestSession(name)
      rmOwnTempDir(dir, 'ist-startupio-')
    }
  }, 30_000)
})
