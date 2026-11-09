#!/usr/bin/env node
/**
 * Fake Claude-Code-like TUI for delivery tests (run inside a real tmux session).
 *
 * Renders:   transcript ("> msg" per submission)
 *            ──────── rule
 *            ❯ <input box, continuation lines indented>
 *            ──────── rule
 *              footer with a ticking counter (redraws every 300ms → pane always "changes",
 *              which is exactly what fooled the legacy pane_changed verify)
 *
 * Modes (env FAKE_TUI_MODE, comma-separated):
 *   normal               Enter (lone CR) submits
 *   ignore-first-enter   the first lone CR is dropped (input box keeps the text)
 *   swallow-cr           real Claude bug: after an UNBRACKETED chunk containing CR (≤800 B),
 *                        the next lone CR is swallowed
 *   ignore-all-enter     every Enter is dropped (permanently stuck)
 *   dialog               a permission dialog ("Do you want to proceed?" / "❯ 1. Yes" / "Esc to
 *                        cancel") replaces the input box; every input byte is counted and shown
 *                        as "dialog-input: N"
 *   dialog-ruled         same, but drawn between ──── rules (parses as a "box")
 *   dialog-after-enter   the first Enter clears the box WITHOUT a transcript entry and opens the
 *                        dialog (delivery can't be told from the screen)
 *   ruled-dialog-after-enter  same, the dialog drawn between rules
 *   suggest-same        after a submit, the empty box shows the submitted first line as a DIM
 *                        prompt suggestion (Claude Code draws suggestions with SGR 2)
 * Env FAKE_TUI_BOOT_MS:  for this long only a banner is drawn and all input is DISCARDED
 *                        (Claude right after start: input not accepted yet).
 *
 *   deaf                 box drawn but all input ignored (pastes never echo); footer "deaf N" bytes
 *   fold                 bracketed pastes > 800 B show as "[Pasted text #N +k lines]" in the box
 * Env FAKE_TUI_BUSY_MS:  busy (turn in progress) this long after boot: spinner "✢ Working…" above
 *                        the rule, footer "esc to interrupt". Enter while busy keeps the text in
 *                        the box for FAKE_TUI_QUEUE_DELAY_MS (default 1500), then QUEUES it above
 *                        the rule with "ctrl+x ctrl+s to send now" (Claude Code 2.1.304 layout);
 *                        queued messages are submitted when the turn ends.
 * SIGUSR1 toggles the dialog at any time (race tests). Footer shows "enters N" (lone CRs seen).
 *
 * Enables bracketed paste mode so tmux `paste-buffer -p` sends \e[200~ … \e[201~.
 */

const modes = new Set((process.env.FAKE_TUI_MODE || 'normal').split(',').map(s => s.trim()))
const bootMs = Number(process.env.FAKE_TUI_BOOT_MS || 0)
const tStart = Date.now()
const RULE = '─'.repeat(60)

let transcript = ['Fake TUI v1 (Claude Code v0 look-alike)']
let box = ''
let tick = 0
let enterCount = 0
let swallowNext = false
let inPaste = false
let suggestion = ''
let dialog = modes.has('dialog') || modes.has('dialog-ruled')
let dialogInput = 0
const booted = () => Date.now() - tStart >= bootMs
// busy (turn in progress): Enter moves the box text to the queue after a delay
const busyMs = Number(process.env.FAKE_TUI_BUSY_MS || 0)
const queueDelayMs = Number(process.env.FAKE_TUI_QUEUE_DELAY_MS || 1500)
// idle submit that holds the text in the box first (Claude: first prompt of a young session)
const submitDelayMs = Number(process.env.FAKE_TUI_SUBMIT_DELAY_MS || 0)
const busy = () => booted() && Date.now() - tStart < bootMs + busyMs
let queued = []
let queuing = false
let extraEnterWhileHeld = 0
let deafBytes = 0
let wasBusy = false
// paste folds: placeholder -> content
const folds = new Map()
let pasteN = 0

// SIGUSR1 toggles a dialog at any time (race tests)
process.on('SIGUSR1', () => { dialog = !dialog; render() })

