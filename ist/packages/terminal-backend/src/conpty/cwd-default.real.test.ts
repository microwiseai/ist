/**
 * Real-pty regression for the cwd default (Surface bug, 2026-11-03): a session created WITHOUT an
 * explicit cwd must start in the CLIENT's cwd at create time — tmux semantics. Before the fix no cwd
 * went on the wire, so the supervisor daemon spawned every session in ITS OWN cwd (on win32 the
 * router's cwd = the workspace of whichever session started the router first).
 *
 * DAEMON mode on purpose: the supervisor runs in a separate, auto-spawned process whose cwd is this
 * package dir, so stubbing the client's process.cwd() cannot leak into node-pty's own fallback
 * (direct mode would pass even without the fix). process.chdir() is unavailable in vitest workers;
 * the stub is exactly what both backends read for the default.
 */
import { afterEach, describe, expect, it, vi } from 'vitest'
import { mkdtempSync, realpathSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { ConPtyBackend } from './ConPtyBackend.js'
import { ConPtyCore } from '../v1/conpty/ConPtyCore.js'

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms))
async function waitFor(fn: () => Promise<boolean>, timeout = 15000): Promise<void> {
  const start = Date.now()
  while (!(await fn())) {
    if (Date.now() - start > timeout) throw new Error('waitFor timeout')
    await sleep(100)
  }
}

const dirs: string[] = []
function tempDir(tag: string): string {
  const d = realpathSync(mkdtempSync(join(tmpdir(), `tb-cwd-${tag}-`)))
  dirs.push(d)
  return d
}

describe.skipIf(process.platform === 'win32')('cwd default = client cwd (real daemon + pty)', () => {
  const cleanups: Array<() => Promise<unknown>> = []
  afterEach(async () => {
    vi.restoreAllMocks()
    for (const c of cleanups.splice(0)) await c().catch(() => {})
    for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true })
  })

  it('v1 ConPtyCore: two sessions created from different cwds each spawn in their own', async () => {
    const [sock, a, b] = [tempDir('sock'), tempDir('a'), tempDir('b')]
    const core = new ConPtyCore({ pipePath: join(sock, 'sup.sock'), namespace: 'tbcwd' })
    cleanups.push(() => core.shutdownSupervisor({ scope: 'all' }))
    const spy = vi.spyOn(process, 'cwd')
    spy.mockReturnValue(a)
    await core.createSession('cwd1', { argv: ['bash', '-c', 'pwd; sleep 30'] })
    spy.mockReturnValue(b)
    await core.createSession('cwd2', { argv: ['bash', '-c', 'pwd; sleep 30'] })
    spy.mockRestore()
    await waitFor(async () => (await core.capture('cwd1')).text.includes(a))
    await waitFor(async () => (await core.capture('cwd2')).text.includes(b))
    expect((await core.capture('cwd1')).text).not.toContain(b)
  })

  it('legacy ConPtyBackend: same rule', async () => {
    const [sock, a, b] = [tempDir('lsock'), tempDir('la'), tempDir('lb')]
    const be = new ConPtyBackend({ pipePath: join(sock, 'sup.sock') })
    // The legacy class has no shutdown op: kill the sessions, then stop its daemon through a v1
    // client on the same pipe.
    cleanups.push(async () => {
      for (const n of ['lcwd1', 'lcwd2']) await be.killSession({ session: n }).catch(() => {})
      await be.dispose()
      await new ConPtyCore({ pipePath: join(sock, 'sup.sock') }).shutdownSupervisor({ scope: 'all' })
    })
    const spy = vi.spyOn(process, 'cwd')
    spy.mockReturnValue(a)
    await be.createSession('lcwd1', { command: 'bash', args: ['-c', 'pwd; sleep 30'] })
    spy.mockReturnValue(b)
    await be.createSession('lcwd2', { command: 'bash', args: ['-c', 'pwd; sleep 30'] })
    spy.mockRestore()
    await waitFor(async () => (await be.capture({ session: 'lcwd1' })).content.includes(a))
    await waitFor(async () => (await be.capture({ session: 'lcwd2' })).content.includes(b))
  })
})
