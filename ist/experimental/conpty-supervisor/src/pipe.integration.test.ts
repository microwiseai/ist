/**
 * Pipe IPC integration — PipeServer + PipeClient over a unix socket (Linux). The transport is
 * OS-agnostic (same net API drives Windows named pipes), so this validates the full daemon
 * wire protocol (create/send/capture/has/list/kill/subscribe) without Windows interop.
 */
import { describe, it, expect, afterEach } from 'vitest'
import { createRequire } from 'node:module'
import os from 'node:os'
import path from 'node:path'
import { Supervisor } from './Supervisor.js'
import { PipeServer } from './pipe-server.js'
import { PipeClient } from './pipe-client.js'
import type { IPtyModule } from './pty-types.js'

const require = createRequire(import.meta.url)
const nodePty = require('node-pty') as IPtyModule

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms))
async function waitFor(fn: () => Promise<boolean>, timeout = 4000): Promise<void> {
  const start = Date.now()
  while (!(await fn())) {
    if (Date.now() - start > timeout) throw new Error('waitFor timeout')
    await sleep(50)
  }
}

function sockPath(): string {
  return path.join(os.tmpdir(), `ist-sup-test-${process.pid}-${Math.random().toString(36).slice(2)}.sock`)
}

describe('Pipe IPC (unix socket / OS-agnostic transport)', () => {
  let server: PipeServer
  let client: PipeClient
  afterEach(async () => {
    client?.close()
    await server?.close()
  })

  it('sendText{bracketed} + asKeyName over the wire reach a real pty app (cat -v)', async () => {
    const sup = new Supervisor({ ptyModule: nodePty, platform: 'linux', defaultShell: 'bash' })
    server = new PipeServer({ path: sockPath(), supervisor: sup })
    await server.listen()
    client = new PipeClient({ path: server.path })
    await client.connect()

    // The app turns bracketed-paste mode on (DECSET 2004), then echoes raw input visibly.
    await client.create('ist--paste', {
      command: 'bash',
      args: ['-c', "printf '\\033[?2004hREADY\\n'; stty raw -echo; exec cat -v"],
      cols: 120,
      rows: 24,
    })
    await waitFor(async () => (await client.capture('ist--paste')).content.includes('READY'))
    await sleep(100) // let stty raw land before input

    await client.sendText('ist--paste', 'one\rtwo', { bracketed: true })
    await client.send('ist--paste', 'Down', { asKeyName: true })
    await waitFor(async () => (await client.capture('ist--paste')).content.includes('^[[B'))
    const screen = (await client.capture('ist--paste')).content
    // ONE paste, wrapped: the embedded CR is inside the brackets (cat -v renders CR as ^M).
    expect(screen).toContain('^[[200~one^Mtwo^[[201~^[[B')

    // Unknown key name → the request is rejected (nothing typed).
    await expect(client.send('ist--paste', 'Dwon', { asKeyName: true })).rejects.toThrow(/unknown key name/)
    await client.kill('ist--paste')
    sup.shutdown()
  })

  it('full protocol round-trip over the pipe', async () => {
    const sup = new Supervisor({ ptyModule: nodePty, platform: 'linux', defaultShell: 'bash' })
    server = new PipeServer({ path: sockPath(), supervisor: sup })
    await server.listen()
    client = new PipeClient({ path: server.path })
    await client.connect()

    expect(await client.ping()).toBe('pong')

    const { pid } = await client.create('ist--wire', { command: 'bash', cols: 80, rows: 24 })
    expect(pid).toBeGreaterThan(0)
    expect(await client.has('ist--wire')).toBe(true)
    expect((await client.list()).map((s) => s.name)).toContain('ist--wire')

    await client.send('ist--wire', 'echo WIRE_MARKER_7', { enter: true })
    await waitFor(async () => (await client.capture('ist--wire')).content.includes('WIRE_MARKER_7'))
    const cap = await client.capture('ist--wire')
    expect(cap.content).toContain('WIRE_MARKER_7')

    await client.kill('ist--wire')
    expect(await client.has('ist--wire')).toBe(false)
  })

  it('stream subscription pushes data over the pipe', async () => {
    const sup = new Supervisor({ ptyModule: nodePty, platform: 'linux', defaultShell: 'bash' })
    server = new PipeServer({ path: sockPath(), supervisor: sup })
    await server.listen()
    client = new PipeClient({ path: server.path })
    await client.connect()

    await client.create('ist--wstream', { command: 'bash' })
    let streamed = ''
    await client.subscribe('ist--wstream', (chunk) => (streamed += chunk))
    await client.send('ist--wstream', 'echo PIPE_STREAMED', { enter: true })
    await waitFor(async () => streamed.includes('PIPE_STREAMED'))
    expect(streamed).toContain('PIPE_STREAMED')
  })

  it('errors surface as protocol error responses', async () => {
    const sup = new Supervisor({ ptyModule: nodePty, platform: 'linux' })
    server = new PipeServer({ path: sockPath(), supervisor: sup })
    await server.listen()
    client = new PipeClient({ path: server.path })
    await client.connect()
    await expect(client.capture('ist--ghost')).rejects.toThrow(/not found/)
  })

  it('server close() is idempotent — double close does not throw (MEDIUM fix)', async () => {
    const sup = new Supervisor({ ptyModule: nodePty, platform: 'linux' })
    server = new PipeServer({ path: sockPath(), supervisor: sup })
    await server.listen()
    client = new PipeClient({ path: server.path })
    await client.connect()
    // The 'shutdown' op already triggers `void this.close()` server-side; an explicit close()
    // (plus the afterEach close) must not re-shutdown / close-an-already-closed-server → throw.
    await server.close()
    await expect(server.close()).resolves.toBeUndefined()
    // client double-close is likewise safe (socket nulled after destroy)
    client.close()
    expect(() => client.close()).not.toThrow()
  })
})
