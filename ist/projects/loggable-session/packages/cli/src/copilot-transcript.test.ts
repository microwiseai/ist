/**
 * Copilot transcript (events.jsonl) — parser, id resolution, and CLI wiring (show / tail / turn / turns).
 *
 * Fixture: src/__fixtures__/copilot-cp3-events.jsonl = win-copilot-poc results/raw/cp-3-events.jsonl
 * trimmed to the shown event types (system.message, model.*, usage, transformedContent removed).
 */
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest'
import * as fs from 'fs'
import * as os from 'os'
import * as path from 'path'
import {
  parseCopilotEvents,
  renderTranscript,
  tailTranscript,
  copilotTurns,
  selectTurn,
  selectTurns,
  resolveRunSessionId,
  findCopilotEvents,
} from './copilot-transcript'

const FIXTURE = fs.readFileSync(path.join(__dirname, '__fixtures__', 'copilot-cp3-events.jsonl'), 'utf-8')
const ID = '519830b5-bfe3-4e70-bb0d-c1abe1ecc2ec'

const tail = vi.hoisted(() => ({
  tailSessionViaBackend: vi.fn(),
  listSessionsViaBackend: vi.fn(async () => [] as string[]),
  captureScreen: vi.fn(),
  describeSession: vi.fn(),
  tailFromLogFile: vi.fn(),
  formatEndedHeader: vi.fn((name: string) => `Session '${name}' ended.`),
  trimTrailing: (t: string) => t.replace(/\s+$/, ''),
}))
vi.mock('@ist/loggable-tail', () => tail)

const turn = vi.hoisted(() => ({
  getTurn: vi.fn(async () => null),
  getTurns: vi.fn(async () => []),
  getTurnCount: vi.fn(() => 0),
  sessionExists: vi.fn(() => false),
}))
vi.mock('@ist/loggable-turn', () => turn)

describe('parseCopilotEvents', () => {
  it('reconstructs cp-3: 3 user prompts, 2 answers, 3 tool calls, 2 results, abort — in file order', () => {
    const e = parseCopilotEvents(FIXTURE)
    expect(e.map((x) => x.kind)).toEqual([
      'user', 'tool_call', 'tool_result', 'assistant',
      'user', 'tool_call', 'tool_result', 'assistant',
      'user', 'tool_call', 'abort',
    ])
    expect(e[0]).toMatchObject({ kind: 'user', text: expect.stringMatching(/^Run the shell command `Get-Content a\.txt/) })
    expect(e[1]).toMatchObject({ kind: 'tool_call', name: 'powershell' })
    expect((e[1] as any).args).toContain('"command":"Get-Content a.txt, b.txt | Measure-Object -Line"')
    expect(e[2]).toMatchObject({ kind: 'tool_result', success: true })
    expect((e[2] as any).text).toContain('Lines Words Characters')
    expect(e[3]).toMatchObject({ kind: 'assistant', text: 'The line count is 2.' })
    expect(e[10]).toMatchObject({ kind: 'abort', reason: 'user_initiated' })
  })

  it('skips corrupt / blank lines and excluded event types; never uses transformedContent', () => {
    const text = [
      '{"type":"system.message","data":{"content":"SECRET SYSTEM PROMPT"}}',
      '{not json',
      '',
      '{"type":"user.message","data":{"content":"hi","transformedContent":"<current_datetime>X</current_datetime> hi"},"timestamp":"2026-11-04T05:00:00.000Z"}',
      '{"type":"model.response","data":{"content":"raw model"}}',
      '{"type":"session.usage_record","data":{"tokens":5}}',
      '{"type":"assistant.message","data":{"content":"","encryptedContent":"ENC","reasoningOpaque":"OPAQUE","toolRequests":[]}}',
      '{"type":"assistant.message","data":{"content":"hello"}}',
      '{"type":"tool.execution_complete","data":{"success":false,"result":{"content":"boom"}}}',
      '{"type":"session.error","data":{"message":"rate limited"}}',
      '{"partial":',
    ].join('\n')
    const e = parseCopilotEvents(text)
    expect(e).toEqual([
      { kind: 'user', timestamp: '2026-11-04T05:00:00.000Z', text: 'hi' },
      { kind: 'assistant', timestamp: '', text: 'hello' },
      { kind: 'tool_result', timestamp: '', success: false, text: 'boom' },
      { kind: 'error', timestamp: '', message: 'rate limited' },
    ])
    const r = renderTranscript(e)
    for (const s of ['SECRET', 'current_datetime', 'raw model', 'ENC', 'OPAQUE']) expect(r).not.toContain(s)
  })

  it('accepts CRLF line endings (Windows)', () => {
    const e = parseCopilotEvents('{"type":"user.message","data":{"content":"a"}}\r\n{"type":"assistant.message","data":{"content":"b"}}\r\n')
    expect(e.map((x) => x.kind)).toEqual(['user', 'assistant'])
  })
})

describe('render / tail / turns', () => {
  const entries = parseCopilotEvents(FIXTURE)

  it('renders full text with role labels', () => {
    const r = renderTranscript(entries)
    expect(r).toMatch(/\] USER\nRun the shell command `Get-Content/)
    expect(r).toMatch(/\] TOOL powershell \{"command"/)
    expect(r).toMatch(/\] RESULT ok\n/)
    expect(r).toMatch(/\] ASSISTANT\nThe line count is 2\./)
    expect(r).toMatch(/\] ABORT user_initiated$/)
  })

  it('tailTranscript keeps the last N lines', () => {
    const t = tailTranscript(entries, 3)
    expect(t.split('\n')).toHaveLength(3)
    expect(t).toMatch(/ABORT user_initiated$/)
  })

  it('groups into turns; aborted last turn is not live', () => {
    const turns = copilotTurns(entries)
    expect(turns).toHaveLength(3)
    expect(turns[0]).toMatchObject({ number: 1, isLive: false })
    expect(turns[0].assistantMessage).toMatch(/^\[tool powershell\] .*\nThe line count is 2\.$/s)
    expect(turns[1].assistantMessage).toContain('Done. `c.txt` now contains `gamma`')
    expect(turns[2].assistantMessage).toContain('[aborted: user_initiated]')
    expect(turns[2].isLive).toBe(false)
  })

  it('a last turn with no answer yet is live', () => {
    const turns = copilotTurns(parseCopilotEvents('{"type":"user.message","data":{"content":"q"}}'))
    expect(turns).toEqual([{ number: 1, userMessage: 'q', assistantMessage: '', timestamp: '', isLive: true }])
  })

  it('selectTurn / selectTurns follow loggable-turn numbering', () => {
    const turns = copilotTurns(entries)
    expect(selectTurn(turns, 1)?.number).toBe(1)
    expect(selectTurn(turns, -1)?.number).toBe(3)
    expect(selectTurn(turns, 4)).toBeNull()
    expect(selectTurn(turns, -4)).toBeNull()
    expect(selectTurns(turns, { last: 2 }).map((t) => t.number)).toEqual([2, 3])
    expect(selectTurns(turns, { from: 1, to: 2 }).map((t) => t.number)).toEqual([1, 2])
  })
})

