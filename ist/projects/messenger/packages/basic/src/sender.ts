/**
 * @ist/basic-messenger - Main send functionality
 *
 * Thin wrapper around tmux + resolver.
 * Fire-and-forget semantics.
 */

import { SendOptions, SendResult, ResolverOptions } from './types'
import { SessionResolver } from './resolver'
import * as tmux from './tmux'
import { scope, reasonOf } from './eventLog.js'

export class BasicSender {
  private _resolver: SessionResolver

  constructor(options?: ResolverOptions) {
    this._resolver = new SessionResolver(options)
  }

  /**
   * Send message to session (fire-and-forget)
   */
  async send(target: string, message: string, options?: SendOptions): Promise<SendResult> {
    const submit = options?.submit ?? true
    const postPasteDelay = options?.postPasteDelay ?? 200

    // One event-log line per send (folded into an outer scope, e.g. a CLI command).
    return scope({ event: 'send', via: 'lib', to: target }, async (rec) => {
      if (options?.kind != null) rec.set({ kind: options.kind })
      try {
        // Resolve target
        const session = await this._resolver.resolve(target)
        if (!session) {
          rec.fail('no-session')
          return {
            success: false,
            error: `Session '${target}' not found`
          }
        }
        if (session.tmuxSession !== target) rec.set({ toTmux: session.tmuxSession })

        // Send
        if (submit) {
          await tmux.sendKeys(session.tmuxSession, message, { postPasteDelay })
        } else {
          await tmux.sendText(session.tmuxSession, message)
        }

        return { success: true }
      } catch (error) {
        const msg = error instanceof Error ? error.message : String(error)
        rec.fail(reasonOf(error))
        return {
          success: false,
          error: msg
        }
      }
    })
  }

  /**
   * Get resolver instance (for direct access)
   */
  get resolver(): SessionResolver {
    return this._resolver
  }
}

/**
 * Convenience function for one-shot send
 */
export async function send(
  target: string,
  message: string,
  options?: SendOptions & ResolverOptions
): Promise<SendResult> {
  const sender = new BasicSender(options)
  return sender.send(target, message, options)
}
