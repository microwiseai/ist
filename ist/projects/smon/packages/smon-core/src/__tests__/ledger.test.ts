import { describe, it, expect, beforeEach, afterEach } from 'vitest'
import { mkdtempSync, rmSync, readFileSync, existsSync, mkdirSync, writeFileSync, readdirSync, utimesSync } from 'fs'
import { tmpdir } from 'os'
import { join } from 'path'
import {
  LedgerStore,
  newEpisodeId,
  episodeTime,
  utcDay,
  redactWithHash,
  redactedLine,
  redactEvent,
  readLedgerEvents,
  readSnapshot,
  foldLedger,
  type LedgerEvent,
} from '../ledger.js'

const T0 = Date.UTC(2026, 9, 9, 23, 59, 0) // 2026-10-09T23:59Z
const fixedRand = (n: number) => new Uint8Array(n).fill(7)
const win = (text: string) => ({ text, lines: text.split('\n').length, method: 'diff' as const, hash: 'h1' })

describe('episode ids', () => {
  it('ep_<ULID> encodes the open time; day is UTC', () => {
    const ep = newEpisodeId(T0, fixedRand)
    expect(ep).toMatch(/^ep_[0-9A-HJKMNP-TV-Z]{26}$/)
    expect(episodeTime(ep)).toBe(T0)
    expect(utcDay(T0)).toBe('2026-10-09')
    expect(episodeTime('pd_7f3a91c2')).toBeNull()
    expect(newEpisodeId(T0 + 1, fixedRand) > ep).toBe(true) // sortable by time
  })
})

