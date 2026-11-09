import { describe, it, expect } from 'vitest'
import { mkdtempSync, writeFileSync, rmSync } from 'fs'
import { join } from 'path'
import { tmpdir } from 'os'
import {
  resolvePromptCaptureEnabled,
  parseEnabledValue,
  checkConfigFile,
  buildPromptEnricher,
} from '../cli/promptCaptureWiring.js'

describe('resolvePromptCaptureEnabled — CLI > config > default', () => {
  it.each([
    [undefined, {}, true],
    [true, {}, true],
    [false, {}, false],
    [false, { promptCapture: { enabled: true } }, false],
    [true, { promptCapture: { enabled: false } }, true], // --prompt-capture beats config
    [undefined, { promptCapture: { enabled: false } }, false],
    [undefined, { promptCapture: { enabled: 'false' } }, false],
    [undefined, { promptCapture: { enabled: ' TRUE ' } }, true],
    [undefined, { promptCapture: {} }, true],
  ])('flag=%s config=%j → %s', (flag, cfg, want) => {
    expect(resolvePromptCaptureEnabled(flag, cfg as any)).toBe(want)
  })

  it('invalid values warn and fall back to on', () => {
    const w: string[] = []
    expect(resolvePromptCaptureEnabled(undefined, { promptCapture: { enabled: 'yes' } } as any, (m) => w.push(m))).toBe(true)
    expect(resolvePromptCaptureEnabled(undefined, { promptCapture: 'off' } as any, (m) => w.push(m))).toBe(true)
    expect(w).toHaveLength(2)
    expect(parseEnabledValue(0, (m) => w.push(m))).toBeUndefined()
    expect(w).toHaveLength(3)
  })
})

describe('checkConfigFile', () => {
  it('warns on broken JSON, silent on valid / missing', () => {
    const d = mkdtempSync(join(tmpdir(), 'smon-cfg-'))
    try {
      const f = join(d, 'config.json')
      expect(checkConfigFile(f)).toBeNull()
      writeFileSync(f, '{"promptCapture": {"enabled": false}')
      expect(checkConfigFile(f)).toMatch(/not valid JSON/)
      writeFileSync(f, '{"promptCapture": {"enabled": false}}')
      expect(checkConfigFile(f)).toBeNull()
    } finally {
      rmSync(d, { recursive: true, force: true })
    }
  })
})

describe('buildPromptEnricher (async, cached)', () => {
  it('collects cliType/profile/request', async () => {
    const e = buildPromptEnricher({
      resolveMeta: async () => ({ cliType: 'codex', profile: 'tda-worker' }),
      resolveRequest: (_s, cli) => ({ type: cli === 'codex' ? 'bash' : 'x', target: 'git status' }),
    })
    expect(await e('w', 'scr')).toEqual({ cliType: 'codex', profile: 'tda-worker', requestType: 'bash', target: 'git status' })
  })

  it('caches session metadata for the TTL, refreshes after', async () => {
    let calls = 0
    let t = 0
    const e = buildPromptEnricher({ resolveMeta: async () => ({ cliType: `c${++calls}` }), ttlMs: 60_000, now: () => t })
    expect((await e('w', 's')).cliType).toBe('c1')
    t = 59_000
    expect((await e('w', 's')).cliType).toBe('c1')
    expect(calls).toBe(1)
    t = 61_000
    expect((await e('w', 's')).cliType).toBe('c2')
  })

  it('each resolver failure only drops its field', async () => {
    const e = buildPromptEnricher({
      resolveMeta: async () => { throw new Error('x') },
      resolveRequest: () => { throw new Error('y') },
    })
    expect(await e('w', 'scr')).toEqual({ cliType: undefined, profile: undefined, requestType: undefined, target: undefined })
  })

  it("'unknown' request type is not recorded", async () => {
    const e = buildPromptEnricher({ resolveMeta: async () => ({}), resolveRequest: () => ({ type: 'unknown' }) })
    expect((await e('w', 'scr')).requestType).toBeUndefined()
  })
})

import { resolvePromptCaptureRawTail } from '../cli/promptCaptureWiring.js'
describe('resolvePromptCaptureRawTail', () => {
  it.each([
    [{}, false],
    [{ promptCapture: { rawTail: true } }, true],
    [{ promptCapture: { rawTail: 'true' } }, true],
    [{ promptCapture: { rawTail: 'FALSE' } }, false],
  ])('%j → %s', (cfg, want) => expect(resolvePromptCaptureRawTail(cfg as any)).toBe(want))
  it('invalid → false + warning', () => {
    const w: string[] = []
    expect(resolvePromptCaptureRawTail({ promptCapture: { rawTail: 1 } } as any, (m) => w.push(m))).toBe(false)
    expect(w).toHaveLength(1)
  })
})
