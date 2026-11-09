/**
 * Session reader - main API for reading token usage from Claude sessions
 */

import { readdir, stat } from 'node:fs/promises'
import { join, basename } from 'node:path'
import { homedir } from 'node:os'
import type { TokenUsage, SessionFileInfo } from './types.js'
import { readAllUsageEntries } from './jsonl-parser.js'
import { aggregateUsage } from './token-calculator.js'

/**
 * Get the Claude projects directory path
 */
export function getClaudeProjectsDir(): string {
  return join(homedir(), '.claude', 'projects')
}

/**
 * Encode a project path to Claude's directory naming format
 * e.g., /home/user/project -> -home-user-project
 */
export function encodeProjectPath(projectPath: string): string {
  return projectPath.replace(/\//g, '-')
}

/**
 * Decode a Claude directory name back to project path
 * e.g., -home-user-project -> /home/user/project
 */
export function decodeProjectPath(encodedPath: string): string {
  // Remove leading dash and replace remaining dashes with slashes
  if (encodedPath.startsWith('-')) {
    return encodedPath.replace(/-/g, '/')
  }
  return encodedPath
}

/**
 * Find the JSONL file for a given session ID
 */
export async function findSessionFile(sessionId: string): Promise<string | null> {
  const projectsDir = getClaudeProjectsDir()

  try {
    const projectDirs = await readdir(projectsDir)

    for (const projectDir of projectDirs) {
      const projectPath = join(projectsDir, projectDir)
      const projectStat = await stat(projectPath)

      if (!projectStat.isDirectory()) continue

      const sessionFile = join(projectPath, `${sessionId}.jsonl`)
      try {
        await stat(sessionFile)
        return sessionFile
      } catch {
        // File doesn't exist in this project, continue
      }
    }
  } catch {
    // Projects directory doesn't exist
  }

  return null
}

/**
 * List all session files in a project directory
 */
export async function listProjectSessions(
  projectPath: string
): Promise<SessionFileInfo[]> {
  const projectsDir = getClaudeProjectsDir()
  const encodedPath = encodeProjectPath(projectPath)
  const projectDir = join(projectsDir, encodedPath)

  const sessions: SessionFileInfo[] = []

  try {
    const files = await readdir(projectDir)

    for (const file of files) {
      if (!file.endsWith('.jsonl')) continue
      if (file.startsWith('agent-')) continue // Skip agent files

      const filePath = join(projectDir, file)
      const fileStat = await stat(filePath)
      const sessionId = basename(file, '.jsonl')

      sessions.push({
        sessionId,
        filePath,
        projectPath,
        lastModified: fileStat.mtime,
        fileSize: fileStat.size,
      })
    }
  } catch {
    // Directory doesn't exist
  }

  return sessions.sort((a, b) => b.lastModified.getTime() - a.lastModified.getTime())
}

/**
 * List all sessions across all projects
 */
export async function listAllSessions(): Promise<SessionFileInfo[]> {
  const projectsDir = getClaudeProjectsDir()
  const allSessions: SessionFileInfo[] = []

  try {
    const projectDirs = await readdir(projectsDir)

    for (const projectDir of projectDirs) {
      const projectPath = join(projectsDir, projectDir)
      const projectStat = await stat(projectPath)

      if (!projectStat.isDirectory()) continue

      const decodedPath = decodeProjectPath(projectDir)
      const sessions = await listProjectSessions(decodedPath)
      allSessions.push(...sessions)
    }
  } catch {
    // Projects directory doesn't exist
  }

  return allSessions.sort((a, b) => b.lastModified.getTime() - a.lastModified.getTime())
}

/**
 * Get token usage for a specific session by ID
 */
export async function getSessionTokenUsage(sessionId: string): Promise<TokenUsage | null> {
  const filePath = await findSessionFile(sessionId)

  if (!filePath) {
    return null
  }

  const entries = await readAllUsageEntries(filePath)
  return aggregateUsage(entries)
}

/**
 * Get token usage for a session file path
 */
export async function getTokenUsageFromFile(filePath: string): Promise<TokenUsage> {
  const entries = await readAllUsageEntries(filePath)
  return aggregateUsage(entries)
}

/**
 * Get token usage for all sessions in a project
 */
export async function getProjectTokenUsage(
  projectPath: string
): Promise<Map<string, TokenUsage>> {
  const sessions = await listProjectSessions(projectPath)
  const usageMap = new Map<string, TokenUsage>()

  for (const session of sessions) {
    const usage = await getTokenUsageFromFile(session.filePath)
    usageMap.set(session.sessionId, usage)
  }

  return usageMap
}
