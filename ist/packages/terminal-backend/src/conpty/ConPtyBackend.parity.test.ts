/**
 * ConPtyBackend parity — validates that ConPtyBackend satisfies the ITerminalBackend contract
 * with the SAME semantics TmuxBackend does, exercised against a REAL pty.
 *
 * Runs on WSL Linux node in 'direct' mode (in-process Supervisor + linux node-pty). The Windows
 * node E2E (devkit) re-runs the same shape against ConPTY to confirm the OS-specific edges.
 * This is the OS-agnostic half of the "제대로 E2E" — real pty round-trip, no mocks.
 */
import { describe, it, expect, afterEach } from 'vitest'
import { ConPtyBackend } from './ConPtyBackend.js'
import type { ITerminalBackend } from '../interface.js'

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms))
async function waitFor(fn: () => Promise<boolean>, timeout = 15000): Promise<void> {
  const start = Date.now()
  while (!(await fn())) {
    if (Date.now() - start > timeout) throw new Error('waitFor timeout')
    await sleep(50)
  }
}

// direct mode + linux shell so we can run the OS-agnostic contract on Linux.
function makeBackend(): ConPtyBackend {
  return new ConPtyBackend({ mode: 'direct' })
}

describe('ConPtyBackend parity (direct mode, real linux pty)', () => {
  let b: ConPtyBackend
  afterEach(async () => b?.dispose())

  it('implements the ITerminalBackend shape', () => {
    b = makeBackend()
    const be: ITerminalBackend = b // structural assignment must typecheck
    expect(be.type).toBe('conpty')
    expect(typeof be.hasSession).toBe('function')
    expect(typeof be.capture).toBe('function')
  })

  it('create → hasSession → listSessions → sendKeys → capture → killSession', async () => {
    b = makeBackend()
    const info = await b.createSession('parity1', { command: 'bash', cols: 80, rows: 24 })
    expect(info.name).toBe('ist--parity1') // prefix parity with TmuxBackend default
    expect(info.pid).toBeGreaterThan(0)

    expect(await b.hasSession({ session: 'parity1' })).toBe(true)
    expect(await b.hasSession({ session: 'ist--parity1' })).toBe(true) // idempotent prefix
    const list = await b.listSessions()
    expect(list.map((s) => s.name)).toContain('ist--parity1')

    // getPaneSize (Q8): create-time dims for a supervisor-born session; null for unknown.
    expect(await b.getPaneSize!({ session: 'parity1' })).toEqual({ width: 80, height: 24 })
    expect(await b.getPaneSize!({ session: 'nope' })).toBeNull()

    await b.sendKeys({ session: 'parity1' }, 'echo PARITY_OK_99', { enter: true })
    await waitFor(async () => (await b.capture({ session: 'parity1' })).content.includes('PARITY_OK_99'))
    const cap = await b.capture({ session: 'parity1' })
    expect(cap.content).toContain('PARITY_OK_99')
    expect(cap.lineCount).toBeGreaterThan(0)
    expect(typeof cap.capturedAt).toBe('string')

    await b.killSession({ session: 'parity1' })
    expect(await b.hasSession({ session: 'parity1' })).toBe(false)
    // size cache cleared on kill
    expect(await b.getPaneSize!({ session: 'parity1' })).toBeNull()
  })

  it('capture with ansi:true returns ANSI-preserving content (capture-pane -e parity)', async () => {
    b = makeBackend()
    await b.createSession('parityAnsi', { command: 'bash' })
    await b.sendKeys({ session: 'parityAnsi' }, 'printf "\\033[32mGREENTEXT\\033[0m\\n"', { enter: true })
    await waitFor(async () => (await b.capture({ session: 'parityAnsi' })).content.includes('GREENTEXT'))
    const cap = await b.capture({ session: 'parityAnsi' }, { ansi: true })
    expect(cap.content).toContain('GREENTEXT')
    expect(cap.ansi).toBeDefined()
    expect(cap.ansi!.length).toBeGreaterThan(0)
  })

  it('sendText multiline: newline-normalized lines each reach the app (win32 fidelity fix)', async () => {
    b = makeBackend()
    await b.createSession('mline', { command: 'cat' }) // cat echoes each received line
    // A multiline message — on win32 ConPTY a bare \n would be swallowed (lines collapse);
    // ConPtyBackend.sendText normalizes \n → \r so each line submits. Harmless on linux pty.
    await b.sendText({ session: 'mline' }, 'MLINE_ALPHA\nMLINE_BETA')
    await b.sendKeys({ session: 'mline' }, 'Enter', { asKeyName: true })
    await waitFor(async () => {
      const c = (await b.capture({ session: 'mline' })).content
      return c.includes('MLINE_ALPHA') && c.includes('MLINE_BETA')
    })
    const cap = (await b.capture({ session: 'mline' })).content
    expect(cap).toContain('MLINE_ALPHA')
    expect(cap).toContain('MLINE_BETA')
    await b.killSession({ session: 'mline' })
  })

  // App that echoes raw input visibly (cat -v), optionally enabling bracketed-paste mode first.
  const catApp = (bracketedMode: boolean) => ({
    command: 'bash',
    args: ['-c', `${bracketedMode ? "printf '\\033[?2004h'; " : ''}echo READY; stty raw -echo; exec cat -v`],
    cols: 120,
    rows: 24,
  })
  const ready = async (s: string) => {
    await waitFor(async () => (await b.capture({ session: s })).content.includes('READY'))
    await sleep(150) // let stty raw land
  }

  it('sendText {bracketed} + app mode ON → ONE wrapped paste, newlines inside (paste-buffer -p parity)', async () => {
    b = makeBackend()
    expect(b.supportsFeature('paste-bracketed')).toBe(true)
    await b.createSession('bpOn', catApp(true))
    await ready('bpOn')
    await b.sendText({ session: 'bpOn' }, 'one\ntwo', { bracketed: true })
    await waitFor(async () => (await b.capture({ session: 'bpOn' })).content.includes('[201~'))
    // Same observable bytes as the tmux real test: ^[[200~one^Mtwo^[[201~ (LF → CR inside).
    expect((await b.capture({ session: 'bpOn' })).content).toContain('^[[200~one^Mtwo^[[201~')
    await b.killSession({ session: 'bpOn' })
  })

  it('sendText {bracketed} + app mode OFF → plain write (only brackets when the app asked)', async () => {
    b = makeBackend()
    await b.createSession('bpOff', catApp(false))
    await ready('bpOff')
    await b.sendText({ session: 'bpOff' }, 'plainXY', { bracketed: true })
    await waitFor(async () => (await b.capture({ session: 'bpOff' })).content.includes('plainXY'))
    expect((await b.capture({ session: 'bpOff' })).content).not.toContain('[200~')
    await b.killSession({ session: 'bpOff' })
  })

  it('asKeyName uses the tmux key table; unknown key names throw; literal is verbatim', async () => {
    b = makeBackend()
    expect(b.supportsFeature('send-literal')).toBe(true)
    await b.createSession('keys', catApp(false))
    await ready('keys')
    await b.sendKeys({ session: 'keys' }, 'Down', { asKeyName: true })
    await b.sendKeys({ session: 'keys' }, 'Enter $(x) "q"', { literal: true })
    await b.sendKeys({ session: 'keys' }, 'BTab', { asKeyName: true })
    await waitFor(async () => (await b.capture({ session: 'keys' })).content.includes('^[[Z'))
    expect((await b.capture({ session: 'keys' })).content).toContain('^[[BEnter $(x) "q"^[[Z')
    await expect(b.sendKeys({ session: 'keys' }, 'Dwon', { asKeyName: true })).rejects.toThrow(/unknown key name/)
    await expect(b.sendKeys({ session: 'keys' }, 'x', { literal: true, asKeyName: true })).rejects.toThrow(/mutually exclusive/)
    await b.killSession({ session: 'keys' })
  })

  it('watch() tees live output (stream parity)', async () => {
    b = makeBackend()
    await b.createSession('parityWatch', { command: 'bash' })
    let streamed = ''
    const h = b.watch({ session: 'parityWatch' }, (chunk) => (streamed += chunk))
    await sleep(150) // allow async subscribe
    await b.sendKeys({ session: 'parityWatch' }, 'echo WATCHED_42', { enter: true })
    await waitFor(async () => streamed.includes('WATCHED_42'))
    h.stop()
    expect(streamed).toContain('WATCHED_42')
  })

  it('unsupported surfaces throw (transparent gap parity)', async () => {
    b = makeBackend()
    await expect(b.setEnvironment({ session: 'x' }, { A: 'b' })).rejects.toThrow()
    await expect(b.setOption!({ session: 'x' }, 'mouse', 'on')).rejects.toThrow()
    // New tmux-only surfaces (pane-id / rename-window) have no ConPTY equivalent → throw.
    await expect(b.getPaneId!({ session: 'x' })).rejects.toThrow(/pane-id/)
    await expect(b.getPaneId!()).rejects.toThrow(/pane-id/)
    await expect(b.renameWindow!({ session: 'x' }, 'w')).rejects.toThrow(/rename-window/)
  })

  it('attach-interactive is PROMOTED (Phase 2b): capability true + delegates to the attach bridge', async () => {
    // Inject a fake attach module (data: URL) to prove attachInteractive resolves + calls
    // attach({name, pipePath}) with the prefix-resolved name — without a real console/daemon.
    const calls: Array<{ name: string; pipePath?: string }> = []
    ;(globalThis as Record<string, unknown>).__attachRec = (o: { name: string; pipePath?: string }) =>
      calls.push(o)
    const fixture =
      'data:text/javascript,export const attach = (o) => { globalThis.__attachRec(o); return Promise.resolve("detached"); }'
    b = new ConPtyBackend({ mode: 'daemon', attachModule: fixture, autoStartDaemon: false })
    expect(b.supportsFeature('attach-interactive')).toBe(true)
    await b.attachInteractive!({ session: 'foo' })
    expect(calls).toEqual([{ name: 'ist--foo', pipePath: undefined }])
    delete (globalThis as Record<string, unknown>).__attachRec
  })

  it('attachInteractive forwards a caller title to the attach bridge; unknown opts rejected', async () => {
    const calls: Array<Record<string, unknown>> = []
    ;(globalThis as Record<string, unknown>).__attachRecT = (o: Record<string, unknown>) => calls.push(o)
    const fixture =
      'data:text/javascript,export const attach = (o) => { globalThis.__attachRecT(o); return Promise.resolve("detached"); }'
    b = new ConPtyBackend({ mode: 'daemon', attachModule: fixture, autoStartDaemon: false })
    await b.attachInteractive!({ session: 'foo' }, { title: '✽ foo' })
    expect(calls).toEqual([{ name: 'ist--foo', pipePath: undefined, title: '✽ foo' }])
    await expect(b.attachInteractive!({ session: 'foo' }, { bogus: 1 } as never)).rejects.toThrow(/bogus/)
    delete (globalThis as Record<string, unknown>).__attachRecT
  })

  it('createSession/renameSession accept title (direct mode, real pty): OSC-0 title on the stream', async () => {
    b = makeBackend()
    await b.createSession('ttl1', { command: 'bash', title: '✽ ttl1' })
    let out = ''
    const h = b.watch({ session: 'ttl1' }, (c) => (out += c), { mode: 'raw' })
    await waitFor(async () => out.includes('\x1b]0;✽ ttl1\x07')) // subscribe-time title = caller title
    await b.renameSession!({ session: 'ttl1' }, 'ttl2', undefined, { title: '⬢ ttl2' })
    await waitFor(async () => out.includes('\x1b]0;⬢ ttl2\x07'))
    await expect(b.renameSession!({ session: 'ttl2' }, 'ttl3', undefined, { bogus: 1 } as never)).rejects.toThrow(/bogus/)
    h.stop()
    await b.killSession({ session: 'ttl2' })
  })

  it('renameSession renames the registry key (Phase 2) — has(new)=true, has(old)=false', async () => {
    b = makeBackend()
    expect(b.supportsFeature('rename')).toBe(true)
    await b.createSession('rn1', { command: 'bash' })
    await b.renameSession!({ session: 'rn1' }, 'rn2')
    expect(await b.hasSession({ session: 'rn2' })).toBe(true)
    expect(await b.hasSession({ session: 'rn1' })).toBe(false)
    expect((await b.listSessions()).map((s) => s.name)).toContain('ist--rn2')
    await b.killSession({ session: 'rn2' })
  })

  it('getCurrentSession reads the backend-stamped IST_SESSION_NAME marker', async () => {
    b = makeBackend()
    const prev = process.env.IST_SESSION_NAME
    try {
      delete process.env.IST_SESSION_NAME
      expect(await b.getCurrentSession()).toBeNull()
      process.env.IST_SESSION_NAME = 'ist--whoami'
      expect(await b.getCurrentSession()).toBe('ist--whoami')
    } finally {
      if (prev === undefined) delete process.env.IST_SESSION_NAME
      else process.env.IST_SESSION_NAME = prev
    }
  })
})
