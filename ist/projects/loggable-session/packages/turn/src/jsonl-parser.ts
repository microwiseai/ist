/**
 * JSONL parser for Claude conversation logs
 *
 * Parses ~/.claude/projects/{path}/{session-id}.jsonl
 */

import * as fs from 'fs'
import { Turn, RawMessage, ContentBlock } from './types'

/**
 * Parse JSONL file and extract turns
 */
export function parseJsonlFile(jsonlPath: string): Turn[] {
  if (!fs.existsSync(jsonlPath)) {
    return []
  }

  const content = fs.readFileSync(jsonlPath, 'utf-8')
  const lines = content.trim().split('\n').filter(Boolean)

  const messages: RawMessage[] = []

  for (const line of lines) {
    try {
      const parsed = JSON.parse(line) as RawMessage
      messages.push(parsed)
    } catch {
      // Skip invalid JSON lines
    }
  }

  return buildTurns(messages)
}

/**
 * Build turns from raw messages
 *
 * A turn consists of:
 * - User message(s) - consecutive user messages are merged (last one used)
 * - Assistant response(s) - consecutive assistant messages are combined
 *
 * Turn is finalized when: user block followed by assistant block
 */
function buildTurns(messages: RawMessage[]): Turn[] {
  const turns: Turn[] = []

  // Filter out non-conversation messages
  const conversationMessages = messages.filter(
    (m) => m.type === 'user' || m.type === 'assistant'
  )

  let currentTurn: { userMessage: string; timestamp: string } | null = null
  let assistantChunks: string[] = []
  let lastType: 'user' | 'assistant' | null = null

  for (const msg of conversationMessages) {
    if (msg.type === 'user') {
      // If previous was assistant and we have a complete turn, save it
      if (lastType === 'assistant' && currentTurn?.userMessage && assistantChunks.length > 0) {
        turns.push({
          number: turns.length + 1,
          userMessage: currentTurn.userMessage,
          assistantMessage: assistantChunks.join(''),
          timestamp: currentTurn.timestamp,
        })
        assistantChunks = []
        currentTurn = null
      }

      // Start new turn or update existing (consecutive user messages)
      if (!currentTurn || lastType === 'assistant') {
        currentTurn = {
          userMessage: extractUserMessage(msg),
          timestamp: msg.timestamp || new Date().toISOString(),
        }
      } else {
        // Consecutive user message - use the latest one
        currentTurn.userMessage = extractUserMessage(msg)
        currentTurn.timestamp = msg.timestamp || currentTurn.timestamp
      }

      lastType = 'user'
    } else if (msg.type === 'assistant' && currentTurn) {
      // Append assistant message content
      const content = extractAssistantMessage(msg)
      if (content) {
        assistantChunks.push(content)
      }
      lastType = 'assistant'
    }
  }

  // Don't forget the last turn
  if (currentTurn?.userMessage) {
    const assistantMessage = assistantChunks.join('')
    turns.push({
      number: turns.length + 1,
      userMessage: currentTurn.userMessage,
      assistantMessage,
      timestamp: currentTurn.timestamp,
      isLive: !assistantMessage ? true : undefined,
    })
  }

  return turns
}

/**
 * Extract text from user message
 */
function extractUserMessage(msg: RawMessage): string {
  if (!msg.message?.content) {
    return ''
  }

  if (typeof msg.message.content === 'string') {
    return msg.message.content
  }

  // Handle content array
  return msg.message.content
    .filter((block): block is ContentBlock => block.type === 'text')
    .map((block) => block.text || '')
    .join('\n')
}

/**
 * Extract text from assistant message
 */
function extractAssistantMessage(msg: RawMessage): string {
  if (!msg.message?.content) {
    return ''
  }

  if (typeof msg.message.content === 'string') {
    return msg.message.content
  }

  // Handle content array - extract text blocks only (skip thinking, tool_use)
  const parts: string[] = []

  for (const block of msg.message.content) {
    if (block.type === 'text' && block.text) {
      parts.push(block.text)
    }
  }

  return parts.join('')
}

/**
 * Check if the last turn is still in progress (no complete assistant response)
 */
export function isLastTurnLive(jsonlPath: string): boolean {
  const turns = parseJsonlFile(jsonlPath)

  if (turns.length === 0) {
    return false
  }

  const lastTurn = turns[turns.length - 1]
  return !lastTurn.assistantMessage || lastTurn.isLive === true
}
