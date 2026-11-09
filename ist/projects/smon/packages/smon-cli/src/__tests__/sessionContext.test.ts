import { describe, it, expect, vi } from 'vitest'
import { createCliNeutralSessionContextResolver, iseshWorkspace } from '../cli/sessionContext.js'

describe('iseshWorkspace', () => {
  it('reads workspace from `isesh show <name>` JSON (alias-normalised)', () => {
    const run = vi.fn(() => JSON.stringify({ name: 'w1', profile: 'p', workspace: '/repo/a/' }))
    expect(iseshWorkspace('ist--w1', run)).toBe('/repo/a')
    expect(run).toHaveBeenCalledWith('isesh', ['show', 'w1'])
  })
  it('undefined on failure / relative / missing workspace', () => {
    expect(iseshWorkspace('w', () => { throw new Error('x') })).toBeUndefined()
    expect(iseshWorkspace('w', () => '{"workspace":"rel"}')).toBeUndefined()
    expect(iseshWorkspace('w', () => '{}')).toBeUndefined()
  })
})

describe('createCliNeutralSessionContextResolver', () => {
  const rp = (p: string) => p
  it('claude session: isesh workspace + own scratchpad (smon-approval resolver)', () => {
    const r = createCliNeutralSessionContextResolver({
      workspaceOf: () => '/repo/a',
      scratchpadResolver: () => ({ workspace: '/repo/a', scratchpad: '/tmp/claude-1000/-repo-a/id/scratchpad', realpath: rp }),
      realpath: null,
    })
    expect(r('w1')).toEqual({ workspace: '/repo/a', scratchpad: '/tmp/claude-1000/-repo-a/id/scratchpad', realpath: rp })
  })
  it('codex session (no Claude record): workspace from isesh only, realpath kept', () => {
    const r = createCliNeutralSessionContextResolver({ workspaceOf: () => '/repo/c', scratchpadResolver: () => undefined, realpath: rp })
    expect(r('cx')).toEqual({ workspace: '/repo/c', realpath: rp })
  })
  it('nothing known → undefined; cached per session (failures too)', () => {
    const ws = vi.fn(() => undefined)
    let t = 0
    const r = createCliNeutralSessionContextResolver({ workspaceOf: ws, scratchpadResolver: null, realpath: null, now: () => t })
    expect(r('x')).toBeUndefined()
    expect(r('x')).toBeUndefined()
    expect(ws).toHaveBeenCalledTimes(1)
    t = 61_000
    r('x')
    expect(ws).toHaveBeenCalledTimes(2)
  })
})
