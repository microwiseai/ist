/**
 * F-1 legacy compatibility bridge unit tests.
 *
 * Verifies toLegacyCompatProvider() delegates all shared IStatusPatternProvider
 * methods and synthesizes detectActivityDetail() with the correct StatusDetail
 * → legacy-activity-detail mapping.
 */
import { describe, it, expect } from 'vitest'
import {
  IExtendedPatternProvider,
  IStatusPatternProvider,
  StatusDetail,
  StatusPattern,
  mapStatusDetailToLegacy,
  toLegacyCompatProvider
} from '../index'

/** Extended provider whose detectDetail() is configurable per instance. */
class ConfigurableExtended implements IExtendedPatternProvider {
  readonly cliType = 'cfg'
  constructor(private detail: StatusDetail) {}
  isThinking(c: string): boolean { return c.includes('think') }
  isToolRunning(c: string): boolean { return c.includes('tool') }
  isHookRunning(c: string): boolean { return c.includes('hook') }
  isStopped(c: string): boolean { return c.includes('stop') }
  hasPermissionPrompt(c: string): boolean { return c.includes('perm') }
  hasQuestionPrompt(c: string): boolean { return c.includes('question') }
  getPatterns(): StatusPattern[] {
    return [{ name: 'x', pattern: /x/, description: 'x' }]
  }
  detectDetail(_c: string): StatusDetail { return this.detail }
}

/** Basic provider WITHOUT detectDetail (plain IStatusPatternProvider). */
class BasicProvider implements IStatusPatternProvider {
  readonly cliType = 'basic'
  isThinking(): boolean { return false }
  isToolRunning(): boolean { return false }
  isHookRunning(): boolean { return false }
  isStopped(): boolean { return false }
  hasPermissionPrompt(): boolean { return false }
  hasQuestionPrompt(): boolean { return false }
  getPatterns(): StatusPattern[] { return [] }
}

describe('mapStatusDetailToLegacy', () => {
  it('maps thinking → thinking', () => {
    expect(mapStatusDetailToLegacy('thinking')).toBe('thinking')
  })
  it('maps compacting → compacting', () => {
    expect(mapStatusDetailToLegacy('compacting')).toBe('compacting')
  })
  it('maps tool_running → using_tools', () => {
    expect(mapStatusDetailToLegacy('tool_running')).toBe('using_tools')
  })
  it('maps hook_running → using_tools', () => {
    expect(mapStatusDetailToLegacy('hook_running')).toBe('using_tools')
  })
  it('maps null → thinking (safe default)', () => {
    expect(mapStatusDetailToLegacy(null)).toBe('thinking')
  })
})

describe('toLegacyCompatProvider', () => {
  it('exposes detectActivityDetail mapping each StatusDetail (extended provider)', () => {
    const cases: Array<[StatusDetail, string]> = [
      ['thinking', 'thinking'],
      ['compacting', 'compacting'],
      ['tool_running', 'using_tools'],
      ['hook_running', 'using_tools'],
      [null, 'thinking']
    ]
    for (const [detail, expected] of cases) {
      const compat = toLegacyCompatProvider(new ConfigurableExtended(detail))
      expect(compat.detectActivityDetail('any')).toBe(expected)
    }
  })

  it('falls back to thinking when provider has no detectDetail', () => {
    const compat = toLegacyCompatProvider(new BasicProvider())
    expect(compat.detectActivityDetail('any')).toBe('thinking')
  })

  it('delegates all shared IStatusPatternProvider methods to the wrapped provider', () => {
    const compat = toLegacyCompatProvider(new ConfigurableExtended('thinking'))
    expect(compat.cliType).toBe('cfg')
    expect(compat.isThinking('think')).toBe(true)
    expect(compat.isThinking('nope')).toBe(false)
    expect(compat.isToolRunning('tool')).toBe(true)
    expect(compat.isHookRunning('hook')).toBe(true)
    expect(compat.isStopped('stop')).toBe(true)
    expect(compat.hasPermissionPrompt('perm')).toBe(true)
    expect(compat.hasQuestionPrompt('question')).toBe(true)
    expect(compat.getPatterns()).toHaveLength(1)
  })

  it('satisfies the legacy shape: detectActivityDetail(content): string', () => {
    const compat = toLegacyCompatProvider(new ConfigurableExtended('tool_running'))
    const result: string = compat.detectActivityDetail('x')
    expect(typeof result).toBe('string')
  })
})
