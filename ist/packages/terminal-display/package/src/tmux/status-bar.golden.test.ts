/**
 * GOLDEN TEST — tmux status bar strings incl. the profile · role identity segment.
 *
 * Locks:
 * - legacy (identity-less) status-right is byte-identical to the pre-feature string
 * - identity segment rendering for profile+role / profile-only / role-only / empty
 * - sanitization of externally-sourced values (tmux `#`, shell-active chars)
 * - the exact `tmux set-option` sequence emitted by applyTmuxStatusBar / applySessionDisplay
 */
import { describe, it, expect, beforeEach, afterAll, vi } from 'vitest'
import { TmuxBackend } from '@ist/terminal-backend'
import { argvRecorder, legacyArgv } from './__tests__/legacy-argv'
import { __setBackend } from './backend-bridge'
import {
  getTmuxStatusLeft,
  getTmuxStatusRight,
  applyTmuxStatusBar,
  formatStatusIdentity,
} from './status-bar'

// set-titles (global set-option) is not under test here — stub it out.
vi.mock('./set-titles', async (orig) => ({
  ...(await orig<typeof import('./set-titles')>()),
  setTitles: vi.fn(() => true),
}))

const LEGACY_RIGHT = '#[fg=yellow]Claude Code Session#[default] | %H:%M %d-%b'

// 0.4.0 seam: runArgv recorder. Assertions keep the LEGACY shell strings verbatim and compare
// against the argv bash parses out of them (legacyArgv) — i.e. byte-identical argv to tmux.
const { calls, exec: recorder } = argvRecorder()

beforeEach(() => {
  calls.length = 0
  __setBackend(new TmuxBackend({ prefix: '', exactMatch: false, quoteTarget: false, exec: recorder }))
})

afterAll(() => {
  __setBackend(undefined)
})

describe('formatStatusIdentity', () => {
  it('profile + role -> "profile · role"', () => {
    expect(formatStatusIdentity({ profile: 'demo-worker', role: 'worker' })).toBe('demo-worker · worker')
  })
  it('profile only', () => {
    expect(formatStatusIdentity({ profile: 'demo-worker' })).toBe('demo-worker')
  })
  it('role only', () => {
    expect(formatStatusIdentity({ role: 'manager' })).toBe('manager')
  })
  it('empty / whitespace / undefined -> ""', () => {
    expect(formatStatusIdentity()).toBe('')
    expect(formatStatusIdentity({})).toBe('')
    expect(formatStatusIdentity({ profile: '', role: '   ' })).toBe('')
  })
  it('escapes tmux # and drops shell-active / control chars', () => {
    expect(formatStatusIdentity({ profile: 'a#b', role: 'x"$`\\y\nz' })).toBe('a##b · xyz')
  })
})

describe('getTmuxStatusRight', () => {
  it('no identity -> byte-identical legacy string', () => {
    expect(getTmuxStatusRight('claude')).toBe(LEGACY_RIGHT)
    expect(getTmuxStatusRight('claude', {})).toBe(LEGACY_RIGHT)
    expect(getTmuxStatusRight('claude', { profile: '', role: undefined })).toBe(LEGACY_RIGHT)
  })
  it('profile + role -> identity segment prepended', () => {
    expect(getTmuxStatusRight('claude', { profile: 'demo-worker', role: 'worker' })).toBe(
      `#[fg=cyan,bold]demo-worker · worker#[default] | ${LEGACY_RIGHT}`
    )
  })
  it('profile only (no sessionRole) -> role omitted cleanly', () => {
    expect(getTmuxStatusRight('claude', { profile: 'plain' })).toBe(
      `#[fg=cyan,bold]plain#[default] | ${LEGACY_RIGHT}`
    )
  })
})

describe('applyTmuxStatusBar emitted commands', () => {
  it('sessionName left, profile · role right, right-length raised', async () => {
    await applyTmuxStatusBar('ist--foo', 'foo', 'claude', { profile: 'demo-worker', role: 'worker' })
    expect(calls).toEqual([
      'tmux set-option -t ist--foo status-left-length "40"',
      `tmux set-option -t ist--foo status-left "${getTmuxStatusLeft('foo', 'claude')}"`,
      'tmux set-option -t ist--foo status-right-length "80"',
      `tmux set-option -t ist--foo status-right "#[fg=cyan,bold]demo-worker · worker#[default] | ${LEGACY_RIGHT}"`,
    ].map(legacyArgv))
  })

  it('no identity -> legacy status-right', async () => {
    await applyTmuxStatusBar('ist--foo', 'foo', 'claude')
    expect(calls[3]).toEqual(legacyArgv(`tmux set-option -t ist--foo status-right "${LEGACY_RIGHT}"`))
  })
})

describe('applySessionDisplay threads profile/role to the status bar', () => {
  it('passes profile + role through', async () => {
    const { applySessionDisplay } = await import('../session/display')
    const result = await applySessionDisplay({
      sessionName: 'foo',
      cliType: 'claude',
      tmuxSession: 'ist--foo',
      profile: 'demo-worker',
      role: 'worker',
    })
    expect(result.tmuxStatusBar).toBe(true)
    expect(calls).toContainEqual(
      legacyArgv(`tmux set-option -t ist--foo status-right "#[fg=cyan,bold]demo-worker · worker#[default] | ${LEGACY_RIGHT}"`)
    )
  })

  it('without profile/role -> legacy status-right (no crash)', async () => {
    const { applySessionDisplay } = await import('../session/display')
    const result = await applySessionDisplay({ sessionName: 'foo', tmuxSession: 'ist--foo' })
    expect(result.tmuxStatusBar).toBe(true)
    expect(calls).toContainEqual(legacyArgv(`tmux set-option -t ist--foo status-right "${LEGACY_RIGHT}"`))
  })
})
