/**
 * L2 — WINDOWS-NODE attach E2E (PLAN §6). Runs under C:\nvm4w\nodejs\node.exe in a staging dir that
 * has node_modules/@ist/conpty-supervisor + node_modules/@ist/conpty-attach + native node-pty.
 *
 * Proves the attach round-trip on a REAL ConPTY session without needing a human at a TTY:
 *   - real Supervisor + PipeServer + PipeClient over a Windows named pipe
 *   - real cmd.exe pty session
 *   - the bridge is driven by a SCRIPTED stdin (a fake Readable) and writes to a CAPTURING stdout
 *   - assert: typed `echo ...` → sendText → pty → subscribe → stdout  (full input/output loop)
 *   - assert: detach byte (Ctrl-]) ends the bridge AND the session is still alive (not killed)
 *
 * The ONLY thing this can't cover is real console raw/VT rendering to a physical terminal — that's
 * L3 (manual-attach.mjs). Emits machine-parseable `ATTACH_E2E_RESULT <id> PASS|FAIL <detail>` lines
 * and a JSON block between ATTACH_JSON_BEGIN/END.
 */
import { EventEmitter } from 'node:events'

const results = []
const rec = (id, ok, detail = '') => {
  results.push({ id, ok: !!ok, detail })
  console.log(`ATTACH_E2E_RESULT ${id} ${ok ? 'PASS' : 'FAIL'} ${detail}`)
}
const sleep = (ms) => new Promise((r) => setTimeout(r, ms))
async function waitFor(fn, timeout = 8000, step = 100) {
  const s = Date.now()
  while (!(await fn())) {
    if (Date.now() - s > timeout) return false
    await sleep(step)
  }
  return true
}

/** Scripted raw-input source (stands in for process.stdin in raw mode). */
class ScriptedStdin extends EventEmitter {
  type(text) {
    this.emit('data', Buffer.from(text, 'utf8'))
  }
  typeBytes(...b) {
    this.emit('data', Buffer.from(b))
  }
}
/** Capturing stdout. */
class CapturingStdout {
  buf = ''
  write(chunk) {
    this.buf += chunk
  }
}
/** No-op console controller (no real raw mode — that's L3). Records enter/restore, drives resize. */
class NoopConsole {
  entered = 0
  restored = 0
  cols = 80
  rows = 24
  _cb = undefined
  enterRaw() {
    this.entered++
  }
  restore() {
    this.restored++
  }
  size() {
    return { cols: this.cols, rows: this.rows }
  }
  onResize(cb) {
    this._cb = cb
    return () => {
      this._cb = undefined
    }
  }
  fireResize(cols, rows) {
    this.cols = cols
    this.rows = rows
    this._cb?.()
  }
}

async function main() {
  console.log(`[attach-e2e] node ${process.version} platform=${process.platform}`)
  let Supervisor, PipeServer, PipeClient, ConsoleAttachBridge
  try {
    ;({ Supervisor, PipeServer, PipeClient } = await import('@ist/conpty-supervisor'))
    ;({ ConsoleAttachBridge } = await import('@ist/conpty-attach'))
    rec('module-load', true, 'supervisor + conpty-attach')
  } catch (e) {
    rec('module-load', false, e.message)
    return dump()
  }

  const pipe = `\\\\.\\pipe\\ist-attach-e2e-${process.pid}`
  let server, client
  try {
    server = new PipeServer({ path: pipe })
    await server.listen()
    client = new PipeClient({ path: pipe })
    await client.connect()
    await client.create('attachSess', { command: 'cmd.exe', cols: 80, rows: 24 })
    rec('setup', true, `pipe ready + cmd.exe session`)
  } catch (e) {
    rec('setup', false, e.message)
    return dump()
  }

  // ---- round-trip: scripted input → real pty → streamed output ----
  const stdin = new ScriptedStdin()
  const stdout = new CapturingStdout()
  const console2 = new NoopConsole()
  let reason
  try {
    const bridge = new ConsoleAttachBridge({
      client,
      name: 'attachSess',
      stdin,
      stdout,
      console: console2,
      log: (m) => console.log(`[bridge] ${m}`),
    })
    const run = bridge.run()

    // give paint + subscribe a beat, then "type" a command
    await sleep(400)
    const painted = console2.entered === 1
    stdin.type('echo ATTACH_RT_OK\r')
    const streamed = await waitFor(() => Promise.resolve(stdout.buf.includes('ATTACH_RT_OK')))
    rec('roundtrip', painted && streamed, `painted=${painted} streamedBack=${streamed}`)

    // ---- resize propagation (w1 wire op, feature-detected) ----
    console2.fireResize(132, 43)
    await sleep(300)
    const meta = (await client.list()).find((s) => s.name === 'attachSess')
    const resized = meta && meta.cols === 132 && meta.rows === 43
    rec('resize', resized, `cols=${meta?.cols} rows=${meta?.rows}`)

    // ---- detach: session must survive ----
    stdin.typeBytes(0x1d) // Ctrl-]
    reason = await Promise.race([run, sleep(3000).then(() => 'TIMEOUT')])
    const aliveAfterDetach = await client.has('attachSess')
    rec(
      'detach-keeps-session',
      reason === 'detach' && aliveAfterDetach && console2.restored === 1,
      `reason=${reason} alive=${aliveAfterDetach} restored=${console2.restored}`,
    )
  } catch (e) {
    rec('roundtrip', false, e.message)
  }

  // ---- explicit kill still works after detach ----
  try {
    await client.kill('attachSess')
    const gone = !(await client.has('attachSess'))
    rec('kill-after-detach', gone, `gone=${gone}`)
  } catch (e) {
    rec('kill-after-detach', false, e.message)
  }

  try {
    client.close()
    await server.close()
  } catch {
    /* ignore */
  }
  dump()
}

function dump() {
  const passed = results.filter((r) => r.ok).length
  console.log('ATTACH_JSON_BEGIN')
  console.log(JSON.stringify({ total: results.length, passed, failed: results.length - passed, results }))
  console.log('ATTACH_JSON_END')
}

main()
  .then(() => setTimeout(() => process.exit(0), 300))
  .catch((e) => {
    console.log('ATTACH_FATAL', e.stack || e.message)
    process.exit(1)
  })
