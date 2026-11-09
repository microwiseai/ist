import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest'
import { mkdtempSync, rmSync, readFileSync, existsSync, readdirSync, writeFileSync, promises as fsp } from 'node:fs'
import { tmpdir } from 'node:os'
import { spawnSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import { join } from 'node:path'
import {
  createAuditLogger,
  parseTier,
  readAudit,
  AUDIT_SCHEMA_VERSION,
  type AuditEntry,
} from '../index.js'

let dir: string

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'smon-audit-'))
  delete process.env.SMON_AUDIT_DISABLED
  delete process.env.SMON_AUDIT_DIR
})

afterEach(() => {
  rmSync(dir, { recursive: true, force: true })
  delete process.env.SMON_AUDIT_DISABLED
  delete process.env.SMON_AUDIT_DIR
})

function baseEntry(overrides: Partial<AuditEntry> = {}): AuditEntry {
  return {
    ts: '2026-09-13T10:20:30.000Z',
    session: 'worker-1',
    request: { type: 'read', target: 'file.ts' },
    decision: { action: 'approve', tier: 'tierD-safe', reason: 'tierD:safe:ok' },
    ...overrides,
  }
}

describe('createAuditLogger.record', () => {
  it('writes a well-formed JSONL line into a per-day file', async () => {
    const logger = createAuditLogger({ dir })
    logger.record(baseEntry())
    await logger.close()

    const file = join(dir, 'audit-2026-09-13.jsonl')
    expect(existsSync(file)).toBe(true)

    const contents = readFileSync(file, 'utf8')
    expect(contents.endsWith('\n')).toBe(true)

    const lines = contents.trim().split('\n')
    expect(lines).toHaveLength(1)

    const parsed = JSON.parse(lines[0])
    expect(parsed.session).toBe('worker-1')
    expect(parsed.request).toEqual({ type: 'read', target: 'file.ts' })
    expect(parsed.decision.action).toBe('approve')
  })

  it('appends multiple records as separate lines', async () => {
    const logger = createAuditLogger({ dir })
    logger.record(baseEntry())
    logger.record(baseEntry({ session: 'worker-2' }))
    await logger.flush()

    const file = join(dir, 'audit-2026-09-13.jsonl')
    const lines = readFileSync(file, 'utf8').trim().split('\n')
    expect(lines).toHaveLength(2)
    expect(JSON.parse(lines[1]).session).toBe('worker-2')
  })

  it('buckets by the date portion of the entry timestamp', async () => {
    const logger = createAuditLogger({ dir })
    logger.record(baseEntry({ ts: '2026-01-02T00:00:00.000Z' }))
    await logger.flush()
    expect(existsSync(join(dir, 'audit-2026-01-02.jsonl'))).toBe(true)
  })

  it('omits screenExcerpt by default (privacy)', async () => {
    const logger = createAuditLogger({ dir })
    logger.record(baseEntry({ screenExcerpt: 'secret line' }))
    await logger.flush()

    const file = join(dir, 'audit-2026-09-13.jsonl')
    const parsed = JSON.parse(readFileSync(file, 'utf8').trim())
    expect(parsed.screenExcerpt).toBeUndefined()
  })

  it('includes only the last ~20 lines of the screen when includeScreen=true', async () => {
    const logger = createAuditLogger({ dir, includeScreen: true })
    const screen = Array.from({ length: 50 }, (_, i) => `line-${i}`).join('\n')
    logger.record(baseEntry({ screenExcerpt: screen }))
    await logger.flush()

    const file = join(dir, 'audit-2026-09-13.jsonl')
    const parsed = JSON.parse(readFileSync(file, 'utf8').trim())
    const kept = parsed.screenExcerpt.split('\n')
    expect(kept).toHaveLength(20)
    expect(kept[0]).toBe('line-30')
    expect(kept[19]).toBe('line-49')
  })

  it('does not mutate the caller entry', async () => {
    const logger = createAuditLogger({ dir })
    const entry = baseEntry({ screenExcerpt: 'keep me on the caller object' })
    logger.record(entry)
    expect(entry.screenExcerpt).toBe('keep me on the caller object')
  })
})

describe('disabled logger is a no-op', () => {
  it('writes nothing when enabled=false', async () => {
    const logger = createAuditLogger({ dir, enabled: false })
    logger.record(baseEntry())
    await logger.close()
    expect(existsSync(dir) ? readdirSync(dir) : []).toHaveLength(0)
  })

  it('writes nothing when SMON_AUDIT_DISABLED=1', async () => {
    process.env.SMON_AUDIT_DISABLED = '1'
    const logger = createAuditLogger({ dir })
    logger.record(baseEntry())
    await logger.flush()
    expect(readdirSync(dir)).toHaveLength(0)
  })
})

describe('write failures never throw', () => {
  it('swallows errors when the target dir cannot be created', async () => {
    // Point at a path whose parent is a regular file → mkdir/append will fail.
    const filePath = join(dir, 'not-a-dir')
    // create a file at that path
    const logger0 = createAuditLogger({ dir })
    logger0.record(baseEntry())
    await logger0.flush()
    // now use a dir nested *under* an existing file to force EEXIST/ENOTDIR
    const brokenDir = join(dir, 'audit-2026-09-13.jsonl', 'nested')
    const logger = createAuditLogger({ dir: brokenDir })
    expect(() => logger.record(baseEntry())).not.toThrow()
    await expect(logger.close()).resolves.toBeUndefined()
    expect(logger.stats().droppedError).toBe(1)
    void filePath
  })
})

