/**
 * Real-tmux check: a multi-line sendKeys is SUBMITTED on a Claude-like TUI that swallows the Enter
 * after an unbracketed multi-line paste (fake-tui swallow-cr mode, copied from
 * @ist/send-retry tests/fixtures/fake-tui.mjs @ 18eef5e).
 *
 * Runs on a PRIVATE tmux server (isolatedTmux: $TMUX removed, mkdtemp TMUX_TMPDIR, routing verified
 * fail-closed; cleanup = killSession per session + kill-server on the private socket only), so the
 * real server is never touched. Skipped when tmux is not installed.
 */
import { isolateTmux } from './isolatedTmux.js' // first: routes this file's tmux to the private server
import { describe, it, expect, beforeAll, afterAll } from 'vitest'
import { execFileSync } from 'child_process'
import { writeFileSync } from 'fs'
import { join } from 'path'
import * as tmux from '../src/tmux.js'

const hasTmux = (() => {
  try { execFileSync('tmux', ['-V'], { stdio: 'ignore' }); return true } catch { return false }
})()

const iso = hasTmux ? isolateTmux('bm-tmux') : undefined
const FIXTURE = join(__dirname, 'fixtures', 'fake-tui.mjs')
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms))

/** Input box = lines between the last two ──── rules. */
function inputBox(pane: string): string {
  const lines = pane.split('\n')
  const rules = lines.map((l, i) => (l.startsWith('────') ? i : -1)).filter((i) => i >= 0)
  if (rules.length < 2) return pane
  return lines.slice(rules[rules.length - 2] + 1, rules[rules.length - 1]).join('\n')
}

async function startTui(name: string): Promise<void> {
  await iso!.newSession(name, ['-x', '120', '-y', '40', `FAKE_TUI_MODE=swallow-cr node ${FIXTURE}`])
  for (let i = 0; i < 50; i++) {
    if (inputBox(await tmux.capturePane(name)).includes('❯')) return
    await sleep(100)
  }
  throw new Error('fake-tui did not start')
}

/** Poll until the tag left the box and is in the transcript (SUBMITTED) or timeout (STUCK). */
async function outcome(name: string, tag: string): Promise<'SUBMITTED' | 'STUCK'> {
  for (let i = 0; i < 30; i++) {
    const pane = await tmux.capturePane(name)
    const box = inputBox(pane)
    if (!box.includes(tag) && pane.includes('> ' + tag)) return 'SUBMITTED'
    await sleep(100)
  }
  return 'STUCK'
}

describe.skipIf(!hasTmux)('multi-line sendKeys on swallow-cr TUI (real tmux, private server)', () => {
  beforeAll(async () => { await iso!.verify() }, 20000)
  afterAll(async () => { await iso?.teardown() }, 20000)

  it('control: unbracketed paste + Enter stays STUCK (fixture reproduces the bug)', async () => {
    const name = 'bm-ctrl'
    await startTui(name)
    const tag = 'CTRL7f3'
    const file = join(iso!.dir, 'msg.txt')
    writeFileSync(file, `${tag} first\nsecond\nthird ${tag}`)
    await iso!.tmux(['load-buffer', '-b', 'ctrl', file])
    await iso!.tmux(['paste-buffer', '-b', 'ctrl', '-d', '-t', `=${name}:`]) // no -p
    await sleep(300)
    await iso!.tmux(['send-keys', '-t', `=${name}:`, 'Enter'])
    expect(await outcome(name, tag)).toBe('STUCK')
  }, 15000)

  it('sendKeys (paste-buffer -p) multi-line message is SUBMITTED', async () => {
    const name = 'bm-fix'
    await startTui(name)
    const tag = 'FIX9a1'
    await tmux.sendKeys(name, `${tag} first\nsecond\nthird ${tag}`, { postPasteDelay: 300 })
    expect(await outcome(name, tag)).toBe('SUBMITTED')
  }, 15000)
})
