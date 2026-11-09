import {
  IExtendedPatternProvider,
  IStatusPatternProvider,
  StatusDetail,
  StatusPattern
} from './types'

/**
 * The legacy (family A, `@ist/core` singular) activity-detail vocabulary.
 *
 * ⚠️ We deliberately DO NOT import `@ist/core`'s types here — that would create
 * a reverse dependency from `@ist/adapters-core` (family B, plural) onto family
 * A. Instead we return STRUCTURALLY-COMPATIBLE string literals. The legacy
 * `IStatusPatternProvider.detectActivityDetail(content): ActivityDetail` in
 * family A is satisfied by any string, so these literals slot in cleanly.
 */
export type LegacyActivityDetail =
  | 'thinking'
  | 'compacting'
  | 'using_tools'

/**
 * A provider that additionally exposes the legacy `detectActivityDetail` method.
 *
 * This is the shape family-A consumers (e.g. smon's sbot) are typed against for
 * `IStatusPatternProvider` — 7 of 8 methods already match our family-B
 * `IStatusPatternProvider`; the only gap is `detectActivityDetail`, which this
 * bridge fills.
 */
export type LegacyCompatProvider = IStatusPatternProvider & {
  detectActivityDetail(content: string): string
}

/**
 * Map our (optional) `StatusDetail` to the legacy activity-detail vocabulary.
 *
 * Mapping (per de-Claude contract):
 *   'thinking'     -> 'thinking'
 *   'compacting'   -> 'compacting'
 *   'tool_running' -> 'using_tools'
 *   'hook_running' -> 'using_tools'
 *   null           -> 'thinking'   (safe default — never report idle here)
 */
export function mapStatusDetailToLegacy(detail: StatusDetail): LegacyActivityDetail {
  switch (detail) {
    case 'compacting':
      return 'compacting'
    case 'tool_running':
    case 'hook_running':
      return 'using_tools'
    case 'thinking':
    case null:
    default:
      return 'thinking'
  }
}

/**
 * Type guard: does this provider implement the extended `detectDetail`?
 */
function hasDetectDetail(
  p: IStatusPatternProvider
): p is IExtendedPatternProvider {
  return typeof (p as IExtendedPatternProvider).detectDetail === 'function'
}

/**
 * F-1 COMPATIBILITY BRIDGE.
 *
 * Wrap a family-B `IStatusPatternProvider` so it also satisfies the legacy
 * family-A `IStatusPatternProvider`, whose only extra requirement is
 * `detectActivityDetail(content): ActivityDetail`.
 *
 * The returned object delegates all 7 shared methods to `p` (preserving `p`'s
 * `this` binding) and synthesizes `detectActivityDetail` by:
 *   - if `p` is an IExtendedPatternProvider → mapping `p.detectDetail(content)`
 *     via {@link mapStatusDetailToLegacy};
 *   - otherwise → the safe 'thinking' fallback.
 *
 * @param p the family-B provider to adapt
 * @returns `p` augmented with a legacy `detectActivityDetail(content): string`
 */
export function toLegacyCompatProvider(
  p: IStatusPatternProvider
): LegacyCompatProvider {
  const detectActivityDetail = (content: string): string => {
    if (hasDetectDetail(p)) {
      return mapStatusDetailToLegacy(p.detectDetail(content))
    }
    return 'thinking'
  }

  return {
    get cliType(): string {
      return p.cliType
    },
    isThinking: (content: string): boolean => p.isThinking(content),
    isToolRunning: (content: string): boolean => p.isToolRunning(content),
    isHookRunning: (content: string): boolean => p.isHookRunning(content),
    isStopped: (content: string): boolean => p.isStopped(content),
    hasPermissionPrompt: (content: string): boolean =>
      p.hasPermissionPrompt(content),
    hasQuestionPrompt: (content: string): boolean =>
      p.hasQuestionPrompt(content),
    getPatterns: (): StatusPattern[] => p.getPatterns(),
    detectActivityDetail
  }
}
