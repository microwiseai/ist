import { StartupPromptHandler, StartupHandlerOptions, StartupHandlerResult, StartupIO, StartupResponse } from './types'
import { getHandlers, hasHandlers } from './handlers'
import { normalizeScreen, SELECTION_LINE } from './screen'

const KEY_ALIASES: Record<string, string> = {
  esc: 'Escape',
  return: 'Enter',
  arrowup: 'Up',
  arrowdown: 'Down',
  arrowleft: 'Left',
  arrowright: 'Right'
}

/** Map accepted aliases (Esc, ArrowUp, Return, …) to terminal-backend v1 key names. */
export function toBackendKey(key: string): string {
  return KEY_ALIASES[key.toLowerCase()] ?? key
}

/** The io calls a response turns into, in order (exported for adapter tests). */
export function planResponse(response: StartupResponse): Array<{ typeText: string } | { pressKeys: string[] }> {
  if (typeof response === 'string') {
    return response === '' ? [{ pressKeys: ['Enter'] }] : [{ typeText: response }, { pressKeys: ['Enter'] }]
  }
  const steps: Array<{ typeText: string } | { pressKeys: string[] }> = []
  if (response && typeof response.text === 'string' && response.text !== '') steps.push({ typeText: response.text })
  if (response && Array.isArray(response.keys) && response.keys.length > 0) {
    steps.push({ pressKeys: response.keys.map(toBackendKey) })
  }
  return steps
}

async function sendResponse(io: StartupIO, response: StartupResponse): Promise<void> {
  for (const step of planResponse(response)) {
    if ('typeText' in step) await io.typeText(step.typeText)
    else await io.pressKeys(step.pressKeys)
  }
}

function handlerMatches(handler: StartupPromptHandler, screen: string): boolean {
  handler.pattern.lastIndex = 0
  if (!handler.pattern.test(screen)) return false
  return !handler.requireSelection || SELECTION_LINE.test(screen)
}

/** A prompt region (its pattern's last match → end of screen) larger than this is history. */
export const CONFIRM_TAIL_LINES = 12

/** Start/end of the match that starts last (-1 when none). Does not touch pattern.lastIndex. */
function lastMatch(pattern: RegExp, screen: string): { index: number; end: number } {
  const flags = pattern.flags.includes('g') ? pattern.flags : pattern.flags + 'g'
  const re = new RegExp(pattern.source, flags)
  let last = { index: -1, end: -1 }
  for (let m = re.exec(screen); m; m = re.exec(screen)) {
    last = { index: m.index, end: m.index + m[0].length }
    re.lastIndex = m.index + 1
  }
  return last
}

function lastMatchIndex(pattern: RegExp, screen: string): number {
  return lastMatch(pattern, screen).index
}

/**
 * (0.3.1) A matching handler is SUPERSEDED when another handler's prompt starts after this one's
 * last match ends: the screen moved on, and this prompt is a stale copy in scrollback. Answering it
 * would type into the newer prompt (e.g. codex: a stale daemon prompt's `1` on the live update
 * window = "Update now"). Overlapping matches (same prompt region) are not superseded, so list
 * order still decides between handlers for the same prompt.
 */
function isSuperseded(handler: StartupPromptHandler, screen: string, handlers: StartupPromptHandler[]): boolean {
  const own = lastMatch(handler.pattern, screen)
  return handlers.some(h => h !== handler && lastMatchIndex(h.pattern, screen) >= own.end)
}

/**
 * True when `handler`'s prompt is still the live (bottom) prompt on `screen` and no other
 * handler's prompt has appeared after it (exported for tests).
 */
export function promptStillShown(handler: StartupPromptHandler, screen: string, handlers: StartupPromptHandler[]): boolean {
  const at = lastMatchIndex(handler.pattern, screen)
  if (at < 0) return false
  const tail = screen.slice(at)
  if (tail.split('\n').filter(l => l.trim() !== '').length > CONFIRM_TAIL_LINES) return false
  if (handler.requireSelection && !SELECTION_LINE.test(tail)) return false
  // The bottom-most cursor line must still be a numbered choice; `› Ask Codex…` (composer) = moved on.
  const cursorLines = tail.split('\n').filter(l => /^\s*[❯›>]/.test(l))
  if (cursorLines.length > 0 && !SELECTION_LINE.test(cursorLines[cursorLines.length - 1] + ' ')) return false
  return !handlers.some(h => h !== handler && lastMatchIndex(h.pattern, tail) >= 0)
}