describe('parseTier', () => {
  it('maps known reason prefixes', () => {
    expect(parseTier('tierD:deny:xyz')).toBe('tierD-deny')
    expect(parseTier('tierD:rule:abc')).toBe('tierD-rule')
    expect(parseTier('tierD:safe:ok')).toBe('tierD-safe')
    expect(parseTier('tierB:something')).toBe('tierB')
    expect(parseTier('bot-first pass')).toBe('bot-first')
    expect(parseTier('circuit-open tripped')).toBe('circuit')
  })

  it('returns unknown for missing/empty reason', () => {
    expect(parseTier(undefined)).toBe('unknown')
    expect(parseTier('')).toBe('unknown')
  })

  it('returns other for unrecognized reasons', () => {
    expect(parseTier('totally custom reason')).toBe('other')
  })
})

function readLines(file: string): any[] {
  return readFileSync(file, 'utf8').trim().split('\n').map((l) => JSON.parse(l))
}

async function collect<T>(it: AsyncIterable<T>): Promise<T[]> {
  const out: T[] = []
  for await (const x of it) out.push(x)
  return out
}

describe('schema version (v)', () => {
  it('stamps v: 1 on every written record, overriding caller v', async () => {
    const logger = createAuditLogger({ dir })
    logger.record(baseEntry())
    logger.record(baseEntry({ v: 99 }))
    await logger.flush()
    const recs = readLines(join(dir, 'audit-2026-09-13.jsonl'))
    expect(AUDIT_SCHEMA_VERSION).toBe(1)
    expect(recs.map((r) => r.v)).toEqual([1, 1])
  })
})

describe("decision.action 'closed-externally'", () => {
  it('is accepted and persisted', async () => {
    const logger = createAuditLogger({ dir })
    logger.record(baseEntry({ decision: { action: 'closed-externally', reason: 'prompt gone' } }))
    await logger.flush()
    expect(readLines(join(dir, 'audit-2026-09-13.jsonl'))[0].decision.action).toBe('closed-externally')
  })
})

describe('non-blocking writer', () => {
  it('record() returns before any I/O happens', async () => {
    const logger = createAuditLogger({ dir })
    logger.record(baseEntry())
    // Nothing written synchronously.
    expect(existsSync(join(dir, 'audit-2026-09-13.jsonl'))).toBe(false)
    await logger.flush()
    expect(existsSync(join(dir, 'audit-2026-09-13.jsonl'))).toBe(true)
  })

  it('writes without an explicit flush (async drain is scheduled)', async () => {
    const logger = createAuditLogger({ dir })
    logger.record(baseEntry())
    await new Promise((r) => setTimeout(r, 100))
    expect(readLines(join(dir, 'audit-2026-09-13.jsonl'))).toHaveLength(1)
  })

  it('preserves order across many records and days', async () => {
    const logger = createAuditLogger({ dir })
    for (let i = 0; i < 200; i++) {
      logger.record(baseEntry({ session: `w-${i}`, ts: i % 2 ? '2026-09-13T00:00:00Z' : '2026-09-14T00:00:00Z' }))
    }
    await logger.flush()
    const a = readLines(join(dir, 'audit-2026-09-13.jsonl')).map((r) => r.session)
    const b = readLines(join(dir, 'audit-2026-09-14.jsonl')).map((r) => r.session)
    expect(a).toHaveLength(100)
    expect(b).toHaveLength(100)
    expect(a[0]).toBe('w-1')
    expect(a[99]).toBe('w-199')
    expect(b[0]).toBe('w-0')
    expect(logger.stats().written).toBe(200)
  })

  it('records enqueued during a drain are also flushed', async () => {
    const logger = createAuditLogger({ dir })
    logger.record(baseEntry({ session: 'a' }))
    const p = logger.flush()
    logger.record(baseEntry({ session: 'b' }))
    await p
    await logger.flush()
    expect(readLines(join(dir, 'audit-2026-09-13.jsonl')).map((r) => r.session)).toEqual(['a', 'b'])
  })

  it('bounded queue drops the oldest entries and counts them', async () => {
    const logger = createAuditLogger({ dir, maxQueue: 3 })
    for (let i = 0; i < 5; i++) logger.record(baseEntry({ session: `w-${i}` }))
    await logger.flush()
    expect(readLines(join(dir, 'audit-2026-09-13.jsonl')).map((r) => r.session)).toEqual(['w-2', 'w-3', 'w-4'])
    expect(logger.stats().droppedQueue).toBe(2)
  })

  it('record() never throws on unserialisable input', () => {
    const logger = createAuditLogger({ dir })
    const bad: any = baseEntry()
    bad.self = bad
    expect(() => logger.record(bad)).not.toThrow()
  })

  it('close() flushes and ignores later records', async () => {
    const logger = createAuditLogger({ dir })
    logger.record(baseEntry({ session: 'before' }))
    await logger.close()
    logger.record(baseEntry({ session: 'after' }))
    await logger.flush()
    expect(readLines(join(dir, 'audit-2026-09-13.jsonl')).map((r) => r.session)).toEqual(['before'])
  })

  it('disabled logger exposes resolved flush/close and zero stats', async () => {
    const logger = createAuditLogger({ dir, enabled: false })
    await expect(logger.flush()).resolves.toBeUndefined()
    await expect(logger.close()).resolves.toBeUndefined()
    expect(logger.stats()).toEqual({
      written: 0,
      droppedQueue: 0,
      droppedCap: 0,
      droppedError: 0,
      droppedOversize: 0,
      truncated: 0,
      droppedClosed: 0,
    })
    expect(() => logger.closeSync()).not.toThrow()
  })
})

