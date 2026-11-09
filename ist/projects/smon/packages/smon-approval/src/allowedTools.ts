/**
 * allowedTools - Profile-based automatic approval  [RETIRED — M2c / de-Claude]
 *
 * ⚠️ DEPRECATED / RETIRED FROM THE APPROVAL DECISION.
 * Profile `allowedTools` (Claude Code tool taxonomy) is NO LONGER consulted to
 * auto-approve permission requests. The single source of truth for deterministic
 * auto-approval is the runtime regex gate (autoApproveRules, `smon allow` /
 * allow-patterns.json). See deterministicGate.ts.
 *
 * This module is retained ONLY so the Approver can compute a one-time migration
 * hint via shouldAutoApprove(): when a request that a profile's allowedTools
 * WOULD have approved now falls through to NO_MATCH, the operator is told to
 * migrate the rule to a regex. Do not reintroduce this into the approval path.
 * (The profile `allowedTools` frontmatter key itself is a shared, cross-kit
 * schema field owned elsewhere — it is intentionally NOT renamed/removed here.)
 *
 * Pattern formats (legacy, for the hint matcher only):
 *   - "Read" -> matches Read tool
 *   - "Edit" -> matches Edit tool
 *   - "Bash(git:*)" -> matches Bash commands starting with "git"
 *   - "Bash(npm:*)" -> matches Bash commands starting with "npm"
 *   - "Bash" -> matches all Bash commands
 *   - "Path(~/*)" -> matches path-based permissions for home directory
 *   - "Path(/project/*)" -> matches path-based permissions for specific paths
 *   - "Read(/path/*)" -> matches Read tool with path pattern
 *   - "Edit(/path/*)" -> matches Edit tool with path pattern
 */

import { readFileSync, existsSync } from 'fs'
import { join } from 'path'
import { homedir } from 'os'
import { PermissionRequest } from '@ist/sbot'

const SESSIONS_DIR = join(homedir(), '.ist', 'sessions')
const PROFILES_DIR = join(homedir(), '.ist', 'profiles')

/**
 * Parse YAML frontmatter from profile markdown
 */
function parseYamlFrontmatter(content: string): Record<string, any> {
  const match = content.match(/^---\n([\s\S]*?)\n---/)
  if (!match) return {}

  const yaml = match[1]
  const result: Record<string, any> = {}

  // Simple YAML parser for our use case
  let currentKey: string | null = null
  let inArray = false
  const arrayItems: string[] = []

  for (const line of yaml.split('\n')) {
    const trimmed = line.trim()
    if (!trimmed) continue

    // Array item
    if (trimmed.startsWith('- ')) {
      if (currentKey && inArray) {
        arrayItems.push(trimmed.slice(2).trim())
      }
      continue
    }

    // Key-value or key with array
    const colonIdx = line.indexOf(':')
    if (colonIdx > 0) {
      // Save previous array if any
      if (currentKey && inArray && arrayItems.length > 0) {
        result[currentKey] = [...arrayItems]
        arrayItems.length = 0
      }

      const key = line.slice(0, colonIdx).trim()
      const value = line.slice(colonIdx + 1).trim()

      if (value === '') {
        // Might be array or nested object
        currentKey = key
        inArray = true
      } else {
        result[key] = value
        currentKey = null
        inArray = false
      }
    }
  }

  // Save final array if any
  if (currentKey && inArray && arrayItems.length > 0) {
    result[currentKey] = [...arrayItems]
  }

  return result
}

/**
 * Get profile name from session config
 */
export function getSessionProfile(sessionName: string): string | null {
  try {
    const configPath = join(SESSIONS_DIR, `${sessionName}.json`)
    if (!existsSync(configPath)) return null

    const config = JSON.parse(readFileSync(configPath, 'utf-8'))
    return config.profile || null
  } catch {
    return null
  }
}

/**
 * Get allowedTools from profile
 */
export function getAllowedTools(profileName: string): string[] {
  try {
    const profilePath = join(PROFILES_DIR, `${profileName}.md`)
    if (!existsSync(profilePath)) return []

    const content = readFileSync(profilePath, 'utf-8')
    const frontmatter = parseYamlFrontmatter(content)

    return frontmatter.allowedTools || []
  } catch {
    return []
  }
}

