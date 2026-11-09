import { describe, it, expect } from 'vitest'
import { parseRole, planRoles, excludeSession, resolveSelfWatchOption, resolveSelfWatch, allowsManagerOnly } from '../cli/roles.js'
import { createApproveOnlyHandler, APPROVE_ONLY_PREFIX } from '../cli/approveOnlyHandler.js'

describe('parseRole', () => {
  it('defaults to both when absent', () => {
    expect(parseRole(undefined)).toBe('both')
    expect(parseRole('')).toBe('both')
    expect(parseRole(null)).toBe('both')
  })
  it('accepts the three roles case-insensitively', () => {
    expect(parseRole('approve')).toBe('approve')
    expect(parseRole(' Notify ')).toBe('notify')
    expect(parseRole('BOTH')).toBe('both')
  })
  it('rejects unknown roles', () => {
    expect(parseRole('watch')).toBeNull()
  })
})

describe('planRoles', () => {
  const base = { patterns: [] as string[], selfWatch: true }

  it('both: listed sessions in the both group, manager self-watched', () => {
    const p = planRoles({ ...base, sessions: ['w1', 'w2'], role: 'both', notifySession: 'mgr' })
    expect(p.groups).toEqual({ both: ['w1', 'w2'], approve: [], notify: [] })
    expect(p.selfWatch).toBe('mgr')
    expect(p.needsNotify).toBe(true)
  })

  it('notify: listed sessions in the notify group; never self-watch (no keys under role notify)', () => {
    const p = planRoles({ ...base, sessions: ['w1'], role: 'notify', notifySession: 'mgr' })
    expect(p.groups.notify).toEqual(['w1'])
    expect(p.selfWatch).toBeUndefined()
    expect(p.notes.join('\n')).toMatch(/self-watch ignored under role notify/)
  })

  it('QA MED-5: role notify drops the listed manager from every group', () => {
    const p = planRoles({ ...base, sessions: ['w1', 'mgr'], role: 'notify', notifySession: 'mgr' })
    expect(p.groups).toEqual({ both: [], approve: [], notify: ['w1'] })
    expect(p.notes.join('\n')).toMatch(/mgr: is the notify target → not watched \(role notify sends no keys/)
  })

  it('QA MED-4: self-watch off → listed/expanded manager is in no group (any role)', () => {
    for (const role of ['both', 'approve'] as const) {
      const p = planRoles({ ...base, selfWatch: false, sessions: ['mgr', 'w1', 'mgr'], role, notifySession: 'mgr' })
      expect(p.groups.approve.includes('mgr')).toBe(false)
      expect(p.groups[role]).toEqual(['w1'])
      expect(p.notes.filter((n) => n.startsWith('mgr: is the notify target'))).toHaveLength(1)
    }
  })

  it('approve: no notify target needed, no self-watch', () => {
    const p = planRoles({ ...base, sessions: ['w1'], role: 'approve' })
    expect(p.groups.approve).toEqual(['w1'])
    expect(p.needsNotify).toBe(false)
    expect(p.selfWatch).toBeUndefined()
  })

  it('approve with -n: still no self-watch (nothing in this daemon notifies)', () => {
    const p = planRoles({ ...base, sessions: ['w1'], role: 'approve', notifySession: 'mgr' })
    expect(p.selfWatch).toBeUndefined()
    expect(p.notes.join('\n')).toMatch(/self-watch skipped/)
  })

  it('the notify target listed explicitly is moved to approve (never notifies itself)', () => {
    const p = planRoles({ ...base, sessions: ['w1', 'mgr'], role: 'both', notifySession: 'mgr' })
    expect(p.groups.both).toEqual(['w1'])
    expect(p.groups.approve).toEqual(['mgr'])
    expect(p.selfWatch).toBeUndefined() // already watched explicitly, no lock-guarded duplicate
    expect(p.notes.join('\n')).toMatch(/mgr: listed and is the notify target/)
  })

  it('self-watch off (the default) leaves a note pointing at --self-watch', () => {
    const p = planRoles({ ...base, sessions: ['w1'], role: 'both', notifySession: 'mgr', selfWatch: false })
    expect(p.selfWatch).toBeUndefined()
    expect(p.notes.join('\n')).toMatch(/opt in with --self-watch/)
  })

  it('resolveSelfWatchOption: only an explicit true enables it', () => {
    expect(resolveSelfWatchOption(true)).toBe(true)
    expect(resolveSelfWatchOption(undefined)).toBe(false)
    expect(resolveSelfWatchOption(false)).toBe(false)
    expect(resolveSelfWatchOption('true')).toBe(false)
  })

  describe('resolveSelfWatch precedence: --[no-]self-watch > config selfWatch > off', () => {
    it.each([
      // cliValue, explicit, config → selfWatch, source
      [undefined, false, undefined, false, 'default'],
      [undefined, false, true, true, 'config'],
      [undefined, false, false, false, 'config'],
      [true, true, undefined, true, 'cli'],
      [true, true, false, true, 'cli'],
      [false, true, true, false, 'cli'], // --no-self-watch beats config true
      [false, true, undefined, false, 'cli'],
      // a value commander filled without the user typing it is NOT explicit
      [false, false, true, true, 'config'],
      [true, false, false, false, 'config'],
      [undefined, false, 'true', true, 'config'],
    ] as const)('cli=%j explicit=%j config=%j → %j (%s)', (cliValue, explicit, configValue, want, source) => {
      const r = resolveSelfWatch({ cliValue, explicit, configValue })
      expect(r.selfWatch).toBe(want)
      expect(r.source).toBe(source)
      expect(r.warning).toBeUndefined()
    })

    it('invalid config value → off with a warning', () => {
      const r = resolveSelfWatch({ cliValue: undefined, explicit: false, configValue: 'yes' })
      expect(r).toMatchObject({ selfWatch: false, source: 'default' })
      expect(r.warning).toMatch(/invalid config selfWatch/)
    })
  })

  describe('allowsManagerOnly (watch with no session argument)', () => {
    it.each([
      [0, true, 'mgr', 'both', true],
      [0, true, 'mgr', 'approve', true],
      [0, true, 'mgr', 'notify', false],
      [0, true, undefined, 'both', false],
      [0, false, 'mgr', 'both', false],
      [1, true, 'mgr', 'both', false],
    ] as const)('sessions=%d selfWatch=%j -n %j role=%s → %j', (sessionCount, selfWatch, notifySession, role, want) => {
      expect(allowsManagerOnly({ sessionCount, selfWatch, notifySession, role })).toBe(want)
    })

    it('config selfWatch=true alone (no flag) enables manager-only `smon watch -n mgr`', () => {
      const sw = resolveSelfWatch({ cliValue: undefined, explicit: false, configValue: true })
      expect(allowsManagerOnly({ sessionCount: 0, selfWatch: sw.selfWatch, notifySession: 'mgr', role: 'both' })).toBe(true)
      const p = planRoles({ sessions: [], patterns: [], role: 'both', notifySession: 'mgr', selfWatch: sw.selfWatch })
      expect(p.selfWatch).toBe('mgr')
    })

    it('config selfWatch=true + --no-self-watch → manager-only refused', () => {
      const sw = resolveSelfWatch({ cliValue: false, explicit: true, configValue: true })
      expect(allowsManagerOnly({ sessionCount: 0, selfWatch: sw.selfWatch, notifySession: 'mgr', role: 'both' })).toBe(false)
    })

    it('config selfWatch=true with workers → manager self-watched too', () => {
      const sw = resolveSelfWatch({ cliValue: undefined, explicit: false, configValue: true })
      const p = planRoles({ sessions: ['w1'], patterns: [], role: 'both', notifySession: 'mgr', selfWatch: sw.selfWatch })
      expect(p.groups.both).toEqual(['w1'])
      expect(p.selfWatch).toBe('mgr')
    })
  })

  it('wildcard patterns alone make the daemon notifying (self-watch on)', () => {
    const p = planRoles({ sessions: [], patterns: ['w*'], role: 'both', notifySession: 'mgr', selfWatch: true })
    expect(p.patterns).toEqual(['w*'])
    expect(p.needsNotify).toBe(true)
    expect(p.selfWatch).toBe('mgr')
  })

  it('wildcard patterns under role approve need no notify target', () => {
    const p = planRoles({ sessions: [], patterns: ['w*'], role: 'approve', selfWatch: true })
    expect(p.needsNotify).toBe(false)
  })

  describe('manager-only self-watch (a manager without workers)', () => {
    it.each(['both', 'approve'] as const)('no sessions + --self-watch -n mgr (role %s) → lock-guarded self-watch of mgr', (role) => {
      const p = planRoles({ sessions: [], patterns: [], role, notifySession: 'mgr', selfWatch: true })
      expect(p.selfWatch).toBe('mgr')
      expect(p.groups).toEqual({ both: [], approve: [], notify: [] })
      expect(p.needsNotify).toBe(false)
      expect(p.notes.join('\n')).toMatch(/manager-only self-watch: mgr/)
    })

    it('only the manager listed (smon watch mgr -n mgr --self-watch) → self-watch path, not the plain approve group', () => {
      const p = planRoles({ sessions: ['mgr', 'mgr'], patterns: [], role: 'both', notifySession: 'mgr', selfWatch: true })
      expect(p.selfWatch).toBe('mgr')
      expect(p.groups.approve).toEqual([])
      expect(p.notes.join('\n')).not.toMatch(/listed and is the notify target/)
    })

    it('without --self-watch the manager alone is still not watched', () => {
      const p = planRoles({ sessions: ['mgr'], patterns: [], role: 'both', notifySession: 'mgr', selfWatch: false })
      expect(p.selfWatch).toBeUndefined()
      expect(p.groups).toEqual({ both: [], approve: [], notify: [] })
    })

    it('role notify never self-watches, even alone', () => {
      const p = planRoles({ sessions: [], patterns: [], role: 'notify', notifySession: 'mgr', selfWatch: true })
      expect(p.selfWatch).toBeUndefined()
    })

    it('a worker or wildcard present → the existing rules apply (not manager-only)', () => {
      expect(planRoles({ sessions: ['w1', 'mgr'], patterns: [], role: 'both', notifySession: 'mgr', selfWatch: true }).groups.approve).toEqual(['mgr'])
      expect(planRoles({ sessions: ['w1'], patterns: [], role: 'approve', notifySession: 'mgr', selfWatch: true }).selfWatch).toBeUndefined()
      const w = planRoles({ sessions: [], patterns: ['w*'], role: 'both', notifySession: 'mgr', selfWatch: true })
      expect(w.selfWatch).toBe('mgr')
      expect(w.needsNotify).toBe(true)
      expect(w.notes.join('\n')).not.toMatch(/manager-only/)
    })
  })

  it('dedupes repeated sessions', () => {
    const p = planRoles({ ...base, sessions: ['w1', 'w1'], role: 'both', notifySession: 'mgr' })
    expect(p.groups.both).toEqual(['w1'])
  })
})

describe('excludeSession', () => {
  const expand = (_p: string) => ['smon-mgr', 'smon-mgr-a', 'smon-mgr-b']
  it('drops the notify target from pattern expansion', () => {
    expect(excludeSession(expand, 'smon-mgr')('smon-mgr*')).toEqual(['smon-mgr-a', 'smon-mgr-b'])
  })
  it('is a no-op without a notify target', () => {
    expect(excludeSession(expand, undefined)('smon-mgr*')).toHaveLength(3)
  })
})

describe('approve-only handler', () => {
  const state = {} as any
  const inner = (r: any) => ({ handlePermission: async () => r })

  it('passes an approved result through', async () => {
    const r = { action: 'approved', reason: 'rule', consecutiveApproves: 1 }
    const h = createApproveOnlyHandler(inner(r) as any)
    expect(await h.handlePermission('s', 'screen', state)).toBe(r)
  })

  it.each(['escalated', 'skipped', 'rejected'])('turns %s into a silent skip', async (action) => {
    const logs: string[] = []
    const h = createApproveOnlyHandler(inner({ action, reason: 'x', consecutiveApproves: 0 }) as any, (m) => logs.push(m))
    const out = await h.handlePermission('s', 'screen', state)
    expect(out.action).toBe('skipped')
    expect(out.reason).toBe(`${APPROVE_ONLY_PREFIX}:${action}:x`)
    expect(logs[0]).toMatch(/\[APPROVE-ONLY\] s: /)
  })
})