describe('daily size cap', () => {
  afterEach(() => {
    delete process.env.SMON_AUDIT_DAILY_MAX_MB
  })

  it('drops writes beyond dailyMaxBytes for that day only', async () => {
    const lineBytes = Buffer.byteLength(JSON.stringify({ v: 1, id: 'xxxxxxxxxxxxxxxx-0', ...baseEntry() }) + '\n')
    const logger = createAuditLogger({ dir, dailyMaxBytes: lineBytes * 2 + 1 })
    for (let i = 0; i < 5; i++) logger.record(baseEntry())
    logger.record(baseEntry({ ts: '2026-09-14T00:00:00.000Z' }))
    await logger.flush()
    expect(readLines(join(dir, 'audit-2026-09-13.jsonl'))).toHaveLength(2)
    expect(readLines(join(dir, 'audit-2026-09-14.jsonl'))).toHaveLength(1)
    expect(logger.stats().droppedCap).toBe(3)
  })

  it('accounts for pre-existing file size', async () => {
    writeFileSync(join(dir, 'audit-2026-09-13.jsonl'), 'x'.repeat(1000) + '\n')
    const logger = createAuditLogger({ dir, dailyMaxBytes: 1010 })
    logger.record(baseEntry())
    await logger.flush()
    expect(logger.stats().droppedCap).toBe(1)
    expect(readFileSync(join(dir, 'audit-2026-09-13.jsonl'), 'utf8')).toBe('x'.repeat(1000) + '\n')
  })

  it('reads SMON_AUDIT_DAILY_MAX_MB', async () => {
    process.env.SMON_AUDIT_DAILY_MAX_MB = '0.0001' // ~104 bytes < one line
    const logger = createAuditLogger({ dir })
    logger.record(baseEntry())
    await logger.flush()
    expect(logger.stats().droppedCap).toBe(1)
  })
})

describe('readAudit', () => {
  function writeDay(day: string, lines: string[]) {
    writeFileSync(join(dir, `audit-${day}.jsonl`), lines.join('\n') + '\n')
  }

  it('round-trips records written by the logger', async () => {
    const logger = createAuditLogger({ dir })
    logger.record(baseEntry())
    await logger.flush()
    const recs = await collect(readAudit({ dir, from: '2026-09-13', to: '2026-09-13' }))
    expect(recs).toHaveLength(1)
    expect(recs[0].v).toBe(1)
    expect(recs[0].session).toBe('worker-1')
  })

  it('treats missing v as 0, passes unknown fields, skips broken lines', async () => {
    writeDay('2026-09-13', [
      JSON.stringify({ ...baseEntry(), extra: { a: 1 } }),
      '{not json',
      '',
      '[1,2]',
      'null',
      JSON.stringify({ ...baseEntry({ session: 'w2' }), v: 1 }),
    ])
    const recs = await collect(readAudit({ dir }))
    expect(recs).toHaveLength(2)
    expect(recs[0].v).toBe(0)
    expect(recs[0].extra).toEqual({ a: 1 })
    expect(recs[1].v).toBe(1)
    expect(recs[1].session).toBe('w2')
  })

  it('filters by day files and by ts within bounds (inclusive), oldest first', async () => {
    writeDay('2026-09-12', [JSON.stringify(baseEntry({ ts: '2026-09-12T23:00:00.000Z', session: 'd12' }))])
    writeDay('2026-09-13', [
      JSON.stringify(baseEntry({ ts: '2026-09-13T01:00:00.000Z', session: 'early' })),
      JSON.stringify(baseEntry({ ts: '2026-09-13T12:00:00.000Z', session: 'mid' })),
    ])
    writeDay('2026-09-15', [JSON.stringify(baseEntry({ ts: '2026-09-15T00:00:00.000Z', session: 'd15' }))])
    writeFileSync(join(dir, 'unrelated.txt'), 'x')

    const byDay = await collect(readAudit({ dir, from: '2026-09-13', to: '2026-09-15' }))
    expect(byDay.map((r) => r.session)).toEqual(['early', 'mid', 'd15'])

    const byTs = await collect(
      readAudit({ dir, from: '2026-09-13T12:00:00.000Z', to: new Date('2026-09-15T00:00:00.000Z') }),
    )
    expect(byTs.map((r) => r.session)).toEqual(['mid', 'd15'])

    const all = await collect(readAudit({ dir }))
    expect(all.map((r) => r.session)).toEqual(['d12', 'early', 'mid', 'd15'])
  })

  it('yields nothing for a missing directory', async () => {
    expect(await collect(readAudit({ dir: join(dir, 'nope') }))).toEqual([])
  })

  it('defaults to SMON_AUDIT_DIR', async () => {
    process.env.SMON_AUDIT_DIR = dir
    writeDay('2026-09-13', [JSON.stringify(baseEntry())])
    expect(await collect(readAudit({}))).toHaveLength(1)
  })
})

