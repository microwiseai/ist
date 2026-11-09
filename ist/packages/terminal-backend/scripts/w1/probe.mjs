#!/usr/bin/env node
/**
 * W1 probe (winbox only) — drives the v1 ConPTY adapter (ConPtyCore) against a REAL supervisor and
 * records what the app inside the session actually receives after conhost:
 *   - pasteText: is ESC[200~ … ESC[201~ delivered around the whole text (conhost passthrough)?
 *     Does the supervisor even see the app's DECSET 2004 (conhost may swallow it on output)?
 *   - pressKeys: does each key arrive as the bytes the supervisor sent (keyNameToBytes)?
 *   - typeText: raw bytes intact?
 *
 *   node probe.mjs [--plan] [--mode direct|daemon] [--pipe <path>] [--conpty-dll]
 *                  [--only P1,K1,...] [--settle <ms>] [--out <dir>]
 *
 * --plan        print the cases and expected bytes, start nothing (safe on any OS).
 * --mode direct (default) in-process Supervisor = real ConPTY/conhost, no daemon, no IPC.
 * --mode daemon connect to an ALREADY RUNNING daemon on --pipe (never auto-starts one; see the
 *               procedure doc for starting/stopping it). Diagnostics (supervisor-side modes) = n/a.
 * --self-test   driver self-check on ANY OS: the Supervisor gets an in-process FAKE pty that emulates
 *               echo-app as an ideal terminal (bytes in = bytes out). No pty, no conhost, no process.
 *               Every case must PASS; it validates the probe itself, not conhost.
 * Otherwise refuses to launch anything unless process.platform === 'win32' (D7: no real supervisor on Linux).
 */
import { mkdirSync, readFileSync, writeFileSync, existsSync } from 'node:fs'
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
const SELF_TEST = has('--self-test')
const MODE = opt('--mode', 'direct')
const PIPE = opt('--pipe', '\\\\.\\pipe\\ist-w1-probe')
const DLL = has('--conpty-dll')
const ONLY = opt('--only', '')?.split(',').filter(Boolean) ?? []
const SETTLE = Number(opt('--settle', '700'))
const OUT = resolve(opt('--out', `w1-out-${new Date().toISOString().replace(/[:.]/g, '-')}`))
const ECHO = join(here, 'echo-app.mjs')
const NS = 'istw1--' // never collides with real ist-- sessions

const ESC = '\x1b'
const PS = `${ESC}[200~`
const PE = `${ESC}[201~`
const hex = (s) => Buffer.from(s, 'utf8').toString('hex')
const nl = (s) => s.replace(/\r\n|\n/g, '\r') // ConPtyCore.pasteText normalization

const LARGE = Array.from({ length: 200 }, (_, i) => `${i}\t한글 줄 ${i} — emoji 🚀 "q" 'q' a;b \\ $(x) \`y\``).join('\n')

// ---- key table: expected = what the supervisor writes (keyNameToBytes) ----
const KEYS = ['Enter', 'Escape', 'Tab', 'BTab', 'Space', 'BSpace', 'Up', 'Down', 'Right', 'Left', 'Home', 'End',
  'IC', 'DC', 'PPage', 'NPage', 'F1', 'F4', 'F5', 'F12', 'C-c', 'C-a', 'C-d', 'M-a', 'S-Up', 'C-Left', 'M-Enter', 'a', ';', '1']
const CURSOR_KEYS = ['Up', 'Down', 'Right', 'Left', 'Home', 'End']

