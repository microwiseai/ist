/**
 * The two mechanisms VSCodeSurface uses to apply a label, kept behind small injectable seams so
 * the surface logic is IDE-plumbing-agnostic and unit-testable without a live VSCode.
 *
 * 1) VSCodeCommandChannel — the RUNTIME rename path. Proven method (terminal-labels-poc A-rename):
 *    `Terminal: Rename` command → per-terminal `overrideName`; the name appears in the tab LIST
 *    and in `listTerminals()`, and survives detach/reattach. Two production adapters are possible:
 *      - web serve-web: @ist/vscode-web-driver (runCommand + keyboard type + listTerminals).
 *      - desktop VSCode: a thin extension using the `vscode.window` Terminal API.
 *    This PoC defines the seam; adapters live at wiring time.
 *
 * 2) SettingsStore + applyProfileLabel — the PROVISIONING-TIME path. Writes
 *    `terminal.integrated.profiles.<platform>` where the KEY is the label (+ optional
 *    defaultProfile). Consumed by VSCode at start (caveat: NOT live under an already-running
 *    serve-web — that is exactly why the runtime channel is the preferred method).
 */

import { readFile, writeFile, mkdir } from 'node:fs/promises'
import { dirname } from 'node:path'

/** Minimal live channel to a running VSCode (subset of @ist/vscode-web-driver / an extension host). */
export interface VSCodeCommandChannel {
  /** Rename the active terminal to `name` (→ overrideName). The proven A-rename operation. */
  renameActiveTerminal(name: string): Promise<void>
  /** List the current terminal tabs (name/active/index) as VSCode shows them. */
  listTerminals(): Promise<Array<{ name: string; active: boolean; index: number }>>
}

/** Read/write a VSCode settings.json (provisioning-time path). */
export interface SettingsStore {
  read(): Promise<Record<string, unknown>>
  write(obj: Record<string, unknown>): Promise<void>
}

/** A settings.json file on disk. */
export class JsonFileSettingsStore implements SettingsStore {
  constructor(private readonly path: string) {}
  async read(): Promise<Record<string, unknown>> {
    try {
      const raw = await readFile(this.path, 'utf-8')
      return raw.trim() ? (JSON.parse(raw) as Record<string, unknown>) : {}
    } catch (e: unknown) {
      if ((e as NodeJS.ErrnoException)?.code === 'ENOENT') return {}
      throw e
    }
  }
  async write(obj: Record<string, unknown>): Promise<void> {
    await mkdir(dirname(this.path), { recursive: true })
    await writeFile(this.path, JSON.stringify(obj, null, 2) + '\n', 'utf-8')
  }
}

/** In-memory store (tests / dry-run). */
export class MemorySettingsStore implements SettingsStore {
  constructor(public data: Record<string, unknown> = {}) {}
  async read(): Promise<Record<string, unknown>> {
    return this.data
  }
  async write(obj: Record<string, unknown>): Promise<void> {
    this.data = obj
  }
}

const PLATFORM_KEY: Record<string, 'windows' | 'osx' | 'linux'> = {
  win32: 'windows',
  darwin: 'osx',
  linux: 'linux',
}

/**
 * Merge a profile whose KEY is the label into a settings object (the proven A-profile shape).
 * Returns the mutated settings. `shell`/`icon` default to a benign platform shell.
 */
export function applyProfileLabel(
  settings: Record<string, unknown>,
  label: string,
  opts: { platform?: NodeJS.Platform; shell?: string; icon?: string; setDefault?: boolean } = {}
): Record<string, unknown> {
  const platform = opts.platform ?? process.platform
  const key = PLATFORM_KEY[platform] ?? 'linux'
  const profilesKey = `terminal.integrated.profiles.${key}`
  const shell = opts.shell ?? (platform === 'win32' ? 'powershell.exe' : '/bin/bash')
  const icon = opts.icon ?? 'terminal'

  const profiles = (settings[profilesKey] as Record<string, unknown>) ?? {}
  profiles[label] = { path: shell, icon }
  settings[profilesKey] = profiles
  settings['terminal.integrated.tabs.enabled'] = true
  if (opts.setDefault) settings[`terminal.integrated.defaultProfile.${key}`] = label
  return settings
}

/** List the label keys currently present in a settings object's profiles map. */
export function listProfileLabels(
  settings: Record<string, unknown>,
  platform: NodeJS.Platform = process.platform
): string[] {
  const key = PLATFORM_KEY[platform] ?? 'linux'
  const profiles = settings[`terminal.integrated.profiles.${key}`] as Record<string, unknown> | undefined
  return profiles ? Object.keys(profiles) : []
}