// ---------------------------------------------------------------------------
// QA fix round 1
// ---------------------------------------------------------------------------

const FILE_13 = () => join(dir, 'audit-2026-09-13.jsonl')

describe('closeSync (H1)', () => {
  it('writes the remaining queue synchronously', () => {
    const logger = createAuditLogger({ dir })
    logger.record(baseEntry({ session: 'a' }))
    logger.record(baseEntry({ session: 'b' }))
    logger.closeSync()
    // No await: must already be on disk.
    expect(readLines(FILE_13()).map((r) => r.session)).toEqual(['a', 'b'])
    expect(logger.stats().written).toBe(2)
  })

  it('respects the daily cap (including pre-existing size)', () => {
    writeFileSync(FILE_13(), 'x'.repeat(1000) + '\n')
    const logger = createAuditLogger({ dir, dailyMaxBytes: 1010 })
    logger.record(baseEntry())
    logger.closeSync()
    expect(readFileSync(FILE_13(), 'utf8')).toBe('x'.repeat(1000) + '\n')
    expect(logger.stats().droppedCap).toBe(1)
  })

  it('never throws on I/O failure', () => {
    writeFileSync(join(dir, 'file'), 'x')
    const logger = createAuditLogger({ dir: join(dir, 'file', 'nested') })
    logger.record(baseEntry())
    expect(() => logger.closeSync()).not.toThrow()
    expect(logger.stats().droppedError).toBe(1)
  })

  it('does not duplicate lines when called after an async flush', async () => {
    const logger = createAuditLogger({ dir })
    logger.record(baseEntry({ session: 'a' }))
    await logger.flush()
    logger.record(baseEntry({ session: 'b' }))
    logger.closeSync()
    await new Promise((r) => setTimeout(r, 30))
    expect(readLines(FILE_13()).map((r) => r.session)).toEqual(['a', 'b'])
  })
})

describe('record after close (L5)', () => {
  it('counts droppedClosed after close() and closeSync()', async () => {
    const l1 = createAuditLogger({ dir })
    await l1.close()
    l1.record(baseEntry())
    expect(l1.stats().droppedClosed).toBe(1)
    const l2 = createAuditLogger({ dir })
    l2.closeSync()
    l2.record(baseEntry())
    l2.record(baseEntry())
    expect(l2.stats().droppedClosed).toBe(2)
  })
})

describe('drain-tail race (M1)', () => {
  afterEach(() => {
    vi.restoreAllMocks()
  })

  // Inject a record() N microtasks after the (only) appendFile resolves —
  // i.e. after drain's last queue check, before its .finally clears
  // drainPromise. Without the re-schedule the entry is stranded until the
  // next record/flush. We assert WITHOUT calling flush().
  for (const depth of [1, 2, 3, 4, 5, 6]) {
    it(`entry recorded at microtask depth ${depth} after append is still written`, async () => {
      const logger = createAuditLogger({ dir })
      const orig = fsp.appendFile.bind(fsp)
      let injected = false
      vi.spyOn(fsp, 'appendFile').mockImplementation(((...args: Parameters<typeof fsp.appendFile>) => {
        const p = orig(...args)
        if (!injected) {
          injected = true
          void p.then(() => {
            let chain = Promise.resolve()
            for (let i = 1; i < depth; i++) chain = chain.then(() => {})
            void chain.then(() => logger.record(baseEntry({ session: 'late' })))
          })
        }
        return p
      }) as typeof fsp.appendFile)

      logger.record(baseEntry({ session: 'first' }))
      await new Promise((r) => setTimeout(r, 100))
      expect(readLines(FILE_13()).map((r) => r.session)).toEqual(['first', 'late'])
    })
  }
})

describe('UTC bucketing (M4)', () => {
  it('buckets offset timestamps by their UTC day', async () => {
    const logger = createAuditLogger({ dir })
    logger.record(baseEntry({ ts: '2026-09-14T01:00:00+09:00', session: 'kst' })) // = 09-13 16:00Z
    logger.record(baseEntry({ ts: '2026-09-13T20:00:00-05:00', session: 'est' })) // = 09-14 01:00Z
    await logger.flush()
    expect(readLines(FILE_13()).map((r) => r.session)).toEqual(['kst'])
    expect(readLines(join(dir, 'audit-2026-09-14.jsonl')).map((r) => r.session)).toEqual(['est'])
  })

  it('falls back to the YYYY-MM-DD prefix when ts is not parseable', async () => {
    const logger = createAuditLogger({ dir })
    logger.record(baseEntry({ ts: '2026-09-13 garbage' }))
    await logger.flush()
    expect(readLines(FILE_13())).toHaveLength(1)
  })

  it('falls back to today (UTC) for a junk ts', async () => {
    const logger = createAuditLogger({ dir })
    logger.record(baseEntry({ ts: 'not a date' }))
    await logger.flush()
    const today = new Date().toISOString().slice(0, 10)
    expect(existsSync(join(dir, `audit-${today}.jsonl`))).toBe(true)
  })
})