/** Cases. `expect(k)` receives the supervisor module (for keyNameToBytes). */
function cases() {
  const paste = (id, desc, flags, text, submit, bracketedExpected) => ({
    id, kind: 'paste', desc, flags, text, submit,
    expect: () => (bracketedExpected ? PS + nl(text) + PE : nl(text)) + (submit ? '\r' : ''),
  })
  return [
    paste('P1', 'bracketed paste, app enabled 2004', ['--bracketed'], 'line1\nline2', false, true),
    paste('P1s', 'P1 + submit (Enter after the paste)', ['--bracketed'], 'line1\nline2', true, true),
    paste('P2', 'paste, app did NOT enable 2004 → no markers', [], 'line1\nline2', false, false),
    paste('P3', 'large multiline unicode paste (~10KB), one marker pair', ['--bracketed'], LARGE, false, true),
    {
      id: 'P4', kind: 'paste2', desc: 'two pastes back-to-back → two marker pairs, order kept', flags: ['--bracketed'],
      texts: ['first\nA', 'second\nB'], expect: () => PS + nl('first\nA') + PE + PS + nl('second\nB') + PE,
    },
    { id: 'T1', kind: 'type', desc: 'typeText raw (key-like text, trailing ;, unicode)', flags: [], text: 'Enter;; é한🚀', expect: () => 'Enter;; é한🚀' },
    { id: 'K1', kind: 'keys', desc: 'pressKeys one by one, normal cursor mode', flags: [], keys: KEYS, app: false },
    { id: 'K2', kind: 'keys', desc: 'pressKeys cursor keys, app enabled DECCKM (?1h)', flags: ['--decckm'], keys: CURSOR_KEYS, app: true },
    { id: 'K3', kind: 'keysBatch', desc: 'one pressKeys call [Down, Down, Enter]', flags: [], keys: ['Down', 'Down', 'Enter'], app: false },
  ].filter((c) => ONLY.length === 0 || ONLY.includes(c.id))
}

function printPlan(mod) {
  for (const c of cases()) {
    if (c.kind === 'keys' || c.kind === 'keysBatch') {
      const exp = c.keys.map((k) => `${k}=${mod ? hex(mod.keyNameToBytes(k, { applicationCursorKeys: c.app })) : '?'}`)
      console.log(`${c.id}  ${c.desc}\n    ${exp.join('  ')}`)
    } else {
      const e = hex(c.expect())
      console.log(`${c.id}  ${c.desc}\n    expect ${e.length > 120 ? `${e.slice(0, 120)}… (${e.length / 2} bytes)` : e}`)
    }
  }
}

const sleep = (ms) => new Promise((r) => setTimeout(r, ms))

function readLog(file) {
  if (!existsSync(file)) return { header: null, hex: '' }
  const lines = readFileSync(file, 'utf8').split('\n').filter(Boolean).map((l) => JSON.parse(l))
  return { header: lines.find((l) => l.header) ?? null, hex: lines.filter((l) => !l.header).map((l) => l.hex).join(''), chunks: lines.filter((l) => !l.header).length }
}

/** Paste verdict classes (see docs/w1-winbox-probe.md §판정). */
function pasteVerdict(recv, exp, flags, diag) {
  if (recv === exp) return 'PASS'
  const wantMarkers = exp.startsWith(hex(PS))
  if (wantMarkers && diag && diag.bracketedPasteMode === false) return 'FAIL-A (supervisor never saw DECSET 2004: conhost swallowed it on output → not wrapped)'
  if (wantMarkers && !recv.includes(hex(PS))) return 'FAIL-B (wrapped but ESC[200~ did not reach the app: conhost ate/translated it on input)'
  if (!wantMarkers && recv.includes(hex(PS))) return 'FAIL-D (markers delivered although the app did not enable 2004)'
  return 'FAIL-C (markers ok/absent as expected but content differs: split, reorder, newline or encoding change)'
}

