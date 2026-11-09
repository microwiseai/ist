/**
 * msg-mgr 11/04: a failed daemon connect must not be cached on the instance — a supervisor that
 * comes up later is found by the next call. `isDaemonUnreachable` is the public "no daemon" test.
 */
import { describe, it, expect, afterAll } from 'vitest'
import { mkdtempSync, rmSync, writeFileSync } from 'fs'
import { tmpdir } from 'os'
import { join } from 'path'
import { pathToFileURL } from 'url'
import { ConPtyBackend, isDaemonUnreachable } from './ConPtyBackend.js'
import { TerminalCommandError } from '../interface.js'
import { ServerUnavailableError } from '../v1/errors.js'

const dir = mkdtempSync(join(tmpdir(), 'tb-reconnect-'))
afterAll(() => rmSync(dir, { recursive: true, force: true }))

/** Fake supervisor module: PipeClient.connect fails while globalThis.__tbDaemonUp is false. */
const modFile = join(dir, 'fake-supervisor.mjs')
writeFileSync(
  modFile,
  `
export class PipeClient {
  async connect() {
    globalThis.__tbDials = (globalThis.__tbDials ?? 0) + 1
    if (!globalThis.__tbDaemonUp) throw new Error('connect ENOENT fake pipe')
  }
  async list() { return [{ name: 'ist--up', pid: 7 }] }
  async has(n) { return n === 'ist--up' }
  close() {}
}
export class Supervisor {}
`,
)
const spec = pathToFileURL(modFile).href
const g = globalThis as unknown as { __tbDaemonUp?: boolean; __tbDials?: number }

describe('ConPtyBackend connect failure is not cached', () => {
  it('fails while no daemon, then finds a daemon started later on the same instance', async () => {
    g.__tbDaemonUp = false
    g.__tbDials = 0
    const b = new ConPtyBackend({ supervisorModule: spec, autoStartDaemon: false })
    let first: unknown
    await b.listSessions().catch((e) => (first = e))
    expect(isDaemonUnreachable(first)).toBe(true)
    // throwOnError wraps it in a TerminalCommandError — still classified as unreachable.
    let wrapped: unknown
    await b.listSessions({ throwOnError: true }).catch((e) => (wrapped = e))
    expect(wrapped).toBeInstanceOf(TerminalCommandError)
    expect(isDaemonUnreachable(wrapped)).toBe(true)
    expect(g.__tbDials).toBe(2) // second call dialled again (not the cached rejection)

    g.__tbDaemonUp = true
    expect(await b.listSessions()).toEqual([{ id: 'ist--up', name: 'ist--up', isActive: true, pid: 7 }])
    expect(await b.isAvailable()).toBe(process.platform === 'win32')
    await b.dispose()
  })

  it('isDaemonUnreachable: v1 ServerUnavailableError yes; other errors / non-errors no', () => {
    expect(isDaemonUnreachable(new ServerUnavailableError('conpty', 'daemon not reachable'))).toBe(true)
    expect(isDaemonUnreachable(new Error('ConPTY daemon did not become reachable after spawn: x'))).toBe(true)
    expect(isDaemonUnreachable(new Error('session not found: a'))).toBe(false)
    expect(isDaemonUnreachable(undefined)).toBe(false)
    expect(isDaemonUnreachable(null)).toBe(false)
    expect(isDaemonUnreachable('ConPTY daemon not reachable')).toBe(true)
  })

  it('isDaemonUnreachable: a lost connection to a live daemon (v1 ConnectionLostError) is NOT unreachable', () => {
    // Same shape as ConPtyCore's (unexported) ConnectionLostError: a ServerUnavailableError subclass.
    class ConnectionLostError extends ServerUnavailableError {}
    const lost = new ConnectionLostError('conpty', 'connection to supervisor lost: EPIPE')
    expect(lost.code).toBe('ServerUnavailable')
    expect(isDaemonUnreachable(lost)).toBe(false)
    // …also once wrapped (legacy typedError keeps message + code).
    expect(isDaemonUnreachable(new TerminalCommandError('conpty', [], lost.message, '', 'ServerUnavailable'))).toBe(false)
  })
})
