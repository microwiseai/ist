#!/usr/bin/env node
/**
 * attach-doctor.mjs — F2 live-bug diagnostic for the ConPTY interactive attach.
 *
 * PURPOSE: the attach input chain (bridge → sendText → supervisor → pty.write) is fully implemented
 * and Linux-verified, so "attach enters but input is dead" on real Windows is almost certainly the
 * ONE layer Linux DI cannot exercise: the LOCAL console failing to enter raw/VT-input mode, so
 * keystrokes never fire `stdin 'data'` events and are never forwarded. This doctor pinpoints exactly
 * which step of that layer breaks, and prints a decisive verdict.
 *
 * It is intentionally SELF-CONTAINED (only Node built-ins, no dist build, no deps) so it runs with a
 * bare `node` inside the winbox console. It mirrors WindowsConsole.enterRaw()'s exact gate
 * (isTTY && setRawMode, then verify stdin.isRaw) so its readout reflects the real code path.
 *
 * RUN (inside the real Windows console — conhost / Windows Terminal):
 *   node experimental\conpty-attach\scripts\attach-doctor.mjs           (default 8s capture)
 *   node experimental\conpty-attach\scripts\attach-doctor.mjs --seconds 15
 *
 * Then TYPE some keys (letters, arrows), and press Ctrl-]  (or Ctrl-C) to finish.
 * Exit code 0 = console input path OK; 1 = a dead-input trigger was found (see VERDICT).
 */

const secondsArgIdx = process.argv.indexOf('--seconds')
const CAPTURE_SECONDS =
  secondsArgIdx >= 0 ? Math.max(1, Number(process.argv[secondsArgIdx + 1]) || 8) : 8

const stdin = process.stdin
const line = '─'.repeat(72)
const hex = (buf) => Buffer.from(buf).toString('hex').replace(/(..)/g, '$1 ').trim()
const printable = (buf) =>
  Buffer.from(buf)
    .toString('latin1')
    .replace(/[\x00-\x1f\x7f]/g, (c) => '\\x' + c.charCodeAt(0).toString(16).padStart(2, '0'))

function probe() {
  return {
    platform: process.platform,
    node: process.version,
    isTTY: Boolean(stdin.isTTY),
    hasSetRawMode: typeof stdin.setRawMode === 'function',
    isRawBefore: Boolean(stdin.isRaw),
  }
}

function main() {
  console.log(line)
  console.log('ATTACH-DOCTOR  ·  F2 console-input diagnostic')
  console.log(line)

  const p = probe()
  console.log(`platform          : ${p.platform}`)
  console.log(`node              : ${p.node}`)
  console.log(`stdin.isTTY       : ${p.isTTY}`)
  console.log(`stdin.setRawMode  : ${p.hasSetRawMode ? 'present' : 'ABSENT'}`)
  console.log(`stdin.isRaw (pre) : ${p.isRawBefore}`)

  const canRaw = p.isTTY && p.hasSetRawMode
  let isRawAfter = p.isRawBefore
  let engaged = false

  if (canRaw) {
    try {
      stdin.setRawMode(true)
    } catch (e) {
      console.log(`setRawMode(true)  : THREW ${String(e && e.message)}`)
    }
    isRawAfter = Boolean(stdin.isRaw)
    engaged = isRawAfter
    console.log(`stdin.isRaw (post): ${isRawAfter}  ${isRawAfter ? '(raw engaged)' : '(DID NOT ENGAGE)'}`)
  } else {
    console.log(`stdin.isRaw (post): n/a (cannot attempt raw mode)`)
  }

  console.log(line)
  if (!p.isTTY) {
    console.log('Press keys now (they will likely NOT arrive — that is the finding). Ctrl-C to end.')
  } else {
    console.log(`Now TYPE keys (letters, arrows). Press Ctrl-]  or Ctrl-C to finish.`)
    console.log(`(auto-finishes after ${CAPTURE_SECONDS}s)`) // eslint-disable-line
  }
  console.log(line)

  let bytesReceived = 0
  const samples = []
  const onData = (chunk) => {
    bytesReceived += chunk.length
    if (samples.length < 12) samples.push(chunk)
    // Ctrl-] (0x1d) or Ctrl-C (0x03) → finish (in raw mode SIGINT is not auto-raised).
    if (chunk.includes(0x1d) || chunk.includes(0x03)) return finish('key')
    process.stdout.write(`  key: hex=[${hex(chunk)}]  text="${printable(chunk)}"\n`)
  }

  let finished = false
  const timer = setTimeout(() => finish('timeout'), CAPTURE_SECONDS * 1000)

  function finish(reason) {
    if (finished) return
    finished = true
    clearTimeout(timer)
    try {
      stdin.off('data', onData)
    } catch {
      /* ignore */
    }
    if (canRaw && engaged) {
      try {
        stdin.setRawMode(false)
      } catch {
        /* ignore */
      }
    }
    try {
      stdin.pause()
    } catch {
      /* ignore */
    }
    report(reason, bytesReceived, samples, { ...p, isRawAfter, canRaw, engaged })
  }

  try {
    stdin.on('data', onData)
    stdin.resume()
  } catch (e) {
    console.log(`stdin listen FAILED: ${String(e && e.message)}`)
    finish('error')
  }
}