async function main() {
  const req = createRequire(join(process.cwd(), 'noop.js'))
  let supMod = null
  try {
    supMod = await import(pathToImport(req, '@ist/conpty-supervisor'))
  } catch (e) {
    if (!PLAN) throw new Error(`cannot load @ist/conpty-supervisor from ${process.cwd()}: ${e.message}`)
  }
  if (PLAN) {
    printPlan(supMod)
    return
  }
  if (process.platform !== 'win32' && !SELF_TEST) {
    console.error('refusing to start a real supervisor outside win32 (D7). Use --plan.')
    process.exit(2)
  }
  const { ConPtyCore } = await import(pathToImport(req, '@ist/terminal-backend/conpty'))
  mkdirSync(OUT, { recursive: true })

  // ---- backend: direct = our own Supervisor behind the v1 adapter (keeps a handle for diagnostics)
  let sup = null
  let backend
  if (MODE === 'direct') {
    sup = new supMod.Supervisor(SELF_TEST ? { ptyModule: fakePtyModule(), platform: 'linux' } : { useConptyDll: DLL })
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
    when: new Date().toISOString(), mode: MODE, conptyDll: DLL, pipe: MODE === 'daemon' ? PIPE : null,
    os: { release: os.release(), version: os.version?.() ?? null, arch: os.arch() },
    node: process.version, uv: process.versions.uv,
    backendVersion: backend.version, hello, capabilities: backend.capabilities(),
    supervisorPkg: safeVersion(req, '@ist/conpty-supervisor'), nodePty: safeVersion(req, 'node-pty'),
  }
  console.log(JSON.stringify(env, null, 2))
  const diag = (logical) => {
    const s = sup?.sessions?.get?.(NS + logical) // private field — diagnostics only
    return s ? { bracketedPasteMode: s.screen.bracketedPasteMode, applicationCursorKeysMode: s.screen.applicationCursorKeysMode } : null
  }

  const results = []
  for (const c of cases()) {
    const name = `c${c.id}`
    const log = join(OUT, `${c.id}.jsonl`)
    const r = { id: c.id, desc: c.desc, flags: c.flags }
    try {
      await backend.createSession(name, { argv: [process.execPath, ECHO, log, ...c.flags], size: { cols: 120, rows: 30 } })
      const until = Date.now() + 15000
      while (!(await backend.capture(name, { onError: 'empty' })).text.includes('W1-READY')) {
        if (Date.now() > until) throw new Error('echo app did not print W1-READY in 15s')
        await sleep(100)
      }
      await sleep(300)
      r.diagBefore = diag(name)
      if (c.kind === 'paste') {
        await backend.pasteText(name, c.text, { submit: c.submit })
        await sleep(SETTLE + Math.ceil(c.text.length / 50))
        const got = readLog(log)
        r.header = got.header
        r.chunks = got.chunks
        r.expectHex = hex(c.expect())
        r.recvHex = got.hex
        r.verdict = pasteVerdict(got.hex, r.expectHex, c.flags, r.diagBefore)
      } else if (c.kind === 'paste2') {
        for (const t of c.texts) await backend.pasteText(name, t)
        await sleep(SETTLE)
        const got = readLog(log)
        r.header = got.header
        r.chunks = got.chunks
        r.expectHex = hex(c.expect())
        r.recvHex = got.hex
        r.verdict = pasteVerdict(got.hex, r.expectHex, c.flags, r.diagBefore)
      } else if (c.kind === 'type') {
        await backend.typeText(name, c.text)
        await sleep(SETTLE)
        const got = readLog(log)
        r.header = got.header
        r.expectHex = hex(c.expect())
        r.recvHex = got.hex
        r.verdict = got.hex === r.expectHex ? 'PASS' : 'DIFF'
      } else {
        // keys: one key at a time (K1/K2) so every DIFF is attributable; K3 = one batch call
        const groups = c.kind === 'keysBatch' ? [c.keys] : c.keys.map((k) => [k])
        r.keys = []
        let offset = 0
        for (const g of groups) {
          const appMode = diag(name)?.applicationCursorKeysMode ?? c.app
          const exp = g.map((k) => hex(supMod.keyNameToBytes(k, { applicationCursorKeys: appMode }))).join('')
          await backend.pressKeys(name, g)
          await sleep(Math.min(SETTLE, 400))
          const all = readLog(log).hex
          const recv = all.slice(offset)
          offset = all.length
          r.keys.push({ keys: g.join(' '), expectHex: exp, recvHex: recv, verdict: recv === exp ? 'PASS' : 'DIFF' })
        }
        r.header = readLog(log).header
        r.verdict = r.keys.every((k) => k.verdict === 'PASS') ? 'PASS' : `DIFF (${r.keys.filter((k) => k.verdict !== 'PASS').map((k) => k.keys).join(', ')})`
      }
      r.diagAfter = diag(name)
      r.screen = (await backend.capture(name, { onError: 'empty' })).text
    } catch (e) {
      r.verdict = `ERROR ${e?.name ?? ''}: ${e?.message ?? e}`
    } finally {
      await backend.killSession(name).catch(() => {})
    }
    console.log(`${r.id.padEnd(4)} ${r.verdict}`)
    results.push(r)
  }
  await backend.dispose()

  writeFileSync(join(OUT, 'results.json'), JSON.stringify({ env, results }, null, 2))
  const md = [`# W1 probe ${env.when}`, '', `mode=${MODE} conptyDll=${DLL} os=${env.os.version ?? env.os.release} node=${env.node} uv=${env.uv}`,
    `backend=${env.backendVersion} supervisor=${env.supervisorPkg} node-pty=${env.nodePty}`, `hello=${JSON.stringify(hello)}`, '',
    '| case | verdict | diag (before) |', '|---|---|---|',
    ...results.map((r) => `| ${r.id} ${r.desc} | ${r.verdict} | ${r.diagBefore ? JSON.stringify(r.diagBefore) : 'n/a'} |`), '']
  for (const r of results) {
    if (r.keys) for (const k of r.keys.filter((k) => k.verdict !== 'PASS')) md.push(`- ${r.id} \`${k.keys}\`: expect ${k.expectHex} recv ${k.recvHex || '(nothing)'}`)
    else if (r.verdict && r.verdict !== 'PASS' && r.expectHex) md.push(`- ${r.id}: expect ${short(r.expectHex)} recv ${short(r.recvHex) || '(nothing)'} chunks=${r.chunks ?? '?'}`)
  }
  writeFileSync(join(OUT, 'summary.md'), md.join('\n') + '\n')
  console.log(`\nwrote ${join(OUT, 'results.json')} and summary.md`)
}

