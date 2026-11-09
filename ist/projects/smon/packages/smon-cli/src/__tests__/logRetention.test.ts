/**
 * Tests for logRetention (prune ~/.ist/smon/{logs,audit,escalations}).
 */
import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest'
import { mkdtempSync, mkdirSync, writeFileSync, utimesSync, existsSync, rmSync, symlinkSync, chmodSync, lstatSync } from 'fs'
import { join } from 'path'
import { tmpdir } from 'os'
import {
  pruneOldFiles,
  resolveRetentionDays,
  formatPruneResult,
  startRetention,
  DEFAULT_RETENTION_DAYS,
} from '../cli/logRetention.js'

const DAY = 24 * 60 * 60 * 1000
const NOW = Date.UTC(2026, 9, 3)

let base: string
function file(sub: string, name: string, ageDays: number, body = 'x'): string {
  const dir = join(base, sub)
  mkdirSync(dir, { recursive: true })
  const p = join(dir, name)
  writeFileSync(p, body)
  const t = new Date(NOW - ageDays * DAY)
  utimesSync(p, t, t)
  return p
}

beforeEach(() => { base = mkdtempSync(join(tmpdir(), 'smon-retention-')) })
afterEach(() => { rmSync(base, { recursive: true, force: true }) })

describe('resolveRetentionDays', () => {
  it('defaults to 30 when unset/empty/invalid', () => {
    const saved = process.env.SMON_LOG_RETENTION_DAYS // '0' via vitest env (isolation)
    try {
      expect(resolveRetentionDays()).toBe(0) // reads the env by default
      delete process.env.SMON_LOG_RETENTION_DAYS
      expect(resolveRetentionDays()).toBe(DEFAULT_RETENTION_DAYS)
    } finally {
      if (saved !== undefined) process.env.SMON_LOG_RETENTION_DAYS = saved
    }
    expect(resolveRetentionDays('')).toBe(30)
    expect(resolveRetentionDays('abc')).toBe(30)
  })
  it('0 or negative disables; positive integers pass through', () => {
    expect(resolveRetentionDays('0')).toBe(0)
    expect(resolveRetentionDays('-3')).toBe(0)
    expect(resolveRetentionDays('7')).toBe(7)
    expect(resolveRetentionDays(' 14 ')).toBe(14)
  })
  it('non-integers fall back to the default 30 (decimals, hex, exponent)', () => {
    for (const v of ['1.5', '0.5', '0x10', '1e3', '7d', '-1.5', 'Infinity']) {
      expect(resolveRetentionDays(v), v).toBe(30)
    }
  })
})