describe('redact-with-hash', () => {
  it('replaces only secret-looking lines with a stable hash; nothing truncated', () => {
    const long = 'x'.repeat(5000)
    const r = redactWithHash(`echo ok\nexport API_TOKEN=abc123\n${long}`)
    const lines = r.text.split('\n')
    expect(lines[0]).toBe('echo ok')
    expect(lines[1]).toBe(redactedLine('export API_TOKEN=abc123'))
    expect(lines[1]).toMatch(/^\[redacted:sha256:[0-9a-f]{8}\]$/)
    expect(lines[2]).toBe(long)
    expect(r.redacted).toBe(1)
    expect(redactWithHash('export API_TOKEN=abc123').text).toBe(lines[1]) // same secret → same marker
  })

  it('redactEvent covers command, window, reason, segments, line, reply text', () => {
    const s = 'curl -u admin:pw http://x'
    const ev = redactEvent({ ev: 'open', ep: 'ep_x', session: 'w', command: s, window: win(`Bash command\n${s}\nDo you want to proceed?`) } as LedgerEvent) as any
    expect(ev.command).toMatch(/^\[redacted:sha256:/)
    expect(ev.window.text.split('\n')[1]).toMatch(/^\[redacted:sha256:/)
    expect(ev.window.text.split('\n')[2]).toBe('Do you want to proceed?')
    expect(ev.redacted).toBe(2)
    const v = redactEvent({ ev: 'verdict', ep: 'e', by: 'gate', effect: 'none', reason: s, segments: [{ text: s, effect: 'none' }] }) as any
    expect(v.reason).toMatch(/^\[redacted/); expect(v.segments[0].text).toMatch(/^\[redacted/)
    const rp = redactEvent({ ev: 'reply', ep: 'e', actor: 'owner', kind: 'cancel', message: s }) as any
    expect(rp.message).toMatch(/^\[redacted/)
    expect(redactEvent({ ev: 'close', ep: 'e', outcome: 'approved', resolvedBy: 'human' }).redacted).toBeUndefined()
  })
})

describe('LedgerStore', () => {
  let dir: string
  let now: number
  const logs: string[] = []
  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), 'smon-ledger-'))
    now = T0
    logs.length = 0
  })
  afterEach(() => rmSync(dir, { recursive: true, force: true }))
  const store = (o: Record<string, unknown> = {}) => new LedgerStore({ dir, now: () => now, log: (m) => logs.push(m), ...o })

  it('events go to the file of the day the episode OPENED (even after midnight); ts filled', async () => {
    const s = store()
    const ep = newEpisodeId(T0, fixedRand)
    s.append({ ev: 'open', ep, session: 'w1', manager: 'm', cli: 'claude', tool: 'bash', command: 'ls', window: win('ls\nproceed?') })
    now = T0 + 2 * 60_000 // 2026-10-10
    s.append({ ev: 'close', ep, outcome: 'approved', resolvedBy: 'human', waitMs: 120000 })
    await s.flush()
    expect(readdirSync(dir).filter((f) => f.endsWith('.jsonl'))).toEqual(['2026-10-09.jsonl'])
    const lines = readFileSync(join(dir, '2026-10-09.jsonl'), 'utf-8').trim().split('\n').map((l) => JSON.parse(l))
    expect(lines.map((l) => l.ev)).toEqual(['open', 'close'])
    expect(lines[0].ts).toBe(new Date(T0).toISOString())
    expect(lines[1].ts).toBe(new Date(T0 + 120_000).toISOString())
  })

  it('snapshot: gz, redacted, path under snap/<open day>/; readable back', async () => {
    const s = store()
    const ep = newEpisodeId(T0, fixedRand)
    const rel = s.snapshot(ep, 'line1\npassword=hunter2\nEsc to cancel')!
    const rel2 = s.snapshot(ep, 'later', 'close')!
    expect(rel).toBe(`snap/2026-10-09/${ep}.txt.gz`)
    expect(rel2).toBe(`snap/2026-10-09/${ep}.close.txt.gz`)
    expect(s.snapshot('../evil', 'x')).toBeNull()
    await s.flush()
    const back = await readSnapshot(rel, dir)
    expect(back!.split('\n')[0]).toBe('line1')
    expect(back!.split('\n')[1]).toMatch(/^\[redacted:sha256:/)
    expect(await readSnapshot('snap/../../etc/passwd', dir)).toBeNull()
    expect(await readSnapshot(`snap/2026-10-09/missing.txt.gz`, dir)).toBeNull()
  })

  it('fold: open→escalate→close(manager); open→close(human); crashed open → unclosed; broken lines skipped', async () => {
    const s = store()
    const e1 = newEpisodeId(T0, fixedRand)
    const e2 = newEpisodeId(T0 + 1000, fixedRand)
    const e3 = newEpisodeId(T0 + 2000, fixedRand)
    s.append({ ev: 'open', ep: e1, session: 'w1', window: win('a'), snap: `snap/2026-10-09/${e1}.txt.gz` })
    s.append({ ev: 'verdict', ep: e1, by: 'gate', effect: 'none', reason: 'tierD:no-match', shadow: true })
    s.append({ ev: 'seen', ep: e1, seen: 3 })
    s.append({ ev: 'escalate', ep: e1, to: 'm', line: '[smon] PENDING …' })
    s.append({ ev: 'reply', ep: e1, actor: 'manager:m', kind: 'input', text: '1', enter: false, via: 'imessenger' })
    s.append({ ev: 'close', ep: e1, outcome: 'approved', resolvedBy: 'manager:m', answer: 'input', waitMs: 5000 })
    s.append({ ev: 'open', ep: e2, session: 'w2', window: win('b') })
    s.append({ ev: 'close', ep: e2, outcome: 'approved', resolvedBy: 'human' })
    s.append({ ev: 'open', ep: e3, session: 'w3', window: win('c') }) // writer "crashes" here
    await s.flush()
    writeFileSync(join(dir, '2026-10-09.jsonl'), readFileSync(join(dir, '2026-10-09.jsonl'), 'utf-8') + '{"ev":"clo\nnot json\n')

    const { events, broken } = await readLedgerEvents(dir)
    expect(broken).toBe(2)
    const eps = foldLedger(events)
    expect(eps.map((x) => x.ep)).toEqual([e1, e2, e3])
    const [a, b, c] = eps
    expect(a.seen).toBe(3)
    expect(a.escalations).toHaveLength(1)
    expect(a.replies[0].actor).toBe('manager:m')
    expect(a.close?.resolvedBy).toBe('manager:m')
    expect(a.snaps).toEqual([`snap/2026-10-09/${e1}.txt.gz`])
    expect(a.unclosed).toBe(false)
    expect(b.close?.resolvedBy).toBe('human')
    expect(c.unclosed).toBe(true)
    expect(c.session).toBe('w3')
    // close without open (open lost) → orphan, still reported
    const orphan = foldLedger([{ ev: 'close', ep: 'ep_lost', outcome: 'vanished', resolvedBy: 'unknown', ts: 'z' }])
    expect(orphan[0]).toMatchObject({ ep: 'ep_lost', orphan: true, unclosed: false })
  })

  it('readLedgerEvents day range filter', async () => {
    writeFileSync(join(dir, '2026-10-01.jsonl'), JSON.stringify({ ev: 'open', ep: 'e1', session: 's', window: win('x') }) + '\n')
    writeFileSync(join(dir, '2026-10-05.jsonl'), JSON.stringify({ ev: 'open', ep: 'e2', session: 's', window: win('x') }) + '\n')
    expect((await readLedgerEvents(dir, { sinceDay: '2026-10-02' })).events.map((e) => e.ep)).toEqual(['e2'])
    expect((await readLedgerEvents(dir, { untilDay: '2026-10-02' })).events.map((e) => e.ep)).toEqual(['e1'])
    expect((await readLedgerEvents(join(dir, 'missing'))).events).toEqual([])
  })

  it('retention: ledger > 180 d and snapshots > 30 d removed (at start and on demand)', async () => {
    writeFileSync(join(dir, '2026-04-01.jsonl'), '{}\n') // > 180 d before 10-09
    writeFileSync(join(dir, '2026-06-01.jsonl'), '{}\n') // kept
    for (const d of ['2026-09-01', '2026-09-20']) {
      mkdirSync(join(dir, 'snap', d), { recursive: true })
      writeFileSync(join(dir, 'snap', d, 'ep_a.txt.gz'), 'x')
    }
    const s = store()
    await s.flush()
    expect(existsSync(join(dir, '2026-04-01.jsonl'))).toBe(false)
    expect(existsSync(join(dir, '2026-06-01.jsonl'))).toBe(true)
    expect(existsSync(join(dir, 'snap', '2026-09-01'))).toBe(false)
    expect(existsSync(join(dir, 'snap', '2026-09-20'))).toBe(true)

    now = Date.UTC(2026, 9, 25)
    const r = await s.enforceRetention()
    expect(r.snapDirs).toBe(1)
    expect(existsSync(join(dir, 'snap', '2026-09-20'))).toBe(false)
  })

  it('daily ledger cap: further events of that day dropped, other days unaffected', async () => {
    const s = store({ maxLedgerDayBytes: 400 })
    const ep = newEpisodeId(T0, fixedRand)
    for (let i = 0; i < 10; i++) s.append({ ev: 'seen', ep, seen: i })
    const other = newEpisodeId(T0 + 86_400_000, fixedRand)
    s.append({ ev: 'seen', ep: other, seen: 1 })
    await s.flush()
    expect(readFileSync(join(dir, '2026-10-09.jsonl')).length).toBeLessThanOrEqual(400)
    expect(s.dropped).toBeGreaterThan(0)
    expect(existsSync(join(dir, '2026-10-10.jsonl'))).toBe(true)
    expect(logs.some((l) => l.includes('daily cap'))).toBe(true)
  })

  it('daily snapshot cap: oldest snapshots of the day removed first, newest kept', async () => {
    const s = store({ maxSnapDayBytes: 120 })
    const day = join(dir, 'snap', '2026-10-09')
    mkdirSync(day, { recursive: true })
    writeFileSync(join(day, 'ep_old.txt.gz'), Buffer.alloc(100))
    utimesSync(join(day, 'ep_old.txt.gz'), new Date(T0 - 60_000), new Date(T0 - 60_000))
    const ep = newEpisodeId(T0, fixedRand)
    s.snapshot(ep, 'new screen')
    await s.flush()
    expect(existsSync(join(day, 'ep_old.txt.gz'))).toBe(false)
    expect(existsSync(join(day, `${ep}.txt.gz`))).toBe(true)
  })

  it('never throws: malformed events, full queue, unwritable dir', async () => {
    const s = store({ maxPending: 2, retentionOnStart: false })
    expect(() => s.append(null as any)).not.toThrow()
    expect(() => s.append({ ev: 'open', ep: '../x' } as any)).not.toThrow()
    const ep = newEpisodeId(T0, fixedRand)
    for (let i = 0; i < 5; i++) s.append({ ev: 'seen', ep, seen: i })
    expect(s.dropped).toBe(3)
    await s.flush()

    const file = join(dir, 'a-file')
    writeFileSync(file, 'x')
    const bad = new LedgerStore({ dir: join(file, 'sub'), now: () => now, log: (m) => logs.push(m) })
    bad.append({ ev: 'seen', ep, seen: 1 })
    expect(bad.snapshot(ep, 'x')).toMatch(/^snap\//)
    await expect(bad.flush()).resolves.toBeUndefined()
    await expect(bad.enforceRetention()).resolves.toBeDefined()
    expect(logs.some((l) => l.includes('write failed'))).toBe(true)
  })
})