/** --self-test: an ideal terminal running echo-app (argv: execPath, echo-app, log, ...flags). */
function fakePtyModule() {
  let pid = 90000
  return {
    spawn(_file, argv) {
      const [, log, ...flags] = argv
      const data = []
      const exit = []
      writeFileSync(log, JSON.stringify({ header: true, fake: true, flags }) + '\n')
      // W1_FAKE=swallow → conhost eats DECSET 2004 on output; W1_FAKE=strip → eats ESC[200~/201~ on input.
      const fault = process.env.W1_FAKE ?? ''
      let modes = ''
      if (flags.includes('--bracketed') && fault !== 'swallow') modes += '\x1b[?2004h'
      if (flags.includes('--decckm')) modes += '\x1b[?1h'
      setTimeout(() => data.forEach((cb) => cb(modes + 'W1-READY\r\n')), 20)
      return {
        pid: ++pid,
        onData: (cb) => data.push(cb),
        onExit: (cb) => exit.push(cb),
        write: (d) => {
          const v = fault === 'strip' ? d.replace(/\x1b\[20[01]~/g, '') : d
          writeFileSync(log, JSON.stringify({ t: Date.now(), hex: Buffer.from(v, 'utf8').toString('hex') }) + '\n', { flag: 'a' })
        },
        resize() {},
        kill: () => exit.forEach((cb) => cb({ exitCode: 0 })),
      }
    },
  }
}

function short(h) {
  return h && h.length > 160 ? `${h.slice(0, 160)}… (${h.length / 2} bytes)` : h
}
function pathToImport(req, spec) {
  // Resolve from the probe's working directory (the winbox scratch install), not from this file.
  return 'file:///' + req.resolve(spec).replace(/\\/g, '/').replace(/^\/+/, '')
}
function safeVersion(req, name) {
  try {
    return JSON.parse(readFileSync(req.resolve(`${name}/package.json`), 'utf8')).version
  } catch {
    try {
      let d = dirname(req.resolve(name))
      for (let i = 0; i < 4; i++, d = dirname(d)) if (existsSync(join(d, 'package.json'))) return JSON.parse(readFileSync(join(d, 'package.json'), 'utf8')).version
    } catch {}
    return null
  }
}

main().catch((e) => {
  console.error(e)
  process.exit(1)
})
