/**
 * OS-agnostic core integration tests — run on WSL LINUX node with REAL node-pty (forkpty).
 * Validates the engine logic (registry, capture via xterm grid, list/has/kill orchestration)
 * fast, without Windows interop. ConPTY-specific edges are covered by the Windows E2E.
 */
import { describe, it, expect, afterEach } from 'vitest'
import { createRequire } from 'node:module'
import { Supervisor } from './Supervisor.js'
import type { IPtyModule } from './pty-types.js'

const require = createRequire(import.meta.url)
const nodePty = require('node-pty') as IPtyModule

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms))
async function waitFor(fn: () => boolean, timeout = 4000, step = 50): Promise<void> {
  const start = Date.now()
  while (!fn()) {
    if (Date.now() - start > timeout) throw new Error('waitFor timeout')
    await sleep(step)
  }
}

describe('Supervisor (real linux pty)', () => {
  let sup: Supervisor
  afterEach(() => sup?.shutdown())

  it('create → send → capture → has → list → kill round-trip', async () => {
    sup = new Supervisor({ ptyModule: nodePty, platform: 'linux', defaultShell: 'bash' })
    const meta = sup.create('ist--rt', { command: 'bash', cols: 80, rows: 24 })
    expect(meta.pid).toBeGreaterThan(0)
    expect(sup.has('ist--rt')).toBe(true)
    expect(sup.list().map((s) => s.name)).toContain('ist--rt')

    // send a marker command
    sup.send('ist--rt', 'echo SUPERVISOR_MARKER_42', { enter: true })
    await waitFor(() => sup.capture('ist--rt').content.includes('SUPERVISOR_MARKER_42'))
    const cap = sup.capture('ist--rt')
    expect(cap.content).toContain('SUPERVISOR_MARKER_42')
    expect(cap.lineCount).toBeGreaterThan(0)

    sup.kill('ist--rt')
    expect(sup.has('ist--rt')).toBe(false)
    expect(sup.list()).toHaveLength(0)
  })

  it('multiple sessions are isolated', async () => {
    sup = new Supervisor({ ptyModule: nodePty, platform: 'linux' })
    sup.create('ist--a', { command: 'bash' })
    sup.create('ist--b', { command: 'bash' })
    sup.send('ist--a', 'echo AAA_ONLY', { enter: true })
    sup.send('ist--b', 'echo BBB_ONLY', { enter: true })
    await waitFor(() => sup.capture('ist--a').content.includes('AAA_ONLY'))
    await waitFor(() => sup.capture('ist--b').content.includes('BBB_ONLY'))
    expect(sup.capture('ist--a').content).not.toContain('BBB_ONLY')
    expect(sup.capture('ist--b').content).not.toContain('AAA_ONLY')
  })

  it('rename moves the registry key; ops address the new name (Phase 2)', async () => {
    sup = new Supervisor({ ptyModule: nodePty, platform: 'linux', defaultShell: 'bash' })
    sup.create('ist--rn', { command: 'bash' })
    sup.rename('ist--rn', 'ist--rn2')
    expect(sup.has('ist--rn')).toBe(false)
    expect(sup.has('ist--rn2')).toBe(true)
    expect(sup.list().map((s) => s.name)).toContain('ist--rn2')
    // still drivable under the new name
    sup.send('ist--rn2', 'echo RENAMED_STILL_LIVE', { enter: true })
    await waitFor(() => sup.capture('ist--rn2').content.includes('RENAMED_STILL_LIVE'))
    expect(() => sup.rename('ist--nope', 'x')).toThrow(/not found/)
    sup.kill('ist--rn2')
  })

  it('duplicate create throws, missing session throws', () => {
    sup = new Supervisor({ ptyModule: nodePty, platform: 'linux' })
    sup.create('ist--dup', { command: 'bash' })
    expect(() => sup.create('ist--dup', { command: 'bash' })).toThrow(/already exists/)
    expect(() => sup.capture('ist--nope')).toThrow(/not found/)
    expect(() => sup.kill('ist--nope')).toThrow(/not found/)
  })

  it('capture reconstructs a 2D grid (cursor addressing / overwrite / spinner) — R1', async () => {
    sup = new Supervisor({ ptyModule: nodePty, platform: 'linux' })
    // deterministic cursor-addressed output via node -e emitting raw ANSI.
    const script = [
      'const w=s=>process.stdout.write(s);const E="\\x1b";',
      'w(E+"[2J"+E+"[H");',
      'w("HEADER\\r\\nrow2-original\\r\\nrow3\\r\\n");',
      'w(E+"[2;1H"+E+"[32mrow2-OVERWRITTEN"+E+"[0m");',
      'w(E+"[4;1H");["10%","45%","done"].forEach(f=>w("progress: "+f+"\\r"));',
      'w(E+"[6;5H"+E+"[1;31mRED@6,5"+E+"[0m");',
      'w(E+"[10;1HEND-MARKER\\n");',
      'setTimeout(()=>process.exit(0),50);',
    ].join('')
    sup.create('ist--grid', { command: 'node', args: ['-e', script], cols: 80, rows: 24 })
    await waitFor(() => sup.capture('ist--grid').content.includes('END-MARKER'))
    const flat = sup.capture('ist--grid').content
    expect(flat).toContain('row2-OVERWRITTEN')
    expect(flat).not.toContain('row2-original') // overwrite honored
    expect(flat).toContain('progress: done')
    expect(flat).not.toContain('10%') // spinner collapsed
    expect(flat).toContain('RED@6,5') // absolute cursor placement
    expect(flat).toContain('END-MARKER')

    // ANSI capture (capture-pane -e equivalent) preserves styling.
    const ansiCap = sup.capture('ist--grid', { ansi: true })
    expect(ansiCap.ansi).toBeDefined()
    expect(ansiCap.ansi!.length).toBeGreaterThan(0)
  })

  it('stream subscribe tees pty output (pipe-pane equivalent)', async () => {
    sup = new Supervisor({ ptyModule: nodePty, platform: 'linux' })
    sup.create('ist--stream', { command: 'bash' })
    let streamed = ''
    const off = sup.subscribe('ist--stream', (chunk) => (streamed += chunk))
    sup.send('ist--stream', 'echo STREAMED_LINE', { enter: true })
    await waitFor(() => streamed.includes('STREAMED_LINE'))
    off()
    expect(streamed).toContain('STREAMED_LINE')
  })

  it('setEnvironment (live) throws transparently (R6)', () => {
    sup = new Supervisor({ ptyModule: nodePty, platform: 'linux' })
    sup.create('ist--env', { command: 'bash' })
    expect(() => sup.setEnvironment('ist--env', { FOO: 'bar' })).toThrow(/live env injection/)
  })

  it('create with an EMPTY command spawns the default shell (HIGH fix)', async () => {
    // The daemon pipe-client sends `command ?? ''` → empty string. `??` would have passed '' to
    // pty.spawn('') and failed; `||` now falls back to the default shell (tmux-like semantics).
    sup = new Supervisor({ ptyModule: nodePty, platform: 'linux', defaultShell: 'bash' })
    const meta = sup.create('ist--emptycmd', { command: '' })
    expect(meta.pid).toBeGreaterThan(0)
    expect(sup.has('ist--emptycmd')).toBe(true)
    sup.send('ist--emptycmd', 'echo DEFAULT_SHELL_OK', { enter: true })
    await waitFor(() => sup.capture('ist--emptycmd').content.includes('DEFAULT_SHELL_OK'))
    expect(sup.capture('ist--emptycmd').content).toContain('DEFAULT_SHELL_OK')
  })

  it('resize updates pty + screen geometry and keeps capture working (MEDIUM: minimal support)', async () => {
    sup = new Supervisor({ ptyModule: nodePty, platform: 'linux', defaultShell: 'bash' })
    sup.create('ist--resize', { command: 'bash', cols: 80, rows: 24 })
    expect(() => sup.resize('ist--resize', 120, 40)).not.toThrow()
    expect(sup.list().find((s) => s.name === 'ist--resize')?.cols).toBe(120)
    // capture still functions after a resize
    sup.send('ist--resize', 'echo RESIZED_OK', { enter: true })
    await waitFor(() => sup.capture('ist--resize').content.includes('RESIZED_OK'))
    expect(sup.capture('ist--resize').content).toContain('RESIZED_OK')
    expect(() => sup.resize('ist--nope', 80, 24)).toThrow(/not found/) // missing session guarded
  })

  it('onExit returns a working disposer — disposed callback does NOT fire (HIGH fix)', async () => {
    sup = new Supervisor({ ptyModule: nodePty, platform: 'linux', defaultShell: 'bash' })
    sup.create('ist--exitcb', { command: 'bash' })
    let disposed = 0
    let kept = 0
    const off = sup.onExit('ist--exitcb', () => { disposed++ })
    sup.onExit('ist--exitcb', () => { kept++ })
    expect(typeof off).toBe('function')
    off() // unsubscribe the first callback only
    sup.kill('ist--exitcb') // pty dies → pty.onExit fires the surviving onExitCbs
    await waitFor(() => kept > 0, 4000)
    expect(kept).toBe(1) // non-disposed callback fired on exit
    expect(disposed).toBe(0) // disposed callback did NOT fire (no leak)
  })
})