function report(reason, bytesReceived, samples, s) {
  console.log('\n' + line)
  console.log(`capture ended     : ${reason}`)
  console.log(`bytes received    : ${bytesReceived}`)
  if (samples.length) {
    console.log('sample chunks     :')
    for (const c of samples) console.log(`  - hex=[${hex(c)}]  text="${printable(c)}"`)
  }
  console.log(line)

  // ---- VERDICT: map the observed signals to the F2 root cause + next-round action ----
  let ok = false
  let verdict
  if (!s.isTTY) {
    verdict =
      'TRIGGER FOUND — stdin is NOT a Windows console TTY (isTTY=false). The launcher/terminal is ' +
      'piping stdin (npm/.cmd shim, MSYS/mintty, redirect), so raw/VT input is impossible and ' +
      'keystrokes never reach the session.\n' +
      '  NEXT ROUND: fix the launch path so `attach` runs with the real console inherited on ' +
      'process.stdin (or launch attach directly in conhost / Windows Terminal).'
  } else if (!s.hasSetRawMode) {
    verdict =
      'TRIGGER FOUND — stdin.setRawMode is absent (degraded stream). Raw mode cannot be requested.\n' +
      '  NEXT ROUND: launch-path/stdin-inheritance fix.'
  } else if (!s.engaged) {
    verdict =
      'TRIGGER FOUND — setRawMode(true) was accepted but raw did NOT engage (isRaw stayed false). ' +
      'This terminal/launcher does not honor VT input.\n' +
      '  NEXT ROUND: R2 native SetConsoleMode(ENABLE_VIRTUAL_TERMINAL_INPUT) fallback, or use a ' +
      'terminal that supports it.'
  } else if (bytesReceived === 0) {
    verdict =
      'TRIGGER FOUND — raw mode engaged (isRaw=true) but NO bytes arrived on keypress. stdin is not ' +
      'the console INPUT handle (contended/redirected), even though it reports as a TTY.\n' +
      '  NEXT ROUND: launch-path stdin-inheritance fix.'
  } else {
    ok = true
    verdict =
      'Console input path OK — raw mode engaged AND stdin delivered keystrokes. The local console ' +
      'is NOT the dead-input cause; the forwarding chain (sendText→supervisor→pty.write) is ' +
      'Linux-verified, so if a live attach still looks frozen, capture that session separately.'
  }

  console.log('VERDICT:')
  console.log('  ' + verdict.split('\n').join('\n  '))
  console.log(line)
  process.exit(ok ? 0 : 1)
}

main()
