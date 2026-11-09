/**
 * Optional @ist/smon-responder wiring: loadStructuredResponder must
 *   (a) build a working responder when the module loads, and
 *   (b) degrade to `undefined` — WITHOUT throwing — when the (optional,
 *       entitlement-gated) module is absent or fails to load, so `smon` boots and
 *       runs even with no responder installed. Downstream, an `undefined`
 *       structuredResponder makes the Approver fail SAFE (rich decisions escalate
 *       to a human), which is covered by smon-approval's own tests.
 */
import { describe, it, expect, vi } from 'vitest'
import { loadStructuredResponder, buildStructuredResponder } from '../cli/watch.js'

describe('loadStructuredResponder — optional @ist/smon-responder', () => {
  it('builds a working responder when the module loads', async () => {
    const respond = vi.fn(async () => ({ ok: true, ops: ['send'] }))
    const getKeymapFor = vi.fn(() => ({ id: 'claude' }))
    const createBasicMessengerDriver = vi.fn(() => ({ id: 'driver' }))

    const sr = await loadStructuredResponder(
      async () => ({ respond, getKeymapFor, createBasicMessengerDriver }) as any
    )

    expect(typeof sr).toBe('function')
    expect(createBasicMessengerDriver).toHaveBeenCalledTimes(1)

    const response = { kind: 'select', index: 2 } as any
    const out = await sr!('worker', response, 'claude')
    expect(getKeymapFor).toHaveBeenCalledWith('claude')
    expect(respond).toHaveBeenCalledWith('worker', response, { id: 'claude' }, { id: 'driver' })
    expect(out).toEqual({ ok: true, ops: ['send'] })
  })

  it('degrades to undefined (no throw) when the module cannot be imported', async () => {
    const sr = await loadStructuredResponder(async () => {
      const e: any = new Error("Cannot find package '@ist/smon-responder'")
      e.code = 'ERR_MODULE_NOT_FOUND'
      throw e
    })
    expect(sr).toBeUndefined()
  })

  it('degrades to undefined when the module loads but driver construction throws', async () => {
    const sr = await loadStructuredResponder(
      async () => ({
        respond: vi.fn(),
        getKeymapFor: vi.fn(),
        createBasicMessengerDriver: () => {
          throw new Error('basic-messenger unavailable')
        },
      }) as any
    )
    expect(sr).toBeUndefined()
  })

  it('buildStructuredResponder composes respond(session, response, keymap, driver)', async () => {
    const respond = vi.fn(async () => ({ ok: true, ops: [] }))
    const getKeymapFor = vi.fn(() => ({ id: 'k' }))
    const driver = { id: 'd' } as any
    const sr = buildStructuredResponder(driver, { respond: respond as any, getKeymapFor: getKeymapFor as any })
    await sr('sess', { kind: 'text', text: 'hi' } as any, 'codex')
    expect(getKeymapFor).toHaveBeenCalledWith('codex')
    expect(respond).toHaveBeenCalledWith('sess', { kind: 'text', text: 'hi' }, { id: 'k' }, driver)
  })
})
