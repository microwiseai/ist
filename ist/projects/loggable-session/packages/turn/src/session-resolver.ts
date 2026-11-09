/**
 * Session path resolver
 *
 * Resolves session name to JSONL file path
 */

import * as fs from 'fs'
import * as path from 'path'
import { SessionMetadata } from './types'

const IST_LOGS_DIR = path.join(process.env.HOME || '', '.ist', 'logs')
const CLAUDE_PROJECTS_DIR = path.join(process.env.HOME || '', '.claude', 'projects')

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

/**
 * Find JSONL file path for a claude session ID
 */
export function findJsonlPath(claudeSessionId: string): string | null {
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
 * Resolve session name to JSONL file path
 */
export function resolveSessionJsonlPath(sessionName: string): string | null {
  const metadata = getSessionMetadata(sessionName)

  if (!metadata?.claude_session_id) {
    return null
  }

  return findJsonlPath(metadata.claude_session_id)
}

/**
 * Check if a session exists
 */
export function sessionExists(sessionName: string): boolean {
  const metadataPath = path.join(IST_LOGS_DIR, sessionName, 'metadata.json')
  return fs.existsSync(metadataPath)
}