/**
 * Check if a permission request matches an allowed tool pattern
 *
 * Patterns:
 *   - "Read" -> matches type === 'read'
 *   - "Edit" -> matches type === 'edit'
 *   - "Write" -> matches type === 'write'
 *   - "Bash" -> matches type === 'bash' (any command)
 *   - "Bash(git:*)" -> matches bash commands starting with "git"
 *   - "Bash(npm run:*)" -> matches bash commands starting with "npm run"
 */
export function matchesAllowedTool(
  request: PermissionRequest,
  allowedTools: string[]
): { matches: boolean; pattern?: string } {
  for (const pattern of allowedTools) {
    if (matchesPattern(request, pattern)) {
      return { matches: true, pattern }
    }
  }
  return { matches: false }
}

/**
 * Match a single pattern against a permission request
 */
function matchesPattern(request: PermissionRequest, pattern: string): boolean {
  // All: matches everything (for trusted workers)
  if (pattern === 'All' || pattern === 'all') {
    return true
  }

  // Simple tool match: Read, Edit, Write
  const simpleTools = ['read', 'edit', 'write', 'mcp']
  if (simpleTools.includes(pattern.toLowerCase())) {
    return request.type === pattern.toLowerCase()
  }

  // Bash patterns
  if (pattern === 'Bash' || pattern === 'bash') {
    return request.type === 'bash'
  }

  // Bash(command:*) pattern
  const bashMatch = pattern.match(/^Bash\(([^)]+)\)$/i)
  if (bashMatch) {
    if (request.type !== 'bash') return false

    const commandPattern = bashMatch[1]
    const target = request.target || ''

    // Helper: check if a single command matches the pattern
    const matchesSingleCommand = (cmd: string): boolean => {
      if (commandPattern.endsWith(':*')) {
        const prefix = commandPattern.slice(0, -2) // Remove :*
        return cmd.startsWith(prefix) || cmd.startsWith(prefix + ' ')
      }
      // Exact match
      return cmd === commandPattern || cmd.startsWith(commandPattern + ' ')
    }

    // Direct match on full target
    if (matchesSingleCommand(target)) {
      return true
    }

    // Compound command support: check each part of && or || or ; chains
    // e.g., "cd dir && git init" -> check "cd dir" and "git init" separately
    if (target.includes('&&') || target.includes('||') || target.includes(';')) {
      const commands = target.split(/\s*(?:&&|\|\||;)\s*/)
      for (const cmd of commands) {
        const trimmedCmd = cmd.trim()
        if (trimmedCmd && matchesSingleCommand(trimmedCmd)) {
          return true
        }
      }
    }

    return false
  }

  // Path-based permission patterns: Path(~/*)  or Path(/path/*)
  const pathMatch = pattern.match(/^Path\(([^)]+)\)$/i)
  if (pathMatch) {
    const pathPattern = pathMatch[1]
    return matchPathPermission(request, pathPattern)
  }

  // Tool with path patterns: Read(/path/*), Edit(/path/*), Write(/path/*)
  const toolPathMatch = pattern.match(/^(Read|Edit|Write)\(([^)]+)\)$/i)
  if (toolPathMatch) {
    const toolType = toolPathMatch[1].toLowerCase()
    const pathPattern = toolPathMatch[2]

    if (request.type !== toolType) return false

    const target = request.target || ''
    return matchGlobPattern(target, pathPattern)
  }

  return false
}

/**
 * Match path-based permission request (e.g., "allow reading from crimson/")
 */
function matchPathPermission(request: PermissionRequest, pathPattern: string): boolean {
  // Try to match target first (most reliable)
  if (request.target) {
    if (matchGlobPattern(request.target, pathPattern)) {
      return true
    }
  }

  // Try to extract path from fullMatch for path-based permission prompts
  // Patterns like: "allow reading from <path>" or "allow access to <path>"
  const pathFromMessage = extractPathFromPermissionMessage(request.fullMatch)
  if (pathFromMessage && matchGlobPattern(pathFromMessage, pathPattern)) {
    return true
  }

  return false
}

/**
 * Extract path from permission message
 * Handles patterns like:
 *   - "Yes, allow reading from crimson/ from this project"
 *   - "Allow access to /home/user/project"
 *   - "allow reading from ~/Documents"
 */
