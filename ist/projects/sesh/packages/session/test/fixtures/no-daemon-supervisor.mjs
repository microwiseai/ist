// Fake @ist/conpty-supervisor for the no-spawn read tests. State lives on globalThis.__fakeSupervisor:
//   mode 'down'   — nothing listens on the pipe: every connect() rejects (no supervisor running)
//   mode 'up'     — connect() succeeds; has()/list() answer from `sessions`
//   mode 'broken' — connect() succeeds; has()/list() reject with a NON-no-daemon error
export const state = (globalThis.__fakeSupervisor ??= { mode: 'down', sessions: [], connects: 0 });

export class PipeClient {
  constructor(opts) {
    this.opts = opts;
  }
  async connect() {
    state.connects++;
    if (state.mode === 'down') {
      throw Object.assign(new Error(`connect ENOENT ${this.opts?.path ?? '(default pipe)'}`), { code: 'ENOENT' });
    }
  }
  async has(name) {
    if (state.mode === 'broken') throw new Error('protocol version mismatch');
    return state.sessions.includes(name);
  }
  async list() {
    if (state.mode === 'broken') throw new Error('protocol version mismatch');
    return state.sessions.map((name, i) => ({ name, pid: 1000 + i }));
  }
  close() {}
}