describe('session id → events.jsonl', () => {
  let root: string
  let logsDir: string
  let copilotHome: string

  function session(name: string, meta: object, runs: string[]) {
    const dir = path.join(logsDir, name)
    fs.mkdirSync(dir, { recursive: true })
    fs.writeFileSync(path.join(dir, 'metadata.json'), JSON.stringify(meta))
    for (const r of runs) fs.writeFileSync(path.join(dir, r), 'last screen only\n')
  }
  function events(id: string) {
    const d = path.join(copilotHome, 'session-state', id)
    fs.mkdirSync(d, { recursive: true })
    fs.writeFileSync(path.join(d, 'events.jsonl'), FIXTURE)
  }

  beforeEach(() => {
    root = fs.mkdtempSync(path.join(os.tmpdir(), 'cp-transcript-'))
    logsDir = path.join(root, '.ist', 'logs')
    copilotHome = path.join(root, '.copilot')
  })
  afterEach(() => fs.rmSync(root, { recursive: true, force: true }))

  it('per-run id (log_files[i].claude_session_id), run 1 = latest file', () => {
    session('s', {
      log_files: [
        { file: '2026-11-03_10-00-00.txt', claude_session_id: 'old-id' },
        { file: '2026-11-04_10-00-00.txt', claude_session_id: ID },
      ],
      claude_session_id: ID,
    }, ['2026-11-03_10-00-00.txt', '2026-11-04_10-00-00.txt'])
    expect(resolveRunSessionId('s', 1, { logsDir })).toBe(ID)
    expect(resolveRunSessionId('s', 2, { logsDir })).toBe('old-id')
    expect(resolveRunSessionId('s', 3, { logsDir })).toBeUndefined()
  })

  it('CLI-neutral field names win; top-level fallback for run 1; ist-- prefix stripped', () => {
    session('n', { log_files: [{ file: '2026-11-04_10-00-00.txt', cli_session_id: 'neutral', claude_session_id: 'legacy' }] }, ['2026-11-04_10-00-00.txt'])
    expect(resolveRunSessionId('ist--n', 1, { logsDir })).toBe('neutral')
    session('t', { session_id: 'top' }, ['2026-11-04_10-00-00.txt'])
    expect(resolveRunSessionId('t', 1, { logsDir })).toBe('top')
    expect(resolveRunSessionId('t', 2, { logsDir })).toBeUndefined()
  })

  it('rejects path-like ids; no events.jsonl → undefined (falls back to .txt)', () => {
    session('evil', { claude_session_id: '../../etc' }, ['2026-11-04_10-00-00.txt'])
    expect(resolveRunSessionId('evil', 1, { logsDir })).toBeUndefined()
    session('claude', { claude_session_id: 'no-copilot-state' }, ['2026-11-04_10-00-00.txt'])
    expect(findCopilotEvents('claude', 1, { logsDir, copilotHome })).toBeUndefined()
    expect(findCopilotEvents('missing', 1, { logsDir, copilotHome })).toBeUndefined()
  })

  it('finds events.jsonl when the copilot session-state exists', () => {
    session('cp', { claude_session_id: ID }, ['2026-11-04_10-00-00.txt'])
    events(ID)
    expect(findCopilotEvents('cp', 1, { logsDir, copilotHome })).toBe(path.join(copilotHome, 'session-state', ID, 'events.jsonl'))
  })
})

