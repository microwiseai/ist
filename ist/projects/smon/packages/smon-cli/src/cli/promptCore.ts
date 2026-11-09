/**
 * promptCore — isolate the prompt-capture API of @ist/smon-core behind a
 * dynamic import.
 *
 * smon-cli may be installed next to an OLDER @ist/smon-core that lacks these
 * exports. A static named import would then fail ESM linking and take down
 * EVERY smon command (watch included). Loading lazily and checking each export
 * keeps existing commands working: capture is disabled with a single warning.
 */

import type * as SmonCore from '@ist/smon-core'

export type PromptCore = Pick<
  typeof SmonCore,
  'PromptCapturer' | 'PromptCollector' | 'readPromptRecords' | 'aggregatePromptStats' | 'defaultPromptCaptureDir'
>

const REQUIRED: Array<keyof PromptCore> = [
  'PromptCapturer',
  'PromptCollector',
  'readPromptRecords',
  'aggregatePromptStats',
  'defaultPromptCaptureDir',
]

let warned = false

/** Reset the one-time warning (tests). */
export function resetPromptCoreWarning(): void {
  warned = false
}

/**
 * Load the prompt-capture API, or null (after one warning) when the installed
 * @ist/smon-core does not provide it. Never throws.
 */
export async function loadPromptCore(
  importer: () => Promise<unknown> = () => import('@ist/smon-core'),
  warn: (m: string) => void = (m) => console.error(m)
): Promise<PromptCore | null> {
  try {
    const mod: any = await importer()
    const missing = REQUIRED.filter((k) => {
      try { return typeof mod?.[k] !== 'function' } catch { return true }
    })
    if (missing.length === 0) return mod as PromptCore
    if (!warned) {
      warned = true
      warn(`⚠️  installed @ist/smon-core lacks prompt capture (${missing.join(', ')}) — prompt capture disabled; other smon features unaffected. Update @ist/smon-core.`)
    }
  } catch (e) {
    if (!warned) {
      warned = true
      warn(`⚠️  could not load @ist/smon-core prompt capture (${(e as Error)?.message ?? e}) — prompt capture disabled`)
    }
  }
  return null
}
