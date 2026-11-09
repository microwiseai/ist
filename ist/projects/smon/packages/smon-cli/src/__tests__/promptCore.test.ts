import { describe, it, expect, beforeEach } from 'vitest'
import { loadPromptCore, resetPromptCoreWarning } from '../cli/promptCore.js'

describe('loadPromptCore — old @ist/smon-core must not break smon', () => {
  beforeEach(() => resetPromptCoreWarning())

  it('returns the API when all exports exist', async () => {
    const f = () => {}
    const mod = { PromptCapturer: f, PromptCollector: f, readPromptRecords: f, aggregatePromptStats: f, defaultPromptCaptureDir: f }
    expect(await loadPromptCore(async () => mod, () => {})).toBe(mod)
  })

  it('old core (missing exports) → null with ONE warning', async () => {
    const warns: string[] = []
    const old = { SessionMonitor: class {}, Notifier: class {} }
    expect(await loadPromptCore(async () => old, (m) => warns.push(m))).toBeNull()
    expect(await loadPromptCore(async () => old, (m) => warns.push(m))).toBeNull()
    expect(warns).toHaveLength(1)
    expect(warns[0]).toMatch(/lacks prompt capture/)
  })

  it('import failure → null, never throws', async () => {
    const warns: string[] = []
    expect(await loadPromptCore(async () => { throw new Error('nope') }, (m) => warns.push(m))).toBeNull()
    expect(warns).toHaveLength(1)
  })
})