describe('cap stops the day (L2)', () => {
  it('drops a later small line once a larger one hit the cap', async () => {
    const small = Buffer.byteLength(JSON.stringify({ v: 1, id: 'xxxxxxxxxxxxxxxx-0', ...baseEntry() }) + '\n')
    const logger = createAuditLogger({ dir, dailyMaxBytes: small * 2 })
    logger.record(baseEntry({ session: 'ok' }))
    logger.record(baseEntry({ session: 'x'.repeat(500) })) // too big for remaining budget
    logger.record(baseEntry({ session: 'ok' })) // would fit, but the day is closed
    await logger.flush()
    logger.record(baseEntry({ session: 'ok' })) // later drain, same day
    await logger.flush()
    expect(readLines(FILE_13())).toHaveLength(1)
    expect(logger.stats().droppedCap).toBe(3)
  })
})

describe('option validation & line size (L3)', () => {
  for (const bad of [NaN, Infinity, -Infinity, 0, -1, 0.5]) {
    it(`maxQueue=${bad} falls back to the default`, async () => {
      const logger = createAuditLogger({ dir, maxQueue: bad })
      for (let i = 0; i < 5; i++) logger.record(baseEntry({ session: `w-${i}` }))
      await logger.flush()
      expect(readLines(FILE_13())).toHaveLength(5)
      expect(logger.stats().droppedQueue).toBe(0)
    })
  }

  it('falls back to a minimal record over maxLineBytes (default 64KB)', async () => {
    const logger = createAuditLogger({ dir })
    logger.record(baseEntry({ session: 'x'.repeat(70 * 1024) }))
    logger.record(baseEntry({ session: 'ok' }))
    await logger.flush()
    const recs = readLines(FILE_13())
    expect(recs.map((r) => r.session)).toEqual(['x'.repeat(256), 'ok'])
    expect(recs[0].truncated).toBe(true)
    expect(logger.stats().droppedOversize).toBe(0)
  })

  it('honours a custom maxLineBytes', async () => {
    const logger = createAuditLogger({ dir, maxLineBytes: 50 })
    logger.record(baseEntry())
    await logger.flush()
    expect(logger.stats().droppedOversize).toBe(1)
    expect(existsSync(FILE_13())).toBe(false)
  })
})

describe('serialise before evict (L4)', () => {
  it('an unserialisable entry does not evict a queued one', async () => {
    const logger = createAuditLogger({ dir, maxQueue: 1 })
    logger.record(baseEntry({ session: 'keep' }))
    const bad: any = baseEntry()
    bad.self = bad
    logger.record(bad)
    await logger.flush()
    expect(readLines(FILE_13()).map((r) => r.session)).toEqual(['keep'])
    expect(logger.stats().droppedQueue).toBe(0)
  })
})

describe('readAudit hardening (M2/M3, L6)', () => {
  beforeEach(() => {
    writeFileSync(FILE_13(), JSON.stringify(baseEntry()) + '\n')
  })

  for (const [name, bounds] of [
    ['Invalid Date from', { from: new Date('nope') }],
    ['Invalid Date to', { to: new Date(NaN) }],
    ['unparseable from', { from: 'yesterday-ish' }],
    ['unparseable to', { to: 'garbage' }],
    ['impossible day', { from: '2026-13-40' }],
  ] as const) {
    it(`${name} yields nothing (no throw, no widening)`, async () => {
      expect(await collect(readAudit({ dir, ...(bounds as any) }))).toEqual([])
    })
  }

  it('keeps a non-number v as-is; only missing v becomes 0', async () => {
    writeFileSync(
      FILE_13(),
      [JSON.stringify({ ...baseEntry(), v: 'x' }), JSON.stringify({ ...baseEntry(), v: null }), JSON.stringify(baseEntry())].join('\n') + '\n',
    )
    const recs = await collect(readAudit({ dir }))
    expect(recs.map((r) => r.v)).toEqual(['x', null, 0])
  })

  it('early break from the iterator does not throw', async () => {
    writeFileSync(FILE_13(), Array.from({ length: 50 }, () => JSON.stringify(baseEntry())).join('\n') + '\n')
    let n = 0
    for await (const _ of readAudit({ dir })) {
      void _
      if (++n === 2) break
    }
    expect(n).toBe(2)
  })
})

// ---------------------------------------------------------------------------
// QA fix round 2 + owner redact decision
// ---------------------------------------------------------------------------

