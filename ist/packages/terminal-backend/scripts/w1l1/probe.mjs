#!/usr/bin/env node
/**
 * W1-L1 probe (winbox only) — R-LAUNCH on real Windows (docs/w1-winbox-probe.md §6, w-a-design §1.2):
 *   L1a  tda-worker argv via `claude` (.cmd shim)  → InvalidOption BEFORE spawn (D1), no session left
 *   L1b  ['claude', '--version']                   → not rejected, starts, version on screen
 *   L1c  (run from a 0.5.0-beta.0 install) L1a argv without the rule → record only (masked)
 *   L1d1 .exe direct, spaced %TEMP% paths          → each path arrives as ONE argument
 *   L1d2 absolute .cmd shim in a spaced dir        → same, through cmd /c
 *   L1d3 logical name found via LaunchSpec.env PATH → resolved with the merged env (A5 b)
 *   L1d4 absolute .cmd with a same-name .exe       → the .exe runs (A5 ②), not cmd
 *   L1e  where.exe 'claude' vs '$PATH:claude'      → record only (§1.1 [실측])
 *
 *   node probe.mjs [--plan] [--check] [--mode direct|daemon] [--pipe <path>] [--argv-file <json>]
 *                  [--only L1a,L1b,...] [--out <dir>]
 *
 * --plan       print the cases, start nothing (any OS).
 * --check      resolve --argv-file with a fake `where` (claude → claude.cmd) and print what D1 rejects.
 *              Starts nothing (any OS). Use it to check an argv file before the winbox run.
 * --argv-file  JSON array = the LaunchSpec.argv the claude adapter builds for tda-worker (from sesh-mgr).
 *              Needed by L1a/L1c. Its content is NEVER written to the results: only argc, per-arg
 *              lengths and the rejected characters.
 * Loads @ist/terminal-backend and @ist/conpty-supervisor from the CURRENT directory (the scratch install).
 * Real runs refuse to start unless process.platform === 'win32' (D7).
 */