function extractPathFromPermissionMessage(message: string): string | null {
  // Pattern: "allow reading from <path>"
  const readingFromMatch = message.match(/allow\s+(?:reading|access)\s+(?:from|to)\s+([^\s]+)/i)
  if (readingFromMatch) {
    return readingFromMatch[1].replace(/[,.]$/, '') // Remove trailing comma or period
  }

  // Pattern: "reading from <path> from this project"
  const fromProjectMatch = message.match(/(?:reading|access)\s+(?:from|to)\s+([^\s]+)\s+from\s+this\s+project/i)
  if (fromProjectMatch) {
    return fromProjectMatch[1].replace(/[,.]$/, '')
  }

  return null
}

/**
 * Match a path against a glob-like pattern
 * Supports:
 *   - * (single segment wildcard)
 *   - ** (recursive wildcard)
 *   - ~ (home directory expansion)
 */
function matchGlobPattern(path: string, pattern: string): boolean {
  // Expand ~ to home directory
  const home = homedir()
  let expandedPattern = pattern.replace(/^~/, home)
  let expandedPath = path.replace(/^~/, home)

  // Normalize paths
  expandedPattern = normalizePath(expandedPattern)
  expandedPath = normalizePath(expandedPath)

  // Convert glob pattern to regex
  const regexPattern = globToRegex(expandedPattern)

  return regexPattern.test(expandedPath)
}

/**
 * Normalize path (remove trailing slashes, handle ..)
 */
function normalizePath(p: string): string {
  // Remove trailing slashes (except for root)
  if (p.length > 1 && p.endsWith('/')) {
    p = p.slice(0, -1)
  }
  return p
}

/**
 * Convert glob pattern to regex
 *
 * Note: For user-friendliness, /* at the end is treated as /** (recursive match)
 * This is intentional deviation from standard glob semantics because users expect
 * Path(~/*) to match all files in home directory, not just immediate children
 */
function globToRegex(pattern: string): RegExp {
  // Handle special case: pattern ends with /** (match dir and all contents)
  // e.g., workspace/** should match 'workspace', 'workspace/', 'workspace/foo'
  if (pattern.endsWith('/**')) {
    const basePattern = pattern.slice(0, -3)
    const escapedBase = basePattern.replace(/[.+^${}()|[\]\\]/g, '\\$&')
    return new RegExp('^' + escapedBase + '(?:/.*)?$')
  }

  // Handle special case: pattern ends with /* (treat as /** for user-friendliness)
  // e.g., workspace/* should match 'workspace', 'workspace/', 'workspace/foo', 'workspace/foo/bar'
  // This is intentional: users expect Path(~/*) to match all files recursively
  if (pattern.endsWith('/*')) {
    const basePattern = pattern.slice(0, -2)
    const escapedBase = basePattern.replace(/[.+^${}()|[\]\\]/g, '\\$&')
    return new RegExp('^' + escapedBase + '(?:/.*)?$')
  }

  let regex = pattern
    // Escape special regex characters (except * and ?)
    .replace(/[.+^${}()|[\]\\]/g, '\\$&')
    // ** matches any path (including nested directories)
    .replace(/\*\*/g, '<<<GLOBSTAR>>>')
    // * matches anything except /
    .replace(/\*/g, '[^/]*')
    // Replace globstar placeholder
    .replace(/<<<GLOBSTAR>>>/g, '.*')

  return new RegExp('^' + regex + '$')
}

/**
 * Get allowed tools for a session (convenience function)
 */
export function getSessionAllowedTools(sessionName: string): string[] {
  const profile = getSessionProfile(sessionName)
  if (!profile) return []
  return getAllowedTools(profile)
}

/**
 * Check if a request should be auto-approved based on session's allowedTools
 */
export function shouldAutoApprove(
  sessionName: string,
  request: PermissionRequest
): { approved: boolean; reason?: string } {
  const allowedTools = getSessionAllowedTools(sessionName)
  if (allowedTools.length === 0) {
    return { approved: false }
  }

  const result = matchesAllowedTool(request, allowedTools)
  if (result.matches) {
    return {
      approved: true,
      reason: `Matched allowedTools pattern: ${result.pattern}`,
    }
  }

  return { approved: false }
}