describe('CLI wiring (HOME → temp dir)', () => {
  let root: string
  let out: string
  let errs: string[]
  let exits: number[]
  const orig = { exit: process.exit, log: console.log, error: console.error, write: process.stdout.write, home: process.env.HOME }

  beforeEach(() => {
    root = fs.mkdtempSync(path.join(os.tmpdir(), 'cp-cli-'))
    process.env.HOME = root
    const dir = path.join(root, '.ist', 'logs', 'cp')
    fs.mkdirSync(dir, { recursive: true })
    fs.writeFileSync(path.join(dir, 'metadata.json'), JSON.stringify({ name: 'cp', log_files: [{ file: '2026-11-04_10-00-00.txt', claude_session_id: ID }], claude_session_id: ID }))
    fs.writeFileSync(path.join(dir, '2026-11-04_10-00-00.txt'), 'last screen only\n')
    const st = path.join(root, '.copilot', 'session-state', ID)
    fs.mkdirSync(st, { recursive: true })
    fs.writeFileSync(path.join(st, 'events.jsonl'), FIXTURE)

    out = ''
    errs = []
    exits = []
    console.log = vi.fn((...a: unknown[]) => { out += a.map(String).join(' ') + '\n' })
    console.error = vi.fn((...a: unknown[]) => { errs.push(a.map(String).join(' ')) })
    process.stdout.write = vi.fn((chunk: unknown) => { out += String(chunk); return true }) as never
    process.exit = vi.fn((code?: number) => { exits.push(code ?? 0); throw new Error(`process.exit(${code})`) }) as never
    for (const f of Object.values(tail)) if (vi.isMockFunction(f)) f.mockClear()
    for (const f of Object.values(turn)) if (vi.isMockFunction(f)) f.mockClear()
  })

  afterEach(() => {
    process.exit = orig.exit
    console.log = orig.log
    console.error = orig.error
    process.stdout.write = orig.write
    process.env.HOME = orig.home
    fs.rmSync(root, { recursive: true, force: true })
  })

  async function run(...args: string[]) {
    const { cli } = await import('./index')
    try {
      await cli.run(args)
    } catch {
      // process.exit throws
    }
  }

  it('tail on an ended copilot session → transcript tail instead of the last screen, rc=3', async () => {
    tail.tailSessionViaBackend.mockRejectedValue(new Error('no session'))
    tail.describeSession.mockResolvedValue({ state: 'ended', runs: 1 })
    await run('tail', 'cp', '-n', '4')
    expect(errs[0]).toBe("Session 'cp' ended. Last transcript (copilot events.jsonl):")
    expect(tail.tailFromLogFile).not.toHaveBeenCalled()
    expect(out.trimEnd().split('\n')).toHaveLength(4)
    expect(out).toMatch(/ABORT user_initiated\n$/)
    expect(exits[0]).toBe(3)
  })

  it('tail of a running copilot session stays the live screen', async () => {
    tail.tailSessionViaBackend.mockResolvedValue('live screen\n')
    await run('tail', 'cp')
    expect(out).toBe('live screen\n')
  })

  it('turns on a copilot session → events.jsonl turns (loggable-turn not consulted)', async () => {
    tail.describeSession.mockResolvedValue({ state: 'ended', runs: 1 })
    await run('turns', 'cp', '-n', '2')
    expect(turn.getTurns).not.toHaveBeenCalled()
    expect(out).toContain('Session: cp (3 turns total)')
    expect(out).toContain('=== Turn 2 ===')
    expect(out).toContain('Done. `c.txt` now contains `gamma`')
    expect(out).toContain('=== Turn 3 ===')
    expect(out).not.toContain('[LIVE]')
  })

  it('turn -3 on a copilot session → first turn', async () => {
    tail.describeSession.mockResolvedValue({ state: 'running', runs: 1 })
    await run('turn', 'cp', '-3')
    expect(out).toContain('=== Turn 1 ===')
    expect(out).toContain('The line count is 2.')
    expect(exits).toEqual([])
  })

  it('a non-copilot session keeps using loggable-turn', async () => {
    await run('turn', 'other', '1')
    expect(turn.sessionExists).toHaveBeenCalledWith('other')
    expect(errs[0]).toBe("Error: Session 'other' not found")
  })
})
