/**
 * QA MED-6 regression (multi-process): 4 real processes race for the same
 * self-watch lock, many rounds, half of them over a STALE lock (dead owner).
 * At most one — and at least one — may hold it per round. Before the
 * write-temp-then-link + takeover-mutex fix, QA saw 9/40 rounds with two
 * holders (empty-file window during create).
 *
 * Every child stays alive (holding, if it won) for HOLD_MS, and records when
 * it attempted; a round only counts if all attempts happened while every
 * process was still alive (otherwise a late starter legitimately takes over a
 * lock whose holder already exited — that is a takeover, not a double hold).
 */
import { describe, it, expect, beforeAll, afterAll } from 'vitest'
import { spawn } from 'child_process'
import { mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'fs'
import { join } from 'path'
import { tmpdir } from 'os'
import { fileURLToPath } from 'url'

const LOCK_MODULE = fileURLToPath(new URL('../cli/selfWatchLock.ts', import.meta.url))
const PROCS = 4
const ROUNDS = 20
const PARALLEL_ROUNDS = 5
const HOLD_MS = 2500

let root: string
let child: string

beforeAll(() => {
  root = mkdtempSync(join(tmpdir(), 'smon-selfwatch-stress-'))
  child = join(root, 'child.mjs')
  writeFileSync(child, `
const [mod, dir, startAt, outDir] = process.argv.slice(2)
const { createSelfWatchLock } = await import(mod)
const { writeFileSync } = await import('fs')
const lock = createSelfWatchLock('mgr', { dir })
while (Date.now() < Number(startAt)) { /* spin to line everyone up */ }
const at = Date.now()
const held = lock.tryAcquire()
writeFileSync(outDir + '/' + process.pid, JSON.stringify({ held, at }))
setTimeout(() => process.exit(0), ${HOLD_MS}) // stay alive (holding) for the round
`)
})
afterAll(() => rmSync(root, { recursive: true, force: true }))

function run(args: string[]): Promise<number> {
  return new Promise((resolve) => {
    const p = spawn(process.execPath, ['--experimental-strip-types', '--no-warnings', child, ...args], { stdio: 'ignore' })
    p.on('exit', (c) => resolve(c ?? -1))
  })
}

async function round(r: number): Promise<{ holders: number; valid: boolean }> {
  const dir = join(root, `r${r}`, 'lock')
  const out = join(root, `r${r}`, 'out')
  mkdirSync(dir, { recursive: true })
  mkdirSync(out, { recursive: true })
  if (r % 2 === 1) writeFileSync(join(dir, 'mgr.lock'), JSON.stringify({ pid: 2 ** 22 + 7, at: 'stale' })) // dead owner
  const startAt = Date.now() + 800
  const codes = await Promise.all(Array.from({ length: PROCS }, () => run([LOCK_MODULE, dir, String(startAt), out])))
  expect(codes.every((c) => c === 0)).toBe(true)
  const rec = readdirSync(out).map((f) => JSON.parse(readFileSync(join(out, f), 'utf8')) as { held: boolean; at: number })
  const ats = rec.map((x) => x.at)
  // all attempts within the window where every process was alive
  const valid = rec.length === PROCS && Math.max(...ats) - Math.min(...ats) < HOLD_MS - 500
  return { holders: rec.filter((x) => x.held).length, valid }
}

describe('selfWatchLock — multi-process race (QA MED-6)', () => {
  it(`${PROCS} processes × ${ROUNDS} rounds: exactly one holder per round`, async () => {
    const results: { holders: number; valid: boolean }[] = []
    for (let b = 0; b < ROUNDS; b += PARALLEL_ROUNDS) {
      results.push(...(await Promise.all(Array.from({ length: PARALLEL_ROUNDS }, (_, i) => round(b + i)))))
    }
    const valid = results.filter((r) => r.valid)
    expect(valid.length).toBeGreaterThanOrEqual(ROUNDS / 2) // enough rounds were truly simultaneous
    expect(valid.filter((r) => r.holders > 1)).toEqual([]) // never two holders at once
    expect(results.filter((r) => r.holders === 0)).toEqual([]) // someone always gets it
  }, 120_000)
})