describe('record id + inflight safety (H1\')', () => {
  it('writes a unique writer-owned id on every record', async () => {
    const logger = createAuditLogger({ dir })
    logger.record(baseEntry({ id: 'caller-id' }))
    logger.record(baseEntry())
    await logger.flush()
    const ids = readLines(FILE_13()).map((r) => r.id)
    expect(ids).toHaveLength(2)
    expect(new Set(ids).size).toBe(2)
    for (const id of ids) expect(id).toMatch(/^[0-9a-f]{16}-[0-9a-z]+$/)
    expect(ids).not.toContain('caller-id')
  })

  it('closeSync also writes the batch whose async append is in flight', async () => {
    const logger = createAuditLogger({ dir })
    let release!: () => void
    const gate = new Promise<void>((r) => (release = r))
    const orig = fsp.appendFile.bind(fsp)
    const spy = vi.spyOn(fsp, 'appendFile').mockImplementation((async (...args: Parameters<typeof fsp.appendFile>) => {
      await gate
      return orig(...args)
    }) as typeof fsp.appendFile)
    logger.record(baseEntry({ session: 'a' }))
    logger.record(baseEntry({ session: 'b' }))
    // Let drain take the batch and park in appendFile.
    while (spy.mock.calls.length === 0) await new Promise((r) => setTimeout(r, 1))
    logger.closeSync()
    expect(readLines(FILE_13()).map((r) => r.session)).toEqual(['a', 'b'])
    release()
    await logger.flush()
    vi.restoreAllMocks()
    // Async append lands too → duplicates on disk, deduped by the reader.
    expect(readLines(FILE_13())).toHaveLength(4)
    expect((await collect(readAudit({ dir }))).map((r) => r.session)).toEqual(['a', 'b'])
  })

  it('near-cap takeover: closeSync releases the in-flight reservation (no false droppedCap) (L4)', async () => {
    const one = Buffer.byteLength(JSON.stringify({ v: 1, id: 'xxxxxxxxxxxxxxxx-0', ...baseEntry() }) + '\n')
    const logger = createAuditLogger({ dir, dailyMaxBytes: one * 2 })
    let release!: () => void
    const gate = new Promise<void>((r) => (release = r))
    const orig = fsp.appendFile.bind(fsp)
    const spy = vi.spyOn(fsp, 'appendFile').mockImplementation((async (...args: Parameters<typeof fsp.appendFile>) => {
      await gate
      return orig(...args)
    }) as typeof fsp.appendFile)
    logger.record(baseEntry({ session: 'a' }))
    logger.record(baseEntry({ session: 'b' }))
    // drain has reserved exactly the full cap and parked in appendFile
    while (spy.mock.calls.length === 0) await new Promise((r) => setTimeout(r, 1))
    logger.closeSync()
    expect(logger.stats().droppedCap).toBe(0)
    expect(readLines(FILE_13()).map((r) => r.session)).toEqual(['a', 'b'])
    release()
    await logger.flush()
    vi.restoreAllMocks()
  })

  it('closeSync before the drain reaches appendFile does not duplicate', async () => {
    const logger = createAuditLogger({ dir })
    let release!: () => void
    const gate = new Promise<void>((r) => (release = r))
    const origMkdir = fsp.mkdir.bind(fsp)
    const spy = vi.spyOn(fsp, 'mkdir').mockImplementation((async (...args: Parameters<typeof fsp.mkdir>) => {
      await gate
      return origMkdir(...args)
    }) as typeof fsp.mkdir)
    logger.record(baseEntry({ session: 'a' }))
    while (spy.mock.calls.length === 0) await new Promise((r) => setTimeout(r, 1))
    logger.closeSync()
    release()
    await logger.flush()
    vi.restoreAllMocks()
    expect(readLines(FILE_13()).map((r) => r.session)).toEqual(['a'])
  })

  it('probe: child records 200, exits 2 ticks later with exit→closeSync → 200 records', () => {
    const script = join(dir, 'probe.mjs')
    const src = new URL('../index.ts', import.meta.url).href
    writeFileSync(
      script,
      `import { createAuditLogger } from ${JSON.stringify(src)}
const l = createAuditLogger({ dir: process.argv[2] })
process.on('exit', () => l.closeSync())
for (let i = 0; i < 200; i++) {
  l.record({ ts: '2026-09-13T10:00:00.000Z', session: 'w-' + i, request: { type: 'read' }, decision: { action: 'approve' } })
}
setImmediate(() => setImmediate(() => process.exit(0)))
`,
    )
    const out = join(dir, 'out')
    const r = spawnSync(process.execPath, ['--experimental-strip-types', '--no-warnings', script, out], {
      encoding: 'utf8',
    })
    expect(r.status).toBe(0)
    const lines = readFileSync(join(out, 'audit-2026-09-13.jsonl'), 'utf8').trim().split('\n').map((l) => JSON.parse(l))
    const sessions = new Set(lines.map((l: any) => l.session))
    const ids = new Set(lines.map((l: any) => l.id))
    expect(sessions.size).toBe(200)
    expect(ids.size).toBe(200)
  })
})

describe('readAudit dedupe', () => {
  it('drops repeated ids by default, keeps them with dedupe:false, never dedupes id-less records', async () => {
    const e = (id?: string) => JSON.stringify({ ...baseEntry(), ...(id ? { id } : {}) })
    writeFileSync(FILE_13(), [e('x-1'), e('x-1'), e(), e(), e('x-2')].join('\n') + '\n')
    writeFileSync(join(dir, 'audit-2026-09-14.jsonl'), e('x-2') + '\n')
    // Per-file set: x-2 in the 09-14 file is not a duplicate of 09-13's x-2.
    expect(await collect(readAudit({ dir }))).toHaveLength(5)
    expect(await collect(readAudit({ dir, dedupe: false }))).toHaveLength(6)
  })
})

