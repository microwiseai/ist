/**
 * Real PROCESSES (0.5): dist/router-daemon.js spawns dist/daemon.js hosts (host mode). Proves on
 * Linux what the Surface saw broken on win32:
 *   - session exit → host process exits, router drops it (E1/E3), name reusable;
 *   - kill → host process gone (E5); shutdown{scope:'all'} → router + every host gone.
 * Requires a build (`npm run build`); skipped when dist/ is missing.
 */
import { describe, it, expect, afterEach } from 'vitest'
import { spawn, type ChildProcess } from 'node:child_process'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { PipeClient } from './pipe-client.js'
import type { RegistryEntry } from './SessionRegistry.js'

const DIST = fileURLToPath(new URL('../dist/router-daemon.js', import.meta.url))
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms))
async function waitFor(fn: () => boolean | Promise<boolean>, timeout = 8000): Promise<void> {
  const start = Date.now()
  while (!(await fn())) {
    if (Date.now() - start > timeout) throw new Error('waitFor timeout')
    await sleep(50)
  }
}
const alive = (pid: number) => {
  try {
    process.kill(pid, 0)
    return true
  } catch {
    return false
  }
}

describe.skipIf(!fs.existsSync(DIST))('router-daemon + host processes (0.5 session end)', () => {
  let router: ChildProcess | undefined
  let dir = ''
  const hostPids = new Set<number>()
  afterEach(() => {
    for (const p of hostPids) if (alive(p)) process.kill(p, 'SIGKILL')
    hostPids.clear()
    if (router?.pid && alive(router.pid)) router.kill('SIGKILL')
    if (dir) fs.rmSync(dir, { recursive: true, force: true })
    dir = ''
  })

  async function boot(extraEnv: Record<string, string> = {}): Promise<{ cl: PipeClient; reg: () => RegistryEntry[] }> {
    dir ||= fs.mkdtempSync(path.join(os.tmpdir(), 'ist-dp-'))
    const control = path.join(dir, 'ctl.sock')
    const registry = path.join(dir, 'sessions.json')
    router = spawn(process.execPath, [DIST], {
      env: { ...process.env, IST_SUPERVISOR_PIPE: control, IST_SUPERVISOR_REGISTRY: registry, IST_SUPERVISOR_IDLE_MIN: '0', ...extraEnv },
      stdio: 'ignore',
    })
    await waitFor(() => fs.existsSync(control))
    const cl = new PipeClient({ path: control })
    await waitFor(async () => cl.connect().then(() => true, () => false))
    const reg = () => {
      try {
        return JSON.parse(fs.readFileSync(registry, 'utf8')) as RegistryEntry[]
      } catch {
        return []
      }
    }
    return { cl, reg }
  }

  it('exit → host exits, router drops the session, name reusable; kill → host gone', async () => {
    const { cl, reg } = await boot()
    await cl.create('ist--x', { command: 'bash', args: ['-c', 'sleep 0.5; exit 4'] })
    const h1 = reg()[0].hostPid
    hostPids.add(h1)
    expect(reg()[0].pipe).toContain('ctl-sess-ist--x-')
    expect(await cl.has('ist--x')).toBe(true)
    await waitFor(async () => !(await cl.has('ist--x')))
    await waitFor(() => !alive(h1))
    await expect(cl.capture('ist--x')).rejects.toMatchObject({ code: 'SessionNotFoundError' })
    await cl.create('ist--x', { command: 'bash', args: ['-c', 'sleep 30'] })
    const h2 = reg()[0].hostPid
    hostPids.add(h2)
    expect(h2).not.toBe(h1)
    await cl.kill('ist--x')
    await waitFor(() => !alive(h2))
    cl.close()
  })

  it("shutdown{scope:'all'} → router and every host process end", async () => {
    const { cl, reg } = await boot()
    await cl.create('ist--a', { command: 'bash', args: ['-c', 'sleep 30'] })
    await cl.create('ist--b', { command: 'bash', args: ['-c', 'sleep 30'] })
    const pids = reg().map((e) => e.hostPid)
    pids.forEach((p) => hostPids.add(p))
    expect(pids.every(alive)).toBe(true)
    const r = await cl.shutdown({ scope: 'all' })
    expect(r?.killed?.sort()).toEqual(['ist--a', 'ist--b'])
    await waitFor(() => pids.every((p) => !alive(p)))
    await waitFor(() => !alive(router!.pid!))
    cl.close()
  })

  it('NODE_OPTIONS of the starter (VS Code js-debug bootloader) is not inherited by hosts', async () => {
    dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ist-dp-'))
    const boot1 = path.join(dir, 'bootloader.cjs')
    fs.writeFileSync(boot1, '')
    const { cl, reg } = await boot({ NODE_OPTIONS: `--require ${boot1}`, VSCODE_INSPECTOR_OPTIONS: 'x' })
    fs.rmSync(boot1) // VS Code removed its bootloader: a host inheriting NODE_OPTIONS would die at start
    await cl.create('ist--vs', { command: 'bash', args: ['-c', 'echo "N=[$NODE_OPTIONS]"; sleep 30'], env: { PATH: process.env.PATH ?? '', NODE_OPTIONS: '--keep-me' } })
    hostPids.add(reg()[0].hostPid)
    // ...and the session env is exactly what the client sent (NODE_OPTIONS kept there)
    await waitFor(async () => (await cl.capture('ist--vs')).content.includes('N=[--keep-me]'))
    await cl.shutdown({ scope: 'all' })
    cl.close()
  })
})
