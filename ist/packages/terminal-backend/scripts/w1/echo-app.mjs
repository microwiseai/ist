#!/usr/bin/env node
/**
 * W1 echo app — runs INSIDE the ConPTY session and records every stdin chunk exactly as this
 * process receives it (after conhost and libuv), one JSON line per chunk: {t, hex}.
 *
 *   node echo-app.mjs <logFile> [--bracketed] [--decckm]
 *
 * --bracketed : the app enables bracketed paste (prints DECSET 2004 `ESC[?2004h`) like claude does.
 * --decckm    : the app enables application cursor keys (`ESC[?1h`).
 * The first log line is a header with runtime info (node / libuv versions, isTTY, flags).
 * Prints "W1-READY" once the modes are set, then stays alive until killed.
 */
import { appendFileSync, writeFileSync } from 'node:fs'

const [log, ...rest] = process.argv.slice(2)
if (!log) {
  console.error('usage: echo-app.mjs <logFile> [--bracketed] [--decckm]')
  process.exit(2)
}
const flags = new Set(rest)
writeFileSync(log, JSON.stringify({
  header: true,
  node: process.version,
  uv: process.versions.uv,
  platform: process.platform,
  isTTY: !!process.stdin.isTTY,
  flags: [...flags],
}) + '\n')

if (process.stdin.isTTY) process.stdin.setRawMode(true)
process.stdin.resume()
process.stdin.on('data', (b) => {
  appendFileSync(log, JSON.stringify({ t: Date.now(), hex: Buffer.from(b).toString('hex') }) + '\n')
})

let modes = ''
if (flags.has('--bracketed')) modes += '\x1b[?2004h'
if (flags.has('--decckm')) modes += '\x1b[?1h'
process.stdout.write(modes + 'W1-READY\r\n')
setInterval(() => {}, 1 << 30)