describe('oversize shrinking (R1)', () => {
  it('drops screenExcerpt first and marks truncated', async () => {
    const logger = createAuditLogger({ dir, includeScreen: true, maxLineBytes: 1000 })
    logger.record(baseEntry({ screenExcerpt: 'y'.repeat(5000) }))
    await logger.flush()
    const [rec] = readLines(FILE_13())
    expect(rec.screenExcerpt).toBeUndefined()
    expect(rec.truncated).toBe(true)
    expect(rec.decision.reason).toBe('tierD:safe:ok')
    expect(logger.stats().truncated).toBe(1)
  })

  it('truncates long strings (incl. multibyte) to fit and keeps the decision', async () => {
    const logger = createAuditLogger({ dir, maxLineBytes: 1000 })
    logger.record(
      baseEntry({
        request: { type: 'bash', target: '가'.repeat(3000) },
        decision: { action: 'reject', reason: 'r'.repeat(3000), matchedPattern: 'p'.repeat(3000) },
      }),
    )
    await logger.flush()
    const raw = readFileSync(FILE_13(), 'utf8')
    expect(Buffer.byteLength(raw)).toBeLessThanOrEqual(1000)
    const [rec] = readLines(FILE_13())
    expect(rec.truncated).toBe(true)
    expect(rec.decision.action).toBe('reject')
    expect(rec.request.target.endsWith('…[truncated]')).toBe(true)
    expect(logger.stats().droppedOversize).toBe(0)
  })

  it('does not set truncated when the line fits', async () => {
    const logger = createAuditLogger({ dir })
    logger.record(baseEntry())
    await logger.flush()
    expect(readLines(FILE_13())[0].truncated).toBeUndefined()
  })

  it('writes a minimal record when shrinking strings is not enough (L5)', async () => {
    const logger = createAuditLogger({ dir, maxLineBytes: 1000 })
    logger.record(
      baseEntry({
        session: 's'.repeat(2000),
        manager: 'm'.repeat(2000),
        decision: { action: 'reject', tier: 'tierD-deny', reason: 'r'.repeat(2000) },
      }),
    )
    await logger.flush()
    const [rec] = readLines(FILE_13())
    expect(Object.keys(rec).sort()).toEqual(['decision', 'id', 'request', 'session', 'truncated', 'ts', 'v'])
    expect(rec.session).toBe('s'.repeat(256))
    expect(rec.request).toEqual({ type: 'read' })
    expect(rec.decision).toEqual({ action: 'reject', tier: 'tierD-deny' })
    expect(rec.truncated).toBe(true)
    expect(rec.v).toBe(1)
    expect(logger.stats().droppedOversize).toBe(0)
  })

  it('drops only when even the minimal record does not fit', async () => {
    const logger = createAuditLogger({ dir, maxLineBytes: 100 })
    logger.record(baseEntry({ session: 's'.repeat(300) }))
    await logger.flush()
    expect(logger.stats().droppedOversize).toBe(1)
    expect(existsSync(FILE_13())).toBe(false)
  })

  it('does not mutate caller request/decision when shrinking', () => {
    const logger = createAuditLogger({ dir, maxLineBytes: 600 })
    const entry = baseEntry({ decision: { action: 'skip', reason: 'r'.repeat(2000) } })
    logger.record(entry)
    expect(entry.decision.reason).toHaveLength(2000)
  })
})

describe('error accounting (R3b)', () => {
  afterEach(() => vi.restoreAllMocks())

  it('cap-dropped lines are not also counted as droppedError', async () => {
    const one = Buffer.byteLength(JSON.stringify({ v: 1, id: 'xxxxxxxxxxxxxxxx-0', ...baseEntry() }) + '\n')
    const logger = createAuditLogger({ dir, dailyMaxBytes: one + 5 })
    vi.spyOn(fsp, 'appendFile').mockRejectedValue(new Error('EIO'))
    logger.record(baseEntry())
    logger.record(baseEntry())
    logger.record(baseEntry())
    await logger.flush()
    expect(logger.stats().droppedCap).toBe(2)
    expect(logger.stats().droppedError).toBe(1)
  })

  it('a failed append releases its reservation (later lines still fit)', async () => {
    const one = Buffer.byteLength(JSON.stringify({ v: 1, id: 'xxxxxxxxxxxxxxxx-0', ...baseEntry() }) + '\n')
    const logger = createAuditLogger({ dir, dailyMaxBytes: one + 5 })
    const spy = vi.spyOn(fsp, 'appendFile').mockRejectedValueOnce(new Error('EIO'))
    logger.record(baseEntry({ session: 'lost' }))
    await logger.flush()
    spy.mockRestore()
    logger.record(baseEntry({ session: 'kept' }))
    await logger.flush()
    expect(readLines(FILE_13()).map((r) => r.session)).toEqual(['kept'])
  })
})

