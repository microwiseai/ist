#!/usr/bin/env node
/**
 * attach-live-repro.mjs — F2 LIVE attach reproduction for winbox (real console + real ConPTY).
 *
 * Runs the REAL hardened ConsoleAttachBridge + WindowsConsole against a REAL in-process ConPTY
 * session (node-pty via @ist/conpty-supervisor, direct mode), driven by the REAL process.stdin of
 * the console it is launched in. This is the same stdin-inheritance context as `isesh attach`
 * (isesh = `node cli.js`, attach is in-process), so it faithfully reproduces the real attach's
 * launch-path stdin — while capturing the env-gated [console: isTTY/setRawMode/isRaw] + forwarded
 * counters to <os.tmpdir()>\ist-attach-diag.log.
 *
 * WHY direct mode: the shipped IST-CLI bundle does NOT contain @ist/conpty-attach, so `isesh attach`
 * currently throws MODULE_NOT_FOUND. This harness deploys the hardened bridge alongside itself and
 * exercises it end-to-end without needing to patch the (admin-only) Program Files bundle.
 *
 * LAYOUT (deploy together, e.g. C:\Users\docker\f2\):
 *   f2\attach-live-repro.mjs          (this file)
 *   f2\attach\dist\ConsoleAttachBridge.js + WindowsConsole.js + keys.js + diag.js (hardened build)
 * We import the two concrete bridge/console files directly (their transitive imports are all
 * relative/builtin) — NOT index.js, whose attach.js has a bare `@ist/conpty-supervisor` import that
 * would be unresolvable from a standalone deploy dir. Supervisor is imported from the bundle by
 * default (override with IST_SUP_ENTRY).
 *
 * RUN in the VSCode :8080 integrated terminal (real conhost):
 *   node C:\Users\docker\f2\attach-live-repro.mjs
 * Then TYPE (e.g. `echo HELLO_F2`, arrows), watch it echo, then press Ctrl-]  to detach.
 */
import { pathToFileURL } from 'node:url'
import path from 'node:path'
import os from 'node:os'
import { fileURLToPath } from 'node:url'

process.env.IST_ATTACH_DIAG = '1' // force the live diagnostic on for this run

const HERE = path.dirname(fileURLToPath(import.meta.url))
const ATTACH_DIST = process.env.IST_ATTACH_DIST || path.join(HERE, 'attach', 'dist')
const SUP_ENTRY =
  process.env.IST_SUP_ENTRY ||
  'C:/Program Files/IST-CLI/app/node_modules/@ist/conpty-supervisor/dist/index.js'

const line = '─'.repeat(72)
const log = (m) => process.stderr.write(`[repro] ${m}\n`)

async function main() {
  console.log(line)
  console.log('F2 LIVE ATTACH REPRO  (real console · real ConPTY · hardened bridge)')
  console.log(`  attach dist  : ${ATTACH_DIST}`)
  console.log(`  supervisor   : ${SUP_ENTRY}`)
  console.log(`  diag log     : ${path.join(os.tmpdir(), 'ist-attach-diag.log')}`)
  console.log(line)

  const sup = await import(pathToFileURL(SUP_ENTRY).href)
  const { ConsoleAttachBridge } = await import(pathToFileURL(path.join(ATTACH_DIST, 'ConsoleAttachBridge.js')).href)
  const { WindowsConsole } = await import(pathToFileURL(path.join(ATTACH_DIST, 'WindowsConsole.js')).href)
  const { Supervisor } = sup

  const cols = process.stdout.columns || 120
  const rows = process.stdout.rows || 30
  const shell = process.env.ComSpec || 'cmd.exe'
  const name = 'ist--f2live'

  const supervisor = new Supervisor({ defaultShell: shell })
  supervisor.create(name, { command: shell, cols, rows, env: { ...process.env } })

  // AttachClient adapter over the in-process supervisor (direct mode).
  const client = {
    async has(n) { return supervisor.has(n) },
    async capture(n, o) { const c = supervisor.capture(n, { ansi: o?.ansi }); return { content: c.content, ansi: c.ansi } },
    async subscribe(n, onData, onExit) { supervisor.subscribe(n, onData); if (onExit) supervisor.onExit(n, onExit) },
    async sendText(n, t) { supervisor.sendText(n, t) },
  }

  console.log('TYPE now (e.g. `echo HELLO_F2`, arrow keys). Press Ctrl-]  to detach.\n')

  const bridge = new ConsoleAttachBridge({
    client,
    name,
    stdin: process.stdin,
    stdout: process.stdout,
    console: new WindowsConsole(),
    log,
  })

  const reason = await bridge.run()

  try { supervisor.kill(name) } catch { /* ignore */ }
  try { supervisor.shutdown() } catch { /* ignore */ }

  console.log('\n' + line)
  console.log(`detach reason : ${reason}`)
  console.log(`diag log      : ${path.join(os.tmpdir(), 'ist-attach-diag.log')}`)
  console.log('  → read that file (or the [attach-diag] lines above) for isTTY/isRaw/forwarded.')
  console.log(line)
  process.exit(0)
}

main().catch((e) => {
  log(`FATAL ${e && e.stack ? e.stack : e}`)
  process.exit(1)
})
