import { describe, it, expect } from 'vitest'
import { hasVisibleMenu, hasQueuedInput, canFireApproval } from '../screenState.js'

describe('screenState (Layer A′ guards)', () => {
  describe('hasVisibleMenu', () => {
    it('detects numbered Yes menu', () => {
      expect(hasVisibleMenu('● Bash(git status)\n❯ 1. Yes\n  2. No')).toBe(true)
    })

    it('detects "Do you want to proceed?"', () => {
      expect(hasVisibleMenu('Do you want to proceed?')).toBe(true)
    })

    it('detects (y/n) prompt', () => {
      expect(hasVisibleMenu('Continue? (y/n)')).toBe(true)
    })

    it('detects Allow once / Don’t allow options', () => {
      expect(hasVisibleMenu("Allow once\nAlways allow\nDon't allow")).toBe(true)
    })

    it('returns false for plain output', () => {
      expect(hasVisibleMenu('just some build logs\ncompiling...')).toBe(false)
    })
  })

  describe('hasQueuedInput', () => {
    it('detects "Press up to edit queued messages"', () => {
      expect(hasQueuedInput('❯ Press up to edit queued messages')).toBe(true)
    })

    it('detects "N queued messages"', () => {
      expect(hasQueuedInput('● 3 queued messages')).toBe(true)
    })

    it('returns false for a clean menu', () => {
      expect(hasQueuedInput('❯ 1. Yes\n  2. No')).toBe(false)
    })
  })

  describe('canFireApproval', () => {
    it('allows firing when menu visible and input empty', () => {
      const gate = canFireApproval('● Bash(ls)\n❯ 1. Yes\n  2. No')
      expect(gate.ok).toBe(true)
    })

    it('suppresses firing when queued input present (even with a menu)', () => {
      const gate = canFireApproval('● Bash(ls)\n❯ 1. Yes\n❯ Press up to edit queued messages')
      expect(gate.ok).toBe(false)
      expect(gate.reason).toBe('queued-input-present')
    })

    it('suppresses firing when no visible menu', () => {
      const gate = canFireApproval('some random terminal output')
      expect(gate.ok).toBe(false)
      expect(gate.reason).toBe('no-visible-menu')
    })
  })
})