describe('readAudit bounds (R4)', () => {
  beforeEach(() => {
    writeFileSync(
      FILE_13(),
      [
        JSON.stringify(baseEntry({ ts: '2026-09-13T01:00:00.000Z', session: 'early' })),
        JSON.stringify(baseEntry({ ts: '2026-09-13T12:00:00.000Z', session: 'mid' })),
      ].join('\n') + '\n',
    )
  })

  for (const day of ['2026-02-30', '2026-02-29', '2026-04-31']) {
    it(`impossible day ${day} yields nothing`, async () => {
      expect(await collect(readAudit({ dir, from: day }))).toEqual([])
      expect(await collect(readAudit({ dir, to: day }))).toEqual([])
    })
  }

  it('accepts a real leap day', async () => {
    expect(await collect(readAudit({ dir, from: '2024-02-29' }))).toHaveLength(2)
  })

  it('accepts epoch-ms bounds', async () => {
    const recs = await collect(readAudit({ dir, from: Date.parse('2026-09-13T06:00:00.000Z'), to: Date.parse('2026-09-13T23:00:00.000Z') }))
    expect(recs.map((r) => r.session)).toEqual(['mid'])
  })

  for (const bad of [NaN, Infinity, 1e20]) {
    it(`numeric bound ${bad} yields nothing`, async () => {
      expect(await collect(readAudit({ dir, from: bad }))).toEqual([])
    })
  }
})

describe('redactTargets (owner decision B)', () => {
  const target = '/home/u/secret/file.ts'
  const sha = createHash('sha256').update(target, 'utf8').digest('hex').slice(0, 12)

  afterEach(() => {
    delete process.env.SMON_AUDIT_REDACT
  })

  it('default off: target written verbatim, no targetInfo', async () => {
    const logger = createAuditLogger({ dir })
    logger.record(baseEntry({ request: { type: 'read', target } }))
    await logger.flush()
    const [rec] = readLines(FILE_13())
    expect(rec.request).toEqual({ type: 'read', target })
  })

  it('on: target replaced by targetInfo {length, sha256(12)}', async () => {
    const logger = createAuditLogger({ dir, redactTargets: true })
    const entry = baseEntry({ request: { type: 'read', target } })
    logger.record(entry)
    await logger.flush()
    const [rec] = readLines(FILE_13())
    expect(rec.request).toEqual({ type: 'read', targetInfo: { length: target.length, sha256: sha } })
    expect(readFileSync(FILE_13(), 'utf8')).not.toContain('secret')
    expect(entry.request.target).toBe(target) // caller untouched
  })

  it('SMON_AUDIT_REDACT=1 turns it on; explicit false overrides env', async () => {
    process.env.SMON_AUDIT_REDACT = '1'
    const on = createAuditLogger({ dir })
    on.record(baseEntry({ request: { type: 'read', target } }))
    await on.flush()
    const off = createAuditLogger({ dir, redactTargets: false })
    off.record(baseEntry({ request: { type: 'read', target } }))
    await off.flush()
    const [a, b] = readLines(FILE_13())
    expect(a.request.target).toBeUndefined()
    expect(a.request.targetInfo.sha256).toBe(sha)
    expect(b.request.target).toBe(target)
  })

  it('on (D1): reason / matchedPattern become reasonInfo / matchedPatternInfo; action & tier verbatim', async () => {
    const reason = 'tierD:rule:rm -rf /home/u/secret'
    const pattern = 'rm -rf *secret*'
    const h = (s: string) => createHash('sha256').update(s, 'utf8').digest('hex').slice(0, 12)
    const logger = createAuditLogger({ dir, redactTargets: true })
    const entry = baseEntry({
      request: { type: 'bash', target },
      decision: { action: 'reject', tier: 'tierD-rule', reason, matchedPattern: pattern },
    })
    logger.record(entry)
    await logger.flush()
    const [rec] = readLines(FILE_13())
    expect(rec.decision).toEqual({
      action: 'reject',
      tier: 'tierD-rule',
      reasonInfo: { length: reason.length, sha256: h(reason) },
      matchedPatternInfo: { length: pattern.length, sha256: h(pattern) },
    })
    expect(readFileSync(FILE_13(), 'utf8')).not.toContain('secret')
    expect(entry.decision.reason).toBe(reason) // caller untouched
  })

  it('off: reason / matchedPattern verbatim, no *Info fields', async () => {
    const logger = createAuditLogger({ dir })
    logger.record(baseEntry({ decision: { action: 'reject', tier: 't', reason: 'r1', matchedPattern: 'p1' } }))
    await logger.flush()
    expect(readLines(FILE_13())[0].decision).toEqual({ action: 'reject', tier: 't', reason: 'r1', matchedPattern: 'p1' })
  })

  it('length counts UTF-16 code units', async () => {
    const logger = createAuditLogger({ dir, redactTargets: true })
    logger.record(baseEntry({ request: { type: 'read', target: '😀가' } })) // 2 + 1 code units
    await logger.flush()
    expect(readLines(FILE_13())[0].request.targetInfo.length).toBe(3)
  })

  it('on: entries without a target are unchanged', async () => {
    const logger = createAuditLogger({ dir, redactTargets: true })
    logger.record(baseEntry({ request: { type: 'list' } }))
    await logger.flush()
    expect(readLines(FILE_13())[0].request).toEqual({ type: 'list' })
  })
})