const DEFAULT_OPTIONS = {
  maxAttempts: 10,
  checkInterval: 1500,
  debug: false
}

/**
 * Process startup prompts with provided handlers (DIP approach)
 *
 * This is the preferred method - adapters provide their own handlers
 * via getStartupPromptHandlers()
 *
 * @param session Session name (used in messages only; terminal access is `options.io`)
 * @param handlers Array of prompt handlers from adapter
 * @param options Handler options
 * @returns Result indicating if a prompt was handled
 */
export async function processStartupPrompts(
  session: string,
  handlers: StartupPromptHandler[],
  options: StartupHandlerOptions = {}
): Promise<StartupHandlerResult> {
  const opts = { ...DEFAULT_OPTIONS, ...options }

  if (handlers.length === 0) {
    return { handled: false, attempts: 0 }
  }

  const io = opts.io
  if (
    !io ||
    typeof io.capture !== 'function' ||
    typeof io.typeText !== 'function' ||
    typeof io.pressKeys !== 'function'
  ) {
    throw new TypeError(
      `[cli-startup] options.io { capture, typeText, pressKeys } is required since 0.3.0 (session '${session}'): ` +
        'this package no longer runs tmux itself — pass terminal access from @ist/terminal-backend v1.'
    )
  }

  for (const handler of handlers) {
    if (planResponse(handler.response).length === 0) {
      throw new TypeError(
        `[cli-startup] handler '${handler.description}' has an empty response (need a string, or { text } / { keys })`
      )
    }
  }

  if (opts.debug) {
    console.log(`[cli-startup] Processing ${handlers.length} handlers`)
  }

  const sleep = (ms: number) => new Promise(resolve => setTimeout(resolve, ms))

  // Capture failures never abort the loop (as before): they count as an empty screen.
  const capture = async (): Promise<string> => {
    try {
      return normalizeScreen(await io.capture())
    } catch (err) {
      if (opts.debug) {
        console.log(`[cli-startup] Capture error: ${err}`)
      }
      return ''
    }
  }

  // Check multiple times for startup prompts
  for (let attempt = 1; attempt <= opts.maxAttempts; attempt++) {
    await sleep(opts.checkInterval)

    const output = await capture()

    for (const handler of handlers) {
      if (handlerMatches(handler, output) && !isSuperseded(handler, output, handlers)) {
        if (opts.debug) {
          console.log(`[cli-startup] Match: ${handler.description}`)
        }
        await sendResponse(io, handler.response)
        await sleep(handler.delayAfter || 500)

        const confirmKeys = handler.confirmIfStillShown
        if (confirmKeys && confirmKeys.length > 0 && promptStillShown(handler, await capture(), handlers)) {
          if (opts.debug) {
            console.log(`[cli-startup] Still shown, confirming: ${handler.description}`)
          }
          await io.pressKeys(confirmKeys.map(toBackendKey))
          await sleep(handler.delayAfter || 500)
        }

        return {
          handled: true,
          description: handler.description,
          attempts: attempt
        }
      }
    }
  }

  if (opts.debug) {
    console.log(`[cli-startup] No prompts detected after ${opts.maxAttempts} attempts`)
  }

  return {
    handled: false,
    attempts: opts.maxAttempts
  }
}

/**
 * Handle startup prompts for a CLI session (legacy approach)
 *
 * Uses built-in handler registry. Prefer processStartupPrompts() with
 * handlers from adapter.getStartupPromptHandlers() for DIP compliance.
 *
 * @deprecated Use processStartupPrompts() with adapter handlers instead
 * @param session Session name (messages only; terminal access is `options.io`)
 * @param cliType CLI type identifier (e.g., 'codex', 'claude')
 * @param options Handler options
 * @returns Result indicating if a prompt was handled
 */
export async function handleStartup(
  session: string,
  cliType: string,
  options: StartupHandlerOptions = {}
): Promise<StartupHandlerResult> {
  const handlers = getHandlers(cliType)

  if (options.debug && handlers.length > 0) {
    console.log(`[cli-startup] Found ${handlers.length} handlers for ${cliType}`)
  }

  return processStartupPrompts(session, handlers, options)
}

/**
 * Check if a CLI type has startup handlers defined
 * @deprecated Check adapter.getStartupPromptHandlers().length > 0 instead
 */
export { hasHandlers }
