// Fake @ist/conpty-supervisor for tests/tmux.conpty.test.ts (loaded by ConPtyBackend through its
// `supervisorModule` option). State lives on globalThis.__fakeSup so the test can drive it.
const st = (globalThis.__fakeSup ??= {
  up: false,          // is a daemon listening on the pipe?
  sessions: new Set(),
  calls: [],          // [op, ...args]
})

export class PipeClient {
  constructor(opts) { this.opts = opts }
  async connect() {
    st.calls.push(['connect'])
    if (!st.up) throw new Error('connect ENOENT \\\\.\\pipe\\fake')
  }
  async has(n) { st.calls.push(['has', n]); return st.sessions.has(n) }
  async list() { st.calls.push(['list']); return [...st.sessions].map((name) => ({ name, pid: 1 })) }
  async capture(n) {
    st.calls.push(['capture', n])
    if (!st.sessions.has(n)) { const e = new Error(`session not found: ${n}`); e.code = 'SessionNotFoundError'; throw e }
    return { content: `screen of ${n}`, lineCount: 1, capturedAt: 0 }
  }
  async send(n, d, o) { st.calls.push(['send', n, d, o]) }
  async sendText(n, t, o) { st.calls.push(['sendText', n, t, o]) }
  async close() {}
}
