import { BaseCliHost } from '@ist/cli-host-core'
import type { ICliHost } from '@ist/cli-host-core'
import type { ApprovalKeyMap, IStatusPatternProvider, StartupPromptHandler } from './types'

/**
 * Legacy adapter interface = `ICliHost` (launch + display, owned by
 * `@ist/cli-host-core`) + the legacy detection/response members.
 *
 * Kept for the compatibility period (design 10 §5.2). New code that only
 * launches or displays a CLI should depend on `ICliHost` from
 * `@ist/cli-host-core` instead.
 */
export interface IAICliAdapter extends ICliHost {
  /** @deprecated detection domain — moves to @ist/detection-<cli>. */
  getStatusPatternProvider(): IStatusPatternProvider

  /**
   * Get startup prompt handlers for this CLI (optional)
   * Used to automatically handle interactive prompts during CLI startup
   * (e.g., update prompts, trust prompts)
   * @deprecated response domain — moves to @ist/response-<cli>.
   */
  getStartupPromptHandlers?(): StartupPromptHandler[]

  /**
   * Get the approval-key map for this CLI (optional).
   *
   * Returns the keystroke sequences an auto-approver should send to accept,
   * accept-and-remember, or reject a pending permission prompt. `content` (the
   * current terminal buffer) lets adapters choose keys that depend on the
   * specific prompt variant (e.g. exec vs. apply_patch).
   * @deprecated response domain — moves to @ist/response-<cli>.
   */
  getApprovalKeys?(content?: string): ApprovalKeyMap
}

/**
 * Base adapter = `BaseCliHost` (launch/display behaviour, unchanged) + legacy
 * detection/response defaults.
 *
 * Extend this class to create legacy adapters. For the compatibility wrappers
 * `@ist/adapters-<cli>`, prefer extending the `@ist/cli-host-<cli>` class and
 * adding the legacy members (see projects/cli-host/MIGRATION-per-cli.md).
 */
export abstract class BaseAdapter extends BaseCliHost implements IAICliAdapter {
  /** @deprecated detection domain — moves to @ist/detection-<cli>. */
  protected abstract readonly statusPatternProvider: IStatusPatternProvider

  /** @deprecated detection domain — moves to @ist/detection-<cli>. */
  getStatusPatternProvider(): IStatusPatternProvider {
    return this.statusPatternProvider
  }

  /**
   * Default returns empty array (no prompts to handle).
   * @deprecated response domain — moves to @ist/response-<cli>.
   */
  getStartupPromptHandlers(): StartupPromptHandler[] {
    return []
  }
}