import { copyFileSync, existsSync, linkSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { execFile } from 'node:child_process'
import { createRequire } from 'node:module'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import os from 'node:os'

const here = dirname(fileURLToPath(import.meta.url))
const args = process.argv.slice(2)
const opt = (k, d) => {
  const i = args.indexOf(k)
  return i >= 0 ? args[i + 1] : d
}
const has = (k) => args.includes(k)
const PLAN = has('--plan')
const CHECK = has('--check')
const MODE = opt('--mode', 'direct')
const PIPE = opt('--pipe', '\\\\.\\pipe\\ist-w1l1-probe')
const ARGV_FILE = opt('--argv-file', '')
const ONLY = opt('--only', '')?.split(',').filter(Boolean) ?? []
const OUT = resolve(opt('--out', `w1l1-out-${new Date().toISOString().replace(/[:.]/g, '-')}`))
const ECHO = join(here, 'argv-echo.mjs')
const NS = 'istw1l1--' // never collides with real ist-- sessions
const sleep = (ms) => new Promise((r) => setTimeout(r, ms))

const CASES = [
  ['L1a', 'tda-worker argv via claude.cmd → InvalidOption before spawn, no session (needs --argv-file)'],
  ['L1b', "['claude','--version'] → not rejected, claude.cmd starts, version on screen"],
  ['L1c', 'RECORD ONLY, run from a 0.5.0-beta.0 install: L1a argv without the rule (masked screen, child names)'],
  ['L1d1', '.exe direct: node argv-echo with spaced %TEMP% paths → each path one argument'],
  ['L1d2', 'absolute .cmd shim in a spaced dir → same argv through cmd /c'],
  ['L1d3', 'logical name found only via LaunchSpec.env PATH → resolved with the merged env'],
  ['L1d4', 'absolute .cmd next to a same-name .exe → the .exe runs (execPath), not cmd'],
  ['L1e', "RECORD ONLY: where.exe 'claude' / '$PATH:claude' / 'node' / '$PATH:node'"],
].filter(([id]) => ONLY.length === 0 || ONLY.includes(id))

function loadArgv() {
  if (!ARGV_FILE) return null
  const a = JSON.parse(readFileSync(ARGV_FILE, 'utf8'))
  if (!Array.isArray(a) || !a.every((s) => typeof s === 'string') || a.length === 0) throw new Error('--argv-file must be a non-empty JSON string array')
  return a
}
/** What may be written about a secret argv. */
const argvShape = (a) => ({ argc: a.length, argv0: a[0], argLengths: a.map((s) => s.length) })
const rejectedChars = (msg) => [...String(msg).matchAll(/'(\\r|\\n|[^'])'/g)].map((m) => m[1])

/** Replace screen lines that contain any 12-char piece of a long argv element. */
function mask(text, argv) {
  const pieces = []
  for (const a of argv.slice(1)) if (a.length >= 12) for (let i = 0; i + 12 <= a.length; i += 12) pieces.push(a.slice(i, i + 12))
  return text.split('\n').slice(0, 20).map((l) => (pieces.some((p) => l.includes(p)) ? '<masked: argv content>' : l.slice(0, 160)))
}

function run(file, argv, env) {
  return new Promise((res) => execFile(file, argv, { windowsHide: true, timeout: 10000, ...(env ? { env } : {}) }, (err, stdout, stderr) =>
    res({ code: err ? (err.code ?? 'error') : 0, lines: String(stdout).split(/\r?\n/).filter(Boolean), stderr: String(stderr).trim().slice(0, 300) })))
}

async function main() {
  const req = createRequire(join(process.cwd(), 'noop.js'))
  const imp = (spec) => import('file:///' + req.resolve(spec).replace(/\\/g, '/').replace(/^\/+/, ''))
  if (PLAN) {
    for (const [id, d] of CASES) console.log(`${id.padEnd(5)} ${d}`)
    return
  }
  if (CHECK) {
    const argv = loadArgv()
    if (!argv) throw new Error('--check needs --argv-file')
    const { resolveWin32Argv } = await imp('@ist/terminal-backend/conpty')
    const where = async (n) => (n === argv[0] ? [`C:\\npm\\${n}`, `C:\\npm\\${n}.cmd`] : [])
    try {
      const r = await resolveWin32Argv(argv, { where, comspec: 'cmd.exe' })
      console.log(JSON.stringify({ ...argvShape(argv), verdict: 'NOT REJECTED', command: r.command }, null, 2))
    } catch (e) {
      console.log(JSON.stringify({ ...argvShape(argv), verdict: `REJECTED ${e.code}`, rejectedChars: rejectedChars(e.message) }, null, 2))
    }
    return
  }
  if (process.platform !== 'win32') {
    console.error('refusing to start a real supervisor outside win32 (D7). Use --plan or --check.')
    process.exit(2)
  }
  const supMod = await imp('@ist/conpty-supervisor')
  const { ConPtyCore } = await imp('@ist/terminal-backend/conpty')
  mkdirSync(OUT, { recursive: true })

  let sup = null
  let backend
  if (MODE === 'direct') {
    sup = new supMod.Supervisor({})
    const wire = {
      hello: async () => ({ protocol: supMod.PROTOCOL_VERSION ?? 0, features: [...(supMod.PROTOCOL_FEATURES ?? [])] }),
      create: async (n, o) => sup.create(n, o),
      send: async (n, d, o) => sup.send(n, d, o),
      sendText: async (n, t, o) => sup.sendText(n, t, o),
      capture: async (n, o) => sup.capture(n, o),
      has: async (n) => sup.has(n),
      list: async () => sup.list(),
      kill: async (n) => sup.kill(n),
      rename: async (n, nn) => sup.rename(n, nn),
      subscribe: async (n, s) => { const off = sup.subscribe(n, s); return async () => off() },
      logStart: async (n, f, fmt) => sup.startLog(n, f, fmt),
      logStop: async (n, fmt) => sup.stopLog(n, fmt),
      close: () => sup.shutdown(),
    }
    backend = new ConPtyCore({ namespace: NS, transport: async () => wire })
  } else if (MODE === 'daemon') {
    backend = new ConPtyCore({ namespace: NS, pipePath: PIPE, autoStartDaemon: false })
  } else throw new Error(`--mode must be direct|daemon, got ${MODE}`)

  const hello = await backend.connect()
  const env = {
    when: new Date().toISOString(), mode: MODE, os: { release: os.release(), version: os.version?.() ?? null }, node: process.version,
    backendVersion: backend.version, hello, tmpdir: os.tmpdir(), tmpdirHasSpace: os.tmpdir().includes(' '),
    claudeInstall: (await run('where.exe', ['claude'])).lines.map((l) => l.replace(/^.*[\\/]/, '')), // file names only
  }
  console.log(JSON.stringify(env, null, 2))

  // Fixtures for L1d: a dir with a space, two fake "temp files", a .cmd shim, a .cmd + same-name .exe.
  const dir = join(os.tmpdir(), 'W1L1 dir with space')
  rmSync(dir, { recursive: true, force: true })
  mkdirSync(dir, { recursive: true })
  const F = join(dir, 'system prompt.md')
  const S = join(dir, 'settings.json')
  writeFileSync(F, 'x')
  writeFileSync(S, '{}')
  writeFileSync(join(dir, 'l1shim.cmd'), `@"${process.execPath}" "${ECHO}" %*\r\n`)
  writeFileSync(join(dir, 'l1sib.cmd'), '@echo CMD-RAN\r\n@pause\r\n')
  try { linkSync(process.execPath, join(dir, 'l1sib.exe')) } catch { copyFileSync(process.execPath, join(dir, 'l1sib.exe')) }
  const fileArgs = ['--system-prompt-file', F, '--settings', S]

  const waitScreen = async (name, re, ms = 15000) => {
    const until = Date.now() + ms
    for (;;) {
      const t = (await backend.capture(name, { onError: 'empty' })).text
      if (re.test(t) || Date.now() > until) return t
      await sleep(150)
    }
  }
  /** Start argv-echo through `argv`, read what it received. */
  const echoCase = async (name, argv, expectArgs, extra = {}) => {
    const log = join(OUT, `${name}.json`)
    await backend.createSession(name, { argv: argv.map((a) => (a === '<LOG>' ? log : a)), size: { cols: 160, rows: 30 }, ...extra })
    const screen = await waitScreen(name, /L1-READY/)
    const got = existsSync(log) ? JSON.parse(readFileSync(log, 'utf8')) : null
    const r = { got, expectArgs, screenHead: screen.split('\n').slice(0, 5) }
    r.verdict = !got ? 'FAIL (argv-echo never wrote its log)' : JSON.stringify(got.argv) === JSON.stringify(expectArgs) ? 'PASS' : 'FAIL (argv differs)'
    return r
  }

  const argv = loadArgv()
  const results = []
  for (const [id, desc] of CASES) {
    const name = `c${id}`
    let r = { id, desc }
    try {
      if (id === 'L1a' || id === 'L1c') {
        if (!argv) throw new Error('needs --argv-file')
        r.argvShape = argvShape(argv)
        try {
          await backend.createSession(name, { argv, size: { cols: 160, rows: 40 } })
          r.created = true
          await sleep(1500)
          const meta = (await backend.listSessions()).find((s) => s.name === name)
          r.screen = mask((await backend.capture(name, { onError: 'empty' })).text, argv)
          if (meta?.pid) r.children = (await run('powershell.exe', ['-NoProfile', '-Command', `Get-CimInstance Win32_Process -Filter "ParentProcessId=${meta.pid}" | ForEach-Object Name`])).lines
          r.rootPid = meta?.pid ?? null
          r.verdict = id === 'L1a' ? 'FAIL (not rejected: session was created)' : 'RECORDED'
        } catch (e) {
          r.error = { code: e?.code, rejectedChars: rejectedChars(e?.message) }
          r.sessionLeft = (await backend.listSessions()).some((s) => s.name === name)
          r.verdict = id === 'L1a'
            ? (e?.code === 'InvalidOption' && !r.sessionLeft && r.error.rejectedChars.length ? 'PASS' : `FAIL (${e?.code}, sessionLeft=${r.sessionLeft})`)
            : `RECORDED (threw ${e?.code} — is this really a 0.5.0-beta.0 install?)`
        }
      } else if (id === 'L1b') {
        await backend.createSession(name, { argv: ['claude', '--version'], size: { cols: 160, rows: 30 } })
        const t = await waitScreen(name, /\d+\.\d+\.\d+/)
        r.screenHead = t.split('\n').filter(Boolean).slice(0, 5)
        r.verdict = /\d+\.\d+\.\d+/.test(t) ? 'PASS' : 'FAIL (no version on screen in 15s)'
      } else if (id === 'L1d1') {
        r = { ...r, ...(await echoCase(name, [process.execPath, ECHO, '<LOG>', ...fileArgs], fileArgs)) }
      } else if (id === 'L1d2') {
        r = { ...r, ...(await echoCase(name, [join(dir, 'l1shim.cmd'), '<LOG>', ...fileArgs], fileArgs)) }
      } else if (id === 'L1d3') {
        const PATH = `${dir};${process.env.PATH ?? process.env.Path ?? ''}`
        r = { ...r, ...(await echoCase(name, ['l1shim', '<LOG>', ...fileArgs], fileArgs, { env: { PATH, Path: PATH } })) }
      } else if (id === 'L1d4') {
        r = { ...r, ...(await echoCase(name, [join(dir, 'l1sib.cmd'), ECHO, '<LOG>', F], [F])) }
        if (r.got && !/l1sib\.exe$/i.test(r.got.execPath)) r.verdict = `FAIL (ran ${r.got.execPath}, not l1sib.exe)`
        if (r.screenHead?.some((l) => l.includes('CMD-RAN'))) r.verdict = 'FAIL (the .cmd ran)'
      } else if (id === 'L1e') {
        r.where = {}
        for (const q of ['claude', '$PATH:claude', 'node', '$PATH:node']) {
          const o = await run('where.exe', [q])
          r.where[q] = { code: o.code, files: o.lines.map((l) => l.replace(/^.*[\\/]/, '')), dirs: [...new Set(o.lines.map((l) => l.replace(/[\\/][^\\/]*$/, '')))], stderr: o.stderr }
        }
        r.verdict = 'RECORDED'
      }
    } catch (e) {
      r.verdict = `ERROR ${e?.code ?? e?.name ?? ''}: ${id === 'L1a' || id === 'L1c' ? '(message withheld)' : e?.message ?? e}`
    } finally {
      await backend.killSession(name).catch(() => {})
    }
    console.log(`${id.padEnd(5)} ${r.verdict}`)
    results.push(r)
  }
  await backend.dispose()
  rmSync(dir, { recursive: true, force: true })

  writeFileSync(join(OUT, 'results.json'), JSON.stringify({ env, results }, null, 2))
  const md = [`# W1-L1 probe ${env.when}`, '', `mode=${MODE} os=${env.os.version ?? env.os.release} node=${env.node} backend=${env.backendVersion}`,
    `tmpdir has space: ${env.tmpdirHasSpace}; where claude → ${env.claudeInstall.join(', ') || '(none)'}`, '',
    '| case | verdict |', '|---|---|', ...results.map((r) => `| ${r.id} ${r.desc} | ${r.verdict} |`), '']
  for (const r of results) if (r.error?.rejectedChars) md.push(`- ${r.id}: ${r.error.code}, rejected ${JSON.stringify(r.error.rejectedChars)}, argc=${r.argvShape?.argc}`)
  writeFileSync(join(OUT, 'summary.md'), md.join('\n') + '\n')
  console.log(`\nwrote ${join(OUT, 'results.json')} and summary.md`)
}

main().catch((e) => {
  console.error(e)
  process.exit(1)
})
