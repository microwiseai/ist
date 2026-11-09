/**
 * LEGACY session pattern expansion (~/.ist/logs). `smon watch` no longer uses it
 * (live pattern watch, watchSet.ts — never registers stopped sessions); only
 * `smon status` still uses it for `resolvedSessions` of legacy daemons whose
 * state has no `entries`.
 */

import { readdirSync } from 'fs'
import { join } from 'path'
import { homedir } from 'os'
import { wildcardToRegExp } from './notifyOnly.js'

/**
 * Expand wildcard patterns to matching session names
 * (sessions known by a log dir under ~/.ist/logs).
 */
export function expandPattern(pattern: string): string[] {
  // Handle comma-separated inputs first
  if (pattern.includes(',')) {
    const parts = pattern.split(',').map(p => p.trim()).filter(p => p.length > 0)
    const result: string[] = []
    for (const part of parts) {
      result.push(...expandPattern(part))
    }
    return result
  }

  if (!pattern.includes('*')) {
    return [pattern]
  }

  // Same builder as the notify-only watch matcher (QA LOW-6).
  const regex = wildcardToRegExp(pattern)

  try {
    return readdirSync(join(homedir(), '.ist', 'logs')).filter(name => regex.test(name))
  } catch {
    return []
  }
}
