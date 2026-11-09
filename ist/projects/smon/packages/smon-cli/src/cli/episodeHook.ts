/**
 * episodeHook — learn when a watched session's waiting episode ends, without
 * modifying @ist/smon-core.
 *
 * SessionMonitor has no public "left waiting" callback, but it calls the
 * (public) `PromptCapturer.resetEpisode(session)` whenever a session is polled
 * as non-'waiting' or its 'waiting' screen is classified as active work (i.e.
 * the prompt is gone). SessionMonitor accepts a ready PromptCapturer instance
 * (`promptCapture: instance`, matched by instanceof), so we hand it a subclass
 * whose resetEpisode also fires `onEpisodeEnd(session)`.
 *
 * When prompt capture is OFF the subclass is inert and touches NO files: it is
 * given a no-op store (PromptCapturer uses `opts.store` before building its
 * own PromptCaptureStore, whose constructor would otherwise default to
 * ~/.ist/smon/prompts and prune it on start — ignoring SMON_PROMPTS_DIR);
 * onWaiting → null, onDecision → no-op. The original capture options (or
 * false) stay observable as `captureOptions`.
 *
 * Used by the audit dedupe (auditedHandler.reset): a prompt that reappears after
 * the previous one was resolved is a new event and must be recorded again.
 */

import type { PromptCapturer, PromptCapturerOptions } from '@ist/smon-core'
import type { PromptCore } from './promptCore.js'

/** Value for SessionMonitor's `promptCapture` option. */
export type MonitorPromptCapture = PromptCapturer | PromptCapturerOptions | false

export interface EpisodeCapture {
  /** Pass as SessionMonitor `promptCapture`. */
  capture: MonitorPromptCapture
  /** false → no episode hook (old smon-core / construction failed): the caller must not rely on onEpisodeEnd. */
  hooked: boolean
}

/** Store stand-in for capture-off capturers: never touches the filesystem. */
export function createNoopPromptStore(): Record<string, unknown> {
  return {
    dir: '(prompt capture off)',
    append: () => {},
    defer: () => {},
    dropped: 0,
  }
}

/**
 * Build the monitor's `promptCapture` value with the episode-end hook. When the
 * installed smon-core lacks PromptCapturer or construction fails, returns the
 * plain options/false with `hooked: false` (capture itself is unchanged).
 */
export function buildEpisodeCapturer(
  core: Pick<PromptCore, 'PromptCapturer'> | null,
  captureOptions: PromptCapturerOptions | false,
  onEpisodeEnd: (session: string) => void,
  log: (m: string) => void = () => {},
): EpisodeCapture {
  if (!core || typeof core.PromptCapturer !== 'function') return { capture: captureOptions, hooked: false }
  try {
    const Base = core.PromptCapturer as unknown as new (opts: PromptCapturerOptions) => PromptCapturer
    const enabled = captureOptions !== false
    class HookedCapturer extends Base {
      readonly captureOptions = captureOptions
      onWaiting(...args: Parameters<PromptCapturer['onWaiting']>): string | null {
        if (!enabled) return null
        return super.onWaiting(...args)
      }
      onDecision(...args: Parameters<PromptCapturer['onDecision']>): void {
        if (!enabled) return
        super.onDecision(...args)
      }
      resetEpisode(session: string): void {
        try { super.resetEpisode?.(session) } catch { /* never throw into the monitor */ }
        try { onEpisodeEnd(session) } catch { /* never throw into the monitor */ }
      }
    }
    const opts: PromptCapturerOptions = enabled
      ? { log, ...captureOptions } // same defaults SessionMonitor applies when it builds the capturer itself
      : ({ log, store: createNoopPromptStore() } as unknown as PromptCapturerOptions)
    return { capture: new HookedCapturer(opts), hooked: true }
  } catch {
    return { capture: captureOptions, hooked: false }
  }
}
