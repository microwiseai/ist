/**
 * JSONL file parser for Claude Code session files
 */

import { createReadStream } from 'node:fs'
import { createInterface } from 'node:readline'
import type { RawJsonlLine, RawUsage } from './types.js'

/**
 * Parsed usage entry from a single JSONL line
 */
export interface ParsedUsageEntry {
  sessionId: string
  timestamp: Date
  model: string
  usage: RawUsage
  requestId?: string
}

/**
 * Parse a single JSONL line and extract usage info if present
 */
export function parseJsonlLine(line: string): ParsedUsageEntry | null {
  if (!line.trim()) {
    return null
  }

  try {
    const data: RawJsonlLine = JSON.parse(line)

    // Only assistant messages have usage info
    if (data.type !== 'assistant') {
      return null
    }

    // Check if usage exists
    if (!data.message?.usage) {
      return null
    }

    const usage = data.message.usage
    const sessionId = data.sessionId || 'unknown'
    const model = data.message.model || 'unknown'
    const timestamp = data.timestamp ? new Date(data.timestamp) : new Date()

    return {
      sessionId,
      timestamp,
      model,
      usage,
      requestId: data.requestId,
    }
  } catch {
    // Invalid JSON, skip
    return null
  }
}

/**
 * Stream parse a JSONL file and yield usage entries
 */
export async function* parseJsonlFile(
  filePath: string
): AsyncGenerator<ParsedUsageEntry> {
  const fileStream = createReadStream(filePath, { encoding: 'utf-8' })
  const rl = createInterface({
    input: fileStream,
    crlfDelay: Infinity,
  })

  for await (const line of rl) {
    const entry = parseJsonlLine(line)
    if (entry) {
      yield entry
    }
  }
}

/**
 * Read all usage entries from a JSONL file
 */
export async function readAllUsageEntries(
  filePath: string
): Promise<ParsedUsageEntry[]> {
  const entries: ParsedUsageEntry[] = []

  for await (const entry of parseJsonlFile(filePath)) {
    entries.push(entry)
  }

  return entries
}
