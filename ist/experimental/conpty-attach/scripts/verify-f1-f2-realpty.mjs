#!/usr/bin/env node
/**
 * verify-f1-f2-realpty.mjs — REAL end-to-end self-check of F1 (OSC title emit) and F2 (input
 * control) on Linux using REAL node-pty. NO mocks: a genuine `bash` pty is spawned by the real
 * @ist/conpty-supervisor; F2 drives it through the real @ist/conpty-attach ConsoleAttachBridge.
 *
 * Why this works on Linux without Windows: conpty-supervisor is DI-designed — node-pty runs a
 * real forkpty() on Linux, and ConsoleAttachBridge is OS-agnostic (console/stdin/stdout injected).
 * The only instrumentation is a thin recording wrapper around the real pty's `write()` (F1) — the
 * pty itself is 100% real.
 *
 * Boundary: uses ONLY built dist of experimental/conpty-supervisor + experimental/conpty-attach.
 *
 * Run:
 *   node /abs/.../experimental/conpty-attach/scripts/verify-f1-f2-realpty.mjs
 */
import { Supervisor, loadNodePty } from '../../conpty-supervisor/dist/index.js'
import { ConsoleAttachBridge } from '../dist/index.js'
import { EventEmitter } from 'node:events'

const sleep = (ms) => new Promise((r) => setTimeout(r, ms))
const hex = (s) => Buffer.from(s, 'utf8').toString('hex')
const esc = (s) => JSON.stringify(s) // renders control bytes as , , ...
const OKX = (b) => (b ? 'O' : 'X')
const tail = (s, n = 10) =>
  s.split('\n').map((l) => l.replace(/\r/g, '')).filter((l) => l.trim() !== '').slice(-n).join('\n')

// ---------------------------------------------------------------------------
// F1 — intercept the exact bytes the supervisor write()s to the pty at create,
//      and assert the OSC-0 title `ESC ] 0 ; <name> BEL` is emitted.
// ---------------------------------------------------------------------------
async function runF1() {
  const writes = [] // every chunk the supervisor writes to the REAL pty
  const real = loadNodePty() // real node-pty module (forkpty on Linux)

  // Recording wrapper: real pty, only write() is teed. NOT a mock.
  const recordingModule = {
    spawn(file, args, options) {
      const pty = real.spawn(file, args, options)
      const origWrite = pty.write.bind(pty)
      pty.write = (data) => {
        writes.push(String(data))
        return origWrite(data)
      }
      return pty
    },
  }

  const sup = new Supervisor({ ptyModule: recordingModule, defaultShell: 'bash' })
  const name = 'ist--f1demo'
  sup.create(name, { command: 'bash', args: ['--norc', '--noprofile', '-i'], cols: 80, rows: 24 })

  const expected = `\x1b]0;${name}\x07` // ESC ] 0 ; ist--f1demo BEL
  const all = writes.join('')
  const present = all.includes(expected)
  // isolate the actual observed title chunk (the create-time emit)
  const observedChunk = writes.find((w) => w.includes('\x1b]0;')) ?? null

  try { sup.kill(name) } catch { /* ignore */ }
  try { sup.shutdown() } catch { /* ignore */ }

  return {
    present,
    expectedEsc: esc(expected),
    expectedHex: hex(expected),
    observedEsc: observedChunk ? esc(observedChunk) : null,
    observedHex: observedChunk ? hex(observedChunk) : null,
    totalWrites: writes.length,
  }
}

