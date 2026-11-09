/**
 * QA fix1 HIGH-2 + LOW (real processes, temp HOME): saveState is atomic (no torn
 * reads under a concurrent writer), listRunningInstances never deletes an
 * unparseable file whose pid is alive, and a reused pid (procStart mismatch) is dead.
 */
import { describe, it, expect, beforeAll, afterAll } from 'vitest'
import { spawn } from 'child_process'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'fs'
import { join } from 'path'
import { tmpdir } from 'os'
import { fileURLToPath } from 'url'

const STATE = fileURLToPath(new URL('../state/index.ts', import.meta.url))
let home: string
let writerJs: string
let readerJs: string
let probeJs: string

beforeAll(() => {
  home = mkdtempSync(join(tmpdir(), 'smon-atomic-'))
  writerJs = join(home, 'writer.mjs')
  readerJs = join(home, 'reader.mjs')
  probeJs = join(home, 'probe.mjs')
  // Writer: rewrites its state (large, so a non-atomic write is observable) until killed.
  writeFileSync(writerJs, `
const [STATE] = process.argv.slice(2)
const st = await import(STATE)
const big = Array.from({ length: 4000 }, (_, i) => 'session-' + i)
process.stdout.write('ready\\n')
for (;;) st.saveState({ sessions: big, notifySession: 'm', interval: 1500 })
`)
  // Reader: hammers readInstanceEntries + listRunningInstances; reports torn reads / deletions.
  writeFileSync(readerJs, `
const [STATE, writerPid, ms] = process.argv.slice(2)
const st = await import(STATE)
const { existsSync } = await import('fs')
const { join } = await import('path')
const { homedir } = await import('os')
const file = join(homedir(), '.ist', 'smon', writerPid + '.json')
let reads = 0, torn = 0, missing = 0, listedMissing = 0
const end = Date.now() + Number(ms)
while (Date.now() < end) {
  for (const e of st.readInstanceEntries()) if (e.pid === Number(writerPid)) { reads++; if (!e.state) torn++ }
  if (!st.listRunningInstances().some((i) => i.pid === Number(writerPid))) listedMissing++
  if (!existsSync(file)) missing++
}
process.stdout.write(JSON.stringify({ reads, torn, missing, listedMissing }))
`)
  // Probe: one listRunningInstances() call; prints listed pids.
  writeFileSync(probeJs, `
const [STATE] = process.argv.slice(2)
const st = await import(STATE)
process.stdout.write(JSON.stringify(st.listRunningInstances().map((i) => i.pid)))
`)
})

afterAll(() => { rmSync(home, { recursive: true, force: true }) })

function run(script: string, args: string[]): { proc: ReturnType<typeof spawn>; out: Promise<string> } {
  const proc = spawn(process.execPath, ['--experimental-strip-types', '--no-warnings', script, STATE, ...args], {
    env: { ...process.env, HOME: home }, stdio: ['ignore', 'pipe', 'pipe'],
  })
  let buf = ''
  proc.stdout!.on('data', (d) => { buf += String(d) })
  const out = new Promise<string>((resolve) => proc.on('exit', () => resolve(buf)))
  return { proc, out }
}

describe('state file atomicity (concurrent writer / readers)', () => {
  it('readers never see a torn state file and never delete a live daemon\'s file', async () => {
    const w = run(writerJs, [])
    await new Promise<void>((resolve) => w.proc.stdout!.once('data', () => resolve()))
    const readers = [run(readerJs, [String(w.proc.pid), '1500']), run(readerJs, [String(w.proc.pid), '1500'])]
    const results = await Promise.all(readers.map((r) => r.out))
    w.proc.kill('SIGKILL')
    await w.out
    for (const raw of results) {
      const r = JSON.parse(raw)
      expect(r.reads).toBeGreaterThan(20)
      expect(r.torn).toBe(0)
      expect(r.missing).toBe(0)
      expect(r.listedMissing).toBe(0)
    }
  }, 30_000)

  it('an unparseable file of a LIVE pid is skipped, not deleted; of a dead pid it is cleaned up', async () => {
    const dir = join(home, '.ist', 'smon')
    mkdirSync(dir, { recursive: true })
    const livePid = process.pid // alive for the probe child
    const deadPid = 2147483000
    writeFileSync(join(dir, `${livePid}.json`), '{"pid": ' + livePid + ', "sess') // torn
    writeFileSync(join(dir, `${deadPid}.json`), '{ broken')
    const listed = JSON.parse(await run(probeJs, []).out)
    expect(listed).not.toContain(livePid)
    expect(existsSync(join(dir, `${livePid}.json`))).toBe(true)
    expect(existsSync(join(dir, `${deadPid}.json`))).toBe(false)
    rmSync(join(dir, `${livePid}.json`))
  })

  it('pid reuse: a live pid whose /proc start differs from the recorded procStart is dead (removed)', async () => {
    if (!existsSync(`/proc/${process.pid}/stat`)) return // no /proc: guard not applicable
    const dir = join(home, '.ist', 'smon')
    mkdirSync(dir, { recursive: true })
    const stat = readFileSync(`/proc/${process.pid}/stat`, 'utf-8')
    const realStart = stat.slice(stat.lastIndexOf(')') + 2).split(' ')[19]
    const base = { pid: process.pid, sessions: [], notifySession: 'm', startedAt: Date.now(), interval: 1500 }
    writeFileSync(join(dir, `${process.pid}.json`), JSON.stringify({ ...base, procStart: realStart }))
    expect(JSON.parse(await run(probeJs, []).out)).toContain(process.pid)
    writeFileSync(join(dir, `${process.pid}.json`), JSON.stringify({ ...base, procStart: '1' }))
    expect(JSON.parse(await run(probeJs, []).out)).not.toContain(process.pid)
    expect(existsSync(join(dir, `${process.pid}.json`))).toBe(false)
  })
})
