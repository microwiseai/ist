#!/usr/bin/env node
/**
 * W1-L1 argv echo — runs INSIDE the ConPTY session and records the argv this process actually got
 * (after node-pty's command line join and, for a .cmd shim, cmd.exe's parsing).
 *
 *   node argv-echo.mjs <logFile> [args...]
 *
 * Writes one JSON line {argv, execPath, cwd} to <logFile>, prints "L1-READY", then stays alive.
 */
import { writeFileSync } from 'node:fs'

const [log, ...rest] = process.argv.slice(2)
if (!log) {
  console.error('usage: argv-echo.mjs <logFile> [args...]')
  process.exit(2)
}
writeFileSync(log, JSON.stringify({ argv: rest, execPath: process.execPath, cwd: process.cwd() }) + '\n')
process.stdout.write('L1-READY\r\n')
setInterval(() => {}, 1 << 30)