// ---------------------------------------------------------------------------
// F2 — create a REAL bash session, attach via the REAL ConsoleAttachBridge, inject
//      `echo IST_F2_OK_$$` through stdin, and confirm the SHELL-EXPANDED marker
//      (IST_F2_OK_<digits>) appears in captured pty output → input reached & ran.
// ---------------------------------------------------------------------------
async function runF2() {
  const sup = new Supervisor({ defaultShell: 'bash' }) // real node-pty
  const name = 'ist--f2demo'
  sup.create(name, {
    command: 'bash',
    args: ['--norc', '--noprofile', '-i'],
    cols: 80,
    rows: 24,
    env: { ...process.env, PS1: 'PROMPT> ', TERM: 'xterm-color' },
  })

  // Redundant raw tee straight off the supervisor (independent of the bridge).
  let rawOut = ''
  const unsubRaw = sup.subscribe(name, (chunk) => { rawOut += chunk })

  // AttachClient adapter over the REAL in-process supervisor (direct mode shape).
  const client = {
    async has(n) { return sup.has(n) },
    async capture(n, opts) { const c = sup.capture(n, { ansi: opts?.ansi }); return { content: c.content, ansi: c.ansi } },
    async subscribe(n, onData, onExit) { sup.subscribe(n, onData); if (onExit) sup.onExit(n, onExit) },
    async sendText(n, text) { sup.sendText(n, text) },
  }

  // Injected console surfaces (the bridge's designed DI seam for non-Windows).
  const stdin = new EventEmitter() // raw-input source; supports on/off/emit('data')
  let bridgeOut = ''
  const stdout = { write: (chunk) => { bridgeOut += String(chunk) } }
  const consoleCtl = {
    enterRaw() {}, restore() {},
    size() { return { cols: 80, rows: 24 } },
    onResize() { return () => {} },
  }

  const bridge = new ConsoleAttachBridge({ client, name, stdin, stdout, console: consoleCtl })
  const runP = bridge.run() // blocks until detach / exit

  // Let bash come up and paint its prompt.
  await sleep(1000)

  // The supervisor writes the OSC title to the pty at create (F1) which lands in bash's input
  // line buffer; send Ctrl-C first to abort/clear that line, then inject the real command.
  stdin.emit('data', Buffer.from([0x03])) // Ctrl-C — fresh prompt
  await sleep(300)

  const injected = 'echo IST_F2_OK_$$\n' // literal $$ — the SHELL must expand it to prove execution
  stdin.emit('data', Buffer.from(injected, 'utf8'))

  // Wait for the command to run and its output to be captured.
  await sleep(1500)

  const cap = sup.capture(name, {})
  const markerRe = /IST_F2_OK_[0-9]+/ // digits ⇒ $$ was expanded by bash ⇒ command executed
  const mRaw = rawOut.match(markerRe)
  const mBridge = bridgeOut.match(markerRe)
  const mCap = cap.content.match(markerRe)

  // Detach cleanly (Ctrl-]) then tear down.
  stdin.emit('data', Buffer.from([0x1d]))
  const reason = await Promise.race([runP, sleep(700).then(() => 'timeout')])
  try { unsubRaw() } catch { /* ignore */ }
  try { sup.kill(name) } catch { /* ignore */ }
  try { sup.shutdown() } catch { /* ignore */ }

  return {
    injected: esc(injected),
    reachedShell: Boolean(mRaw || mBridge || mCap),
    expandedMarker: (mRaw || mBridge || mCap)?.[0] ?? null,
    inRawTee: Boolean(mRaw),
    inBridgeStdout: Boolean(mBridge),
    inScreenCapture: Boolean(mCap),
    detachReason: reason,
    rawSnippet: tail(rawOut, 10),
    captureSnippet: tail(cap.content, 10),
  }
}

// ---------------------------------------------------------------------------
async function main() {
  const line = '─'.repeat(72)
  console.log(line)
  console.log('REAL-PTY SELF-CHECK  (Linux · real node-pty · no mocks)')
  console.log(line)

  let f1, f2
  try { f1 = await runF1() } catch (e) { f1 = { error: String(e && e.stack || e) } }
  try { f2 = await runF2() } catch (e) { f2 = { error: String(e && e.stack || e) } }

  console.log('\n[F1] OSC-0 tab-title emit — bytes written to the real pty at create')
  if (f1.error) {
    console.log('  RESULT: X (threw)')
    console.log('  ' + f1.error.split('\n').slice(0, 4).join('\n  '))
  } else {
    console.log(`  RESULT: ${OKX(f1.present)}  (OSC title ${f1.present ? 'OBSERVED' : 'NOT observed'})`)
    console.log(`  expected  esc: ${f1.expectedEsc}`)
    console.log(`  expected  hex: ${f1.expectedHex}`)
    console.log(`  observed  esc: ${f1.observedEsc}`)
    console.log(`  observed  hex: ${f1.observedHex}`)
    console.log(`  total pty writes recorded: ${f1.totalWrites}`)
  }

  console.log('\n[F2] input control — inject stdin → real bash → captured output')
  if (f2.error) {
    console.log('  RESULT: X (threw)')
    console.log('  ' + f2.error.split('\n').slice(0, 6).join('\n  '))
  } else {
    console.log(`  RESULT: ${OKX(f2.reachedShell)}  (input ${f2.reachedShell ? 'REACHED & EXECUTED in shell' : 'did NOT reach shell'})`)
    console.log(`  injected stdin      : ${f2.injected}`)
    console.log(`  shell-expanded mark : ${f2.expandedMarker}`)
    console.log(`  seen in raw tee     : ${OKX(f2.inRawTee)}`)
    console.log(`  seen in bridge out  : ${OKX(f2.inBridgeStdout)}`)
    console.log(`  seen in screen cap  : ${OKX(f2.inScreenCapture)}`)
    console.log(`  detach reason       : ${f2.detachReason}`)
    console.log('  --- captured screen (tail) ---')
    console.log(f2.captureSnippet.split('\n').map((l) => '  | ' + l).join('\n'))
  }

  console.log('\n' + line)
  const f1ok = !f1.error && f1.present
  const f2ok = !f2.error && f2.reachedShell
  console.log(`SUMMARY:  F1=${OKX(f1ok)}   F2=${OKX(f2ok)}`)
  console.log(line)

  process.exit(f1ok && f2ok ? 0 : 1)
}

main()
