/**
 * Plain-value allowlist config: ~/.ist/state/history.config.json  {"plainKeys": string[]}
 *
 * The allowlist lives ONLY in this file — the code default is []. A missing, unreadable
 * or malformed file means [] (nothing in plaintext); reading never throws.
 */

import * as fs from 'node:fs'
import * as os from 'node:os'
import * as path from 'node:path'
import type { HistoryConfig } from './types'

/** Env override for the config file path (tests / alternate homes). */
export const HISTORY_CONFIG_ENV = 'IST_ISTATE_HISTORY_CONFIG'

/** Default config path (~/.ist/state/history.config.json), honouring IST_ISTATE_HISTORY_CONFIG. */
export function resolveHistoryConfigPath(env: NodeJS.ProcessEnv = process.env): string {
  const override = env[HISTORY_CONFIG_ENV]
  if (override && override.trim() !== '') return override
  return path.join(os.homedir(), '.ist', 'state', 'history.config.json')
}

/**
 * Normalize an arbitrary parsed value into a HistoryConfig.
 * Non-object / missing / non-array plainKeys → []; non-string or empty entries are dropped.
 */
export function normalizeHistoryConfig(raw: unknown): HistoryConfig {
  if (raw === null || typeof raw !== 'object' || Array.isArray(raw)) return { plainKeys: [] }
  const pk = (raw as Record<string, unknown>).plainKeys
  if (!Array.isArray(pk)) return { plainKeys: [] }
  const keys = pk.filter((k): k is string => typeof k === 'string' && k !== '')
  return { plainKeys: Array.from(new Set(keys)) }
}

/** Read the allowlist config. Never throws: any problem → { plainKeys: [] }. */
export function readHistoryConfig(file: string = resolveHistoryConfigPath()): HistoryConfig {
  try {
    return normalizeHistoryConfig(JSON.parse(fs.readFileSync(file, 'utf8')))
  } catch {
    return { plainKeys: [] }
  }
}
