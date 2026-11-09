#!/usr/bin/env node
/**
 * Fake Claude-like permission dialog for the approve/key re-check race tests (real tmux).
 *
 * Shows dialog A (Bash command: rm -rf build / Do you want to proceed? / ❯ 1. Yes / 2. No).
 * Every 20ms it reads the control file FAKE_DIALOG_CTRL:
 *   'close'  → the dialog is gone: an input box is shown (typed text lands in it, Enter submits
 *              it to the transcript as "> text")
 *   'change' → dialog B (a different command) replaces dialog A
 * A digit pressed while a dialog is shown answers it ("answered: N", dialog gone).
 * FAKE_DIALOG_MODE=close-on-input: the dialog closes just as the first byte arrives, so that
 * byte lands in the input box instead (the "leftover '1'" race). BSpace (0x7f) deletes in the box.
 * Every input byte is counted and shown as "input-bytes: N" (plus "enters: N").
 */
import { readFileSync } from 'fs'

const CTRL = process.env.FAKE_DIALOG_CTRL || ''
const RULE = '─'.repeat(60)
let state = 'A' // 'A' | 'B' | 'closed' | 'answered'
let answered = ''
let box = ''
const transcript = ['Fake dialog TUI']
let bytes = 0
let enters = 0

// FAKE_DIALOG_FRAMED=1: the command sits in a dashed frame like Claude Code's (0.7.4 command checks)
const FRAMED = process.env.FAKE_DIALOG_FRAMED === '1'
const DASH = '╌'.repeat(60)

function dialog(cmd) {
  const body = FRAMED ? [DASH, `   ${cmd}`, DASH] : [`   ${cmd}`]
  return [RULE, ' Bash command', ...body, ' Do you want to proceed?', ' ❯ 1. Yes', '   2. No', '', ' Esc to cancel']
}

function render() {
  const out = [...transcript.slice(-8), '']
  if (state === 'A') out.push(...dialog('rm -rf build'))
  else if (state === 'B') out.push(...dialog('git push --force origin main'))
  else out.push(RULE, '❯ ' + box, RULE, '  ? for shortcuts')
  if (answered) out.push(`  answered: ${answered}`)
  out.push(`  input-bytes: ${bytes} · enters: ${enters}`)
  process.stdout.write('\x1b[H\x1b[2J' + out.join('\r\n'))
}

function poll() {
  if (!CTRL) return
  let c = ''
  try { c = readFileSync(CTRL, 'utf-8').trim() } catch { return }
  if (c === 'close' && (state === 'A' || state === 'B')) { state = 'closed'; render() }
  if (c === 'change' && state === 'A') { state = 'B'; render() }
}

process.stdin.on('data', (buf) => {
  bytes += buf.length
  const s = buf.toString('utf8')
  if (s === '\x03') process.exit(0)
  if (process.env.FAKE_DIALOG_MODE === 'close-on-input' && (state === 'A' || state === 'B')) state = 'closed'
  for (const ch of s) {
    if (ch === '\x7f' || ch === '\b') {
      if (state === 'closed' || state === 'answered') box = box.slice(0, -1)
    } else if (ch === '\r' || ch === '\n') {
      enters++
      if (state === 'closed' && box) { transcript.push('> ' + box); box = '' }
    } else if (state === 'A' || state === 'B') {
      if (/[0-9]/.test(ch)) { answered = ch; state = 'answered' }
    } else {
      box += ch
    }
  }
  render()
})

if (process.stdin.isTTY) process.stdin.setRawMode(true)
setInterval(poll, 20)
render()
