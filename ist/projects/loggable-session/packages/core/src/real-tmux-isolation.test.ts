/**
 * Static guard (README "real-tmux 시험 주의"): every test file that runs against REAL tmux
 * (detected by its `hasTmux` gate or a direct execSync/execFileSync of tmux) must isolate itself:
 * isolateTmux() from test-support, or remove TMUX from the env (`delete process.env.TMUX`)
 * together with an existing mkdtemp TMUX_TMPDIR. A real-server test fails here.
 * Runtime counterpart: a read-only watcher on the real server during a full run (see report).
 */
import { describe, it, expect } from 'vitest'
import * as fs from 'fs'
import * as path from 'path'

const SRC = path.resolve(__dirname)

function testFiles(dir: string): string[] {
  return fs.readdirSync(dir, { withFileTypes: true }).flatMap((e) => {
    const p = path.join(dir, e.name)
    if (e.isDirectory()) return e.name === 'test-support' ? [] : testFiles(p)
    return /\.test\.ts$/.test(e.name) ? [p] : []
  })
}

const REAL_TMUX = /\bhasTmux\b|exec(?:File)?Sync\(\s*[`'"]tmux /
const ISOLATED = /\bisolateTmux\(\)|delete process\.env\.TMUX\b/

describe('real-tmux tests run on an isolated server only', () => {
  const files = testFiles(SRC).filter((f) => f !== __filename)
  const real = files.filter((f) => REAL_TMUX.test(fs.readFileSync(f, 'utf-8')))

  it('finds the real-tmux test files (sanity)', () => {
    expect(real.length).toBeGreaterThanOrEqual(6)
  })

  for (const f of real) {
    it(`${path.relative(SRC, f)} isolates tmux`, () => {
      expect(ISOLATED.test(fs.readFileSync(f, 'utf-8'))).toBe(true)
    })
  }
})
