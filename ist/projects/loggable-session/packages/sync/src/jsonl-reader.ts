/**
 * Direct JSONL reader for sync operations
 *
 * Reads the raw log without live content enrichment
 */

import * as fs from 'fs'
import * as path from 'path'

const CLAUDE_PROJECTS_DIR = path.join(process.env.HOME || '', '.claude', 'projects')
const IST_LOGS_DIR = path.join(process.env.HOME || '', '.ist', 'logs')

/**
 * Session metadata from metadata.json
 */
export interface SessionMetadata {
  name: string
  claude_session_id?: string
}

/**
 * Get session metadata from ~/.ist/logs/{name}/metadata.json
 */
export function getSessionMetadata(sessionName: string): SessionMetadata | null {
  const metadataPath = path.join(IST_LOGS_DIR, sessionName, 'metadata.json')

  if (!fs.existsSync(metadataPath)) {
    return null
  }

  try {
    const content = fs.readFileSync(metadataPath, 'utf-8')
    return JSON.parse(content) as SessionMetadata
  } catch {
    return null
  }
}

interface ContentBlock {
  type: string
  text?: string
}

interface RawMessage {
  type: 'user' | 'assistant' | string
  message?: {
    content?: string | ContentBlock[]
  }
}

/**
 * Find JSONL file path for a Claude session ID
 */
function findJsonlPath(claudeSessionId: string): string | null {
  if (!fs.existsSync(CLAUDE_PROJECTS_DIR)) {
    return null
  }

  const projectDirs = fs.readdirSync(CLAUDE_PROJECTS_DIR)

  for (const projectDir of projectDirs) {
    const jsonlPath = path.join(CLAUDE_PROJECTS_DIR, projectDir, `${claudeSessionId}.jsonl`)
    if (fs.existsSync(jsonlPath)) {
      return jsonlPath
    }
  }

  return null
}

/**
 * Extract text content from a message
 */
function extractTextContent(msg: RawMessage): string {
  if (!msg.message?.content) {
    return ''
  }

  if (typeof msg.message.content === 'string') {
    return msg.message.content
  }

  // Handle content array - extract text blocks only
  return msg.message.content
    .filter((block): block is ContentBlock => block.type === 'text' && !!block.text)
    .map((block) => block.text!)
    .join('')
}

/**
 * Get the last assistant text from a session's JSONL log
 *
 * @param claudeSessionId - The Claude session UUID
 * @returns The last assistant text or null
 */
export function getLastAssistantText(claudeSessionId: string): string | null {
  const jsonlPath = findJsonlPath(claudeSessionId)

  if (!jsonlPath || !fs.existsSync(jsonlPath)) {
    return null
  }

  const content = fs.readFileSync(jsonlPath, 'utf-8')
  const lines = content.trim().split('\n').filter(Boolean)

  // Read from end, find last assistant message with text content
  const assistantTexts: string[] = []
  let foundUser = false

  for (let i = lines.length - 1; i >= 0; i--) {
    try {
      const msg = JSON.parse(lines[i]) as RawMessage

      if (msg.type === 'user') {
        if (assistantTexts.length > 0) {
          // Found user after assistant - we have complete last turn
          break
        }
        foundUser = true
      } else if (msg.type === 'assistant') {
        const text = extractTextContent(msg)
        if (text) {
          assistantTexts.unshift(text)
        }
      }
    } catch {
      // Skip invalid JSON
    }
  }

  if (assistantTexts.length === 0) {
    return null
  }

  return assistantTexts.join('')
}

/**
 * Get the last N characters of the last assistant response
 *
 * @param claudeSessionId - The Claude session UUID
 * @param maxChars - Maximum characters to return
 * @returns The tail of the last assistant text
 */
export function getLastAssistantTail(claudeSessionId: string, maxChars: number = 500): string | null {
  const fullText = getLastAssistantText(claudeSessionId)

  if (!fullText) {
    return null
  }

  if (fullText.length <= maxChars) {
    return fullText
  }

  return fullText.slice(-maxChars)
}
