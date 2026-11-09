/**
 * In-memory ConPtyWire for tests (no supervisor, no pty, no daemon — D7: Linux never starts a real
 * supervisor). Records every wire call; `features`/`protocol` emulate the hello answer.
 */
import type { ConPtyWire, CreateWire, HelloWire, MetaWire } from './ConPtyCore.js'

export const ALL_FEATURES = [
  'sendText.bracketed',
  'send.keyName',
  'capture.joinWrapped',
  'capture.ansiLines',
  'log.raw',
  'log.rendered',
  'create.logFile',
  'subscribe.release',
]

export interface FakeWire extends ConPtyWire {
  calls: Array<[string, ...unknown[]]>
  sessions: Map<string, MetaWire & { screen: string; input: string[]; env?: Record<string, string>; command?: string; args?: string[] }>
  subs: Map<number, { name: string; onData: (c: string) => void; onExit?: (code: number) => void }>
  closed: boolean
  emit(name: string, chunk: string): void
  exit(name: string): void
}

function notFound(name: string): Error {
  return Object.assign(new Error(`session not found: ${name}`), { code: 'SessionNotFoundError' })
}

export function fakeWire(hello: Partial<HelloWire> | 'throw' = { protocol: 1, features: ALL_FEATURES }, opts: { releaseFn?: boolean } = {}): FakeWire {
  let subSeq = 0
  const w: FakeWire = {
    calls: [],
    sessions: new Map(),
    subs: new Map(),
    closed: false,
    async hello() {
      w.calls.push(['hello'])
      if (hello === 'throw') throw new Error('pipe broke')
      return { protocol: hello.protocol ?? 0, features: hello.features ?? [] }
    },
    async create(name: string, o: CreateWire) {
      w.calls.push(['create', name, o])
      if (w.sessions.has(name)) throw Object.assign(new Error(`session exists: ${name}`), { code: 'SessionExistsError' })
      const meta = { name, pid: 4242, cwd: o.cwd, createdAt: '2026-10-31T00:00:00.000Z', cols: o.cols ?? 80, rows: o.rows ?? 24 }
      w.sessions.set(name, { ...meta, screen: '', input: [], env: o.env, command: o.command, args: o.args })
      return { pid: 4242, meta }
    },
    async send(name, data, o) {
      w.calls.push(['send', name, data, ...(o ? [o] : [])])
      const s = w.sessions.get(name)
      if (!s) throw notFound(name)
      s.input.push(data)
    },
    async sendText(name, text, o) {
      w.calls.push(['sendText', name, text, ...(o ? [o] : [])])
      const s = w.sessions.get(name)
      if (!s) throw notFound(name)
      s.input.push(text)
    },
    async capture(name, o) {
      w.calls.push(['capture', name, o])
      const s = w.sessions.get(name)
      if (!s) throw notFound(name)
      return { content: s.screen, ...(o?.ansi ? { ansi: `\x1b[1m${s.screen}\x1b[0m` } : {}), lineCount: 0, capturedAt: 'x' }
    },
    async has(name) {
      w.calls.push(['has', name])
      return w.sessions.has(name)
    },
    async list() {
      w.calls.push(['list'])
      return [...w.sessions.values()].map(({ name, pid, cwd, createdAt, cols, rows }) => ({ name, pid, cwd, createdAt, cols, rows }))
    },
    async kill(name) {
      w.calls.push(['kill', name])
      if (!w.sessions.delete(name)) throw notFound(name)
    },
    async rename(name, newName, logFile?: string, title?: string) {
      w.calls.push(title !== undefined ? ['rename', name, newName, logFile, title] : ['rename', name, newName])
      const s = w.sessions.get(name)
      if (!s) throw notFound(name)
      w.sessions.delete(name)
      w.sessions.set(newName, { ...s, name: newName })
    },
    async subscribe(name, onData, onExit) {
      w.calls.push(['subscribe', name])
      if (!w.sessions.has(name)) throw notFound(name)
      const id = ++subSeq
      w.subs.set(id, { name, onData, onExit })
      if (opts.releaseFn === false) return undefined
      return async () => {
        w.calls.push(['unsubscribe', name, id])
        w.subs.delete(id)
      }
    },
    async logStart(name, file, format) {
      w.calls.push(['logStart', name, file, format])
      if (!w.sessions.has(name)) throw notFound(name)
    },
    async logStop(name, format) {
      w.calls.push(['logStop', name, ...(format ? [format] : [])])
      if (!w.sessions.has(name)) throw notFound(name)
    },
    close() {
      w.closed = true
    },
    emit(name, chunk) {
      for (const s of w.subs.values()) if (s.name === name) s.onData(chunk)
    },
    exit(name) {
      for (const [id, s] of w.subs) if (s.name === name) {
        w.subs.delete(id)
        s.onExit?.(0)
      }
    },
  }
  return w
}