function render() {
  const out = []
  if (dialog) {
    out.push(...transcript.slice(-6), '')
    const ruled = modes.has('dialog-ruled') || modes.has('ruled-dialog-after-enter')
    if (ruled) out.push(RULE)
    out.push(' Bash command', '   rm -rf build', ' Do you want to proceed?', ' ❯ 1. Yes', '   2. No', '')
    if (ruled) out.push(RULE)
    out.push(' Esc to cancel', `  dialog-input: ${dialogInput} · tick ${tick}`)
  } else if (!booted()) {
    out.push('booting...', '', `  tick ${tick}`)
  } else {
    out.push(...transcript.slice(-12), '')
    // Claude Code 2.1.x: queued messages above the rule, grey, with a "send now" hint
    for (const q of queued) {
      const ql = q.split('\n')
      out.push('\x1b[38;5;246m❯ ' + ql[0], ...ql.slice(1).map(l => '  ' + l), '  ctrl+x ctrl+s to send now\x1b[39m')
    }
    if (busy()) out.push(`✢ Working… `)
    out.push(RULE)
    const lines = box.split('\n')
    if (box === '' && queued.length) out.push('❯ \x1b[2mPress up to edit queued messages\x1b[0m')
    else if (box === '' && suggestion) out.push('❯ \x1b[2m' + suggestion + '\x1b[0m')
    else out.push('❯ ' + lines[0], ...lines.slice(1).map(l => '  ' + l))
    out.push(RULE, `  ${busy() ? 'esc to interrupt' : '? for shortcuts'} · tick ${tick} · enters ${enterCount}${modes.has('deaf') ? ` · deaf ${deafBytes}` : ''}`)
  }
  process.stdout.write('\x1b[H\x1b[2J' + out.join('\r\n'))
}

function expand(s) {
  let out = s
  for (const [ph, content] of folds) out = out.split(ph).join(content)
  return out
}

function toTranscript(text) {
  const lines = text.split('\n')
  transcript.push('> ' + lines[0], ...lines.slice(1).map(l => '  ' + l), '', '● ok')
  if (modes.has('suggest-same')) suggestion = lines[0]
}

function submit() {
  if (box.length === 0) return
  const text = expand(box)
  box = ''
  if (modes.has('dialog-after-enter') || modes.has('ruled-dialog-after-enter')) { dialog = true; return }
  if (busy() || submitDelayMs > 0) {
    // queued (busy) / submitted (idle, FAKE_TUI_SUBMIT_DELAY_MS) only after a delay; meanwhile
    // the text stays in the box (as observed on Claude Code)
    box = text
    if (queuing) { extraEnterWhileHeld++; return } // a 2nd Enter during the hold (counted)
    queuing = true
    const pending = text
    setTimeout(() => {
      queuing = false
      if (box === pending) box = ''
      if (busy()) queued.push(pending)
      else toTranscript(pending) // idle (or the turn ended meanwhile): the held Enter submits
      render()
    }, busy() ? queueDelayMs : submitDelayMs)
    return
  }
  toTranscript(text)
}

function lone(cr) {
  enterCount++
  if (modes.has('ignore-all-enter')) return
  if (modes.has('ignore-first-enter') && enterCount === 1) return
  if (swallowNext) { swallowNext = false; return }
  if (cr) submit()
}

function onData(buf) {
  if (dialog) { dialogInput += buf.length; render(); return } // a keystroke would answer it
  if (!booted()) return // input not accepted yet → lost
  if (modes.has('deaf')) { deafBytes += buf.length; render(); return } // box drawn, input ignored
  let s = buf.toString('utf8')
  if (s === '\x03') process.exit(0)
  // bracketed paste
  while (s.length) {
    if (inPaste) {
      const end = s.indexOf('\x1b[201~')
      const chunk = (end < 0 ? s : s.slice(0, end)).replace(/\r\n?/g, '\n')
      if (modes.has('fold') && Buffer.byteLength(chunk) > 800) {
        // Claude folds big pastes into a placeholder
        const ph = `[Pasted text #${++pasteN} +${chunk.split('\n').length} lines]`
        folds.set(ph, chunk)
        box += ph
      } else box += chunk
      if (end < 0) { s = ''; break }
      inPaste = false
      s = s.slice(end + 6)
      continue
    }
    const start = s.indexOf('\x1b[200~')
    if (start === 0) { inPaste = true; s = s.slice(6); continue }
    const plain = start < 0 ? s : s.slice(0, start)
    s = start < 0 ? '' : s.slice(start)
    if (plain === '\r' || plain === '\n') { lone(true); continue }
    if (plain === '\x7f') { box = box.slice(0, -1); continue }
    // unbracketed typed/pasted chunk
    const hasCr = /\r/.test(plain)
    box += plain.replace(/\r\n?/g, '\n')
    if (modes.has('swallow-cr') && hasCr && plain.length > 1 && Buffer.byteLength(plain) <= 800) swallowNext = true
  }
  render()
}

if (process.stdin.isTTY) process.stdin.setRawMode(true)
process.stdout.write('\x1b[?2004h')
process.stdin.on('data', onData)
setInterval(() => {
  tick++
  const b = busy()
  if (wasBusy && !b) { for (const q of queued) toTranscript(q); queued = [] } // turn ended
  wasBusy = b
  render()
}, 300)
render()
