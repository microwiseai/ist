import { describe, it, expect } from 'vitest'
import { parseApproveKeyArgs, approveKeyOps, type ApproveKeyPlan } from './approveKey.js'

describe('parseApproveKeyArgs', () => {
  it('parses <session> <keys> with defaults (literal, no Enter)', () => {
    expect(parseApproveKeyArgs(['worker', 'y'])).toEqual({
      session: 'worker',
      keys: 'y',
      named: false,
      withEnter: false,
    })
  })

  it('parses --named and --enter in any order', () => {
    expect(parseApproveKeyArgs(['worker', 'Escape', '--named'])).toMatchObject({
      keys: 'Escape',
      named: true,
      withEnter: false,
    })
    expect(parseApproveKeyArgs(['--enter', 'worker', '2'])).toMatchObject({
      session: 'worker',
      keys: '2',
      named: false,
      withEnter: true,
    })
  })

  it('errors when session or keys is missing', () => {
    expect(parseApproveKeyArgs(['worker'])).toHaveProperty('error')
    expect(parseApproveKeyArgs(['--named'])).toHaveProperty('error')
  })
})

describe('approveKeyOps (delivery semantics)', () => {
  const plan = (p: Partial<ApproveKeyPlan>): ApproveKeyPlan => ({
    session: 's',
    keys: 'y',
    named: false,
    withEnter: false,
    ...p,
  })

  it('codex yes key: literal text, NO Enter', () => {
    expect(approveKeyOps(plan({ keys: 'y' }))).toEqual([{ op: 'text', arg: 'y' }])
  })

  it('named key (Escape): key op, NO Enter — fixes the literal-"Escape" bug', () => {
    expect(approveKeyOps(plan({ keys: 'Escape', named: true }))).toEqual([
      { op: 'key', arg: 'Escape' },
    ])
  })

  it('--enter appends an Enter op (parity with legacy text+Enter)', () => {
    expect(approveKeyOps(plan({ keys: '2', withEnter: true }))).toEqual([
      { op: 'text', arg: '2' },
      { op: 'enter' },
    ])
  })

  it('named + enter', () => {
    expect(approveKeyOps(plan({ keys: 'Enter', named: true, withEnter: true }))).toEqual([
      { op: 'key', arg: 'Enter' },
      { op: 'enter' },
    ])
  })
})
