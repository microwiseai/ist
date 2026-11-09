/**
 * MED-A (cross-version deadlock, 0.10.5): a 0.10.4 self-watcher only looks at
 * other daemons' `sessions` to decide whether to yield. A current daemon lists
 * its explicit entries on standby there too (legacy display field), while every
 * reader of this version still sees exactly what the daemon watches.
 */
import { describe, it, expect, vi, afterAll } from 'vitest'
import { readFileSync, rmSync } from 'fs'
import { join } from 'path'

const HOME = vi.hoisted(() => {
  // eslint-disable-next-line @typescript-eslint/no-require-imports
  const { mkdtempSync: mk } = require('fs') as typeof import('fs')
  const { tmpdir } = require('os') as typeof import('os')
  return mk(require('path').join(tmpdir(), 'smon-legacy-'))
})
vi.mock('os', async (orig) => ({ ...(await orig<typeof import('os')>()), homedir: () => HOME }))

import {
  saveState,
  cleanupState,
  watchingSessions,
  listRunningInstances,
  findInstancesBySession,
  isExplicitlyWatchedElsewhere,
  type SmonState,
  type SmonWatchEntries,
} from '../state/index.js'
import { registrationFor, legacySessions } from '../cli/watchSet.js'

afterAll(() => {
  try { cleanupState() } catch { /* gone */ }
  rmSync(HOME, { recursive: true, force: true })
})

/** 0.10.4 `isExplicitlyWatchedElsewhere` over the raw on-disk files (no entries / no normalization). */
function legacyIsExplicitlyWatchedElsewhere(session: string, selfPid: number, raw: SmonState[]): boolean {
  const onlySelf = (i: SmonState) => {
    const sw = i.roles?.selfWatch
    return !!sw && sw.status === 'active' && sw.session === session && !(i.roles?.approve ?? []).includes(session)
  }
  const find = raw.filter((i) => i.sessions.includes(session) ||
    i.sessions.some((s) => s.includes('*') && new RegExp('^' + s.replace(/\*/g, '.*') + '$').test(session)))
  return find.some((i) => i.pid !== selfPid && !onlySelf(i))
}

const rawOwnFile = (): SmonState => JSON.parse(readFileSync(join(HOME, '.ist', 'smon', `${process.pid}.json`), 'utf-8'))

describe('watchingSessions / legacySessions (pure)', () => {
  const entries: SmonWatchEntries = {
    patterns: [{ pattern: 'w-*', registeredAt: 1, sessions: ['w-1'] }],
    explicit: [{ session: 'mgr', registeredAt: 1, watching: false }, { session: 'x', registeredAt: 1, watching: true }],
  }
  it('current daemon: pattern matches + watched explicit + active self-watch; standby explicit excluded', () => {
    expect(watchingSessions({ sessions: ['ignored'], entries, roles: { primary: 'both', approve: [], selfWatch: { session: 'boss', status: 'active' } } }))
      .toEqual(['w-1', 'x', 'boss'])
    expect(watchingSessions({ sessions: [], entries, roles: { primary: 'both', approve: [], selfWatch: { session: 'boss', status: 'standby' } } }))
      .toEqual(['w-1', 'x'])
  })
  it('legacy daemon (no entries): its sessions as is', () => {
    expect(watchingSessions({ sessions: ['a', 'b'] })).toEqual(['a', 'b'])
  })
  it('legacySessions = watching + every explicit entry (standby included), deduped', () => {
    expect(legacySessions(['w-1', 'x'], entries)).toEqual(['w-1', 'x', 'mgr'])
  })
})

describe('MED-A: 0.10.4 reader sees a standby explicit and yields; this version is unchanged', () => {
  // A current daemon (this process) whose explicit watch of the manager is on
  // standby, because a 0.10.4 daemon (pid 1, never this process) self-watches it.
  const entries: SmonWatchEntries = { patterns: [], explicit: [{ session: 'mgr', registeredAt: 1000, watching: false }] }
  const LEGACY_PID = 1

  it('on disk: sessions lists the standby explicit → the 0.10.4 self-watcher yields', () => {
    saveState({ sessions: legacySessions([], entries), entries, notifySession: 'boss', interval: 1500, version: '0.10.5' })
    const raw = rawOwnFile()
    expect(raw.sessions).toEqual(['mgr'])
    expect(legacyIsExplicitlyWatchedElsewhere('mgr', LEGACY_PID, [raw])).toBe(true)
    // Before the fix (sessions = what is watched now = []): the 0.10.4 daemon never yielded.
    expect(legacyIsExplicitlyWatchedElsewhere('mgr', LEGACY_PID, [{ ...raw, sessions: [] }])).toBe(false)
  })

  it('readers of this version: sessions = what the daemon watches; ownership / lookups unchanged', () => {
    saveState({ sessions: legacySessions([], entries), entries, notifySession: 'boss', interval: 1500, version: '0.10.5' })
    const [inst] = listRunningInstances().filter((i) => i.pid === process.pid)
    expect(inst.sessions).toEqual([]) // standby is not "watching"
    expect(inst.entries).toEqual(entries)
    expect(registrationFor(inst, 'mgr')).toBe(1000) // entries-based, as before
    expect(findInstancesBySession('mgr').map((i) => i.pid)).toContain(process.pid) // via entries, as before
    expect(isExplicitlyWatchedElsewhere('mgr', LEGACY_PID)).toBe(true) // as before (entries)

    // Once it watches: same as watchedNow().
    const watching: SmonWatchEntries = { patterns: [], explicit: [{ session: 'mgr', registeredAt: 1000, watching: true }] }
    saveState({ sessions: legacySessions(['mgr'], watching), entries: watching, notifySession: 'boss', interval: 1500 })
    expect(listRunningInstances().find((i) => i.pid === process.pid)!.sessions).toEqual(['mgr'])
  })
})