describe('pruneOldFiles', () => {
  it('deletes files older than the window in logs/audit/escalations only', () => {
    const oldLog = file('logs', 'smon-old.log', 31, '12345')
    const newLog = file('logs', 'smon-new.log', 29)
    const oldAudit = file('audit', 'audit-2026-08-01.jsonl', 60)
    const oldEsc = file('escalations', 'w-1.txt', 45)
    const oldPrompt = file('prompts', '2026-08-01.jsonl', 90) // out of scope
    mkdirSync(join(base, 'logs', 'subdir'))

    const r = pruneOldFiles({ baseDir: base, days: 30, now: NOW })
    expect(r.deleted).toBe(3)
    expect(r.bytes).toBe(5 + 1 + 1)
    expect(r.byDir).toEqual({ logs: 1, audit: 1, escalations: 1 })
    expect(existsSync(oldLog)).toBe(false)
    expect(existsSync(oldAudit)).toBe(false)
    expect(existsSync(oldEsc)).toBe(false)
    expect(existsSync(newLog)).toBe(true)
    expect(existsSync(oldPrompt)).toBe(true)
    expect(existsSync(join(base, 'logs', 'subdir'))).toBe(true)
  })

  it('never deletes a protected file (another running daemon\'s current log), even if old', () => {
    const live = file('logs', 'smon-live.log', 100)
    const dead = file('logs', 'smon-dead.log', 100)
    const r = pruneOldFiles({ baseDir: base, days: 30, now: NOW, protect: [live] })
    expect(r.deleted).toBe(1)
    expect(existsSync(live)).toBe(true)
    expect(existsSync(dead)).toBe(false)
  })

  it('a log still being written (fresh mtime) is kept regardless of its creation date', () => {
    const p = file('logs', 'smon-2026-01-01T00-00-00-000Z.log', 0)
    pruneOldFiles({ baseDir: base, days: 30, now: NOW })
    expect(existsSync(p)).toBe(true)
  })

  it('days=0 disables (nothing deleted)', () => {
    const p = file('logs', 'a.log', 365)
    const r = pruneOldFiles({ baseDir: base, days: 0, now: NOW })
    expect(r.deleted).toBe(0)
    expect(existsSync(p)).toBe(true)
    expect(formatPruneResult(r)).toContain('disabled')
  })

  it('symlinks (incl. broken) are neither followed, deleted, nor counted as errors', () => {
    const target = file('logs', 'old-target.log', 100)
    mkdirSync(join(base, 'audit'), { recursive: true })
    const good = join(base, 'audit', 'link.jsonl')
    const broken = join(base, 'audit', 'broken.jsonl')
    symlinkSync(target, good)
    symlinkSync(join(base, 'nowhere'), broken)
    const r = pruneOldFiles({ baseDir: base, days: 30, now: NOW, protect: [target] })
    expect(r.errors).toBe(0)
    expect(r.deleted).toBe(0)
    expect(lstatSync(good).isSymbolicLink()).toBe(true)
    expect(lstatSync(broken).isSymbolicLink()).toBe(true)
  })

  it('unreadable dir (EACCES) is reported with its cause; others still pruned', () => {
    if (process.getuid?.() === 0) return // root ignores permissions
    const old = file('logs', 'old.log', 100)
    file('audit', 'a.jsonl', 100)
    chmodSync(join(base, 'audit'), 0o000)
    try {
      const r = pruneOldFiles({ baseDir: base, days: 30, now: NOW })
      expect(existsSync(old)).toBe(false)
      expect(r.dirErrors).toEqual([expect.stringMatching(/^audit: EACCES/)])
      expect(formatPruneResult(r)).toMatch(/unreadable: audit: EACCES/)
    } finally {
      chmodSync(join(base, 'audit'), 0o755)
    }
  })

  it('per-file error: counted, first cause kept for the log line', () => {
    if (process.getuid?.() === 0) return
    file('escalations', 'a.txt', 100)
    file('escalations', 'b.txt', 100)
    chmodSync(join(base, 'escalations'), 0o555) // listable, but unlink → EACCES
    try {
      const r = pruneOldFiles({ baseDir: base, days: 30, now: NOW })
      expect(r.errors).toBe(2)
      expect(r.firstError).toMatch(/^EACCES /)
      expect(formatPruneResult(r)).toMatch(/errors=2 \(first: EACCES /)
    } finally {
      chmodSync(join(base, 'escalations'), 0o755)
    }
  })

  it('missing directories are fine', () => {
    const r = pruneOldFiles({ baseDir: join(base, 'nope'), days: 30, now: NOW })
    expect(r).toMatchObject({ deleted: 0, errors: 0, byDir: {}, dirErrors: [] })
  })
})

describe('startRetention', () => {
  it('prunes immediately, logs one line, then repeats on the interval', () => {
    vi.useFakeTimers({ toFake: ['setInterval', 'clearInterval'] })
    try {
      const logs: string[] = []
      file('logs', 'old.log', 400) // real Date.now() based: 400d old is always stale
      const h = startRetention({ baseDir: base, days: 30, log: (m) => logs.push(m), intervalMs: 1000 })
      expect(logs).toHaveLength(1)
      expect(logs[0]).toMatch(/^\[retention\] removed 1 file\(s\) older than 30d .*logs=1/)
      vi.advanceTimersByTime(1000)
      expect(logs).toHaveLength(2)
      expect(logs[1]).toMatch(/removed 0 file/)
      h.stop()
      vi.advanceTimersByTime(5000)
      expect(logs).toHaveLength(2)
    } finally {
      vi.useRealTimers()
    }
  })

  it('disabled: logs once, schedules nothing', () => {
    const logs: string[] = []
    startRetention({ baseDir: base, days: 0, log: (m) => logs.push(m) }).stop()
    expect(logs).toEqual(['[retention] disabled (SMON_LOG_RETENTION_DAYS=0)'])
  })

  it('re-evaluates the protected set on every run', () => {
    vi.useFakeTimers({ toFake: ['setInterval', 'clearInterval'] })
    try {
      const p = file('logs', 'live.log', 400)
      let protectedSet: string[] = [p]
      const h = startRetention({ baseDir: base, days: 30, log: () => {}, intervalMs: 1000, getProtected: () => protectedSet })
      expect(existsSync(p)).toBe(true)
      protectedSet = [] // daemon exited
      vi.advanceTimersByTime(1000)
      expect(existsSync(p)).toBe(false)
      h.stop()
    } finally {
      vi.useRealTimers()
    }
  })
})

describe('pruneOldFiles — concurrent prune (unlink ENOENT)', () => {
  it('a file removed by another daemon between readdir and unlink is ignored (not an error)', async () => {
    vi.resetModules()
    vi.doMock('fs', async (orig) => {
      const real = await orig<typeof import('fs')>()
      return { ...real, unlinkSync: (p: any) => { real.unlinkSync(p); real.unlinkSync(p) } } // 2nd call → ENOENT
    })
    try {
      const mod = await import('../cli/logRetention.js')
      file('logs', 'race.log', 100)
      const r = mod.pruneOldFiles({ baseDir: base, days: 30, now: NOW })
      expect(r.errors).toBe(0)
      expect(r.firstError).toBeUndefined()
    } finally {
      vi.doUnmock('fs')
      vi.resetModules()
    }
  })
})
