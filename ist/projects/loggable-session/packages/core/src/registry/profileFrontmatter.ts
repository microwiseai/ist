import { Profile } from '../types'

/**
 * Profile carrying the opaque, kit-agnostic generic `properties` bag.
 *
 * The storage/parsing layer (sesh) deliberately does NOT interpret the
 * contents of `properties` (e.g. `properties.role`). It only guarantees the
 * bag is preserved losslessly across parse ↔ serialize round-trips, so higher
 * layers (kit dashboards, orchestrators, ...) can stack their own keys on a
 * single stable opaque channel without the core needing to learn their
 * vocabulary (DIP-aligned; see
 * projects/sesh/architecture/session-role-classification-and-generic-properties.md §5).
 *
 * `properties` is optional, so a plain {@link Profile} remains assignable to
 * this type — existing callers are unaffected.
 */
export type ProfileWithProperties = Profile & {
  /** Opaque generic property bag; preserved verbatim, never interpreted here. */
  properties?: Record<string, unknown>
  // `sessionRole` is NOT re-declared here: it comes from `Profile.sessionRole`
  // (../types), the role type's single declaration site in this package. It is the
  // only role key read from / written to frontmatter (legacy `tdaRole` is
  // ignored on read and never emitted).
}

/**
 * Profile Frontmatter Parser/Serializer
 *
 * Converts between Profile objects and Markdown+Frontmatter format.
 *
 * Format:
 * ```markdown
 * ---
 * name: profile-name
 * description: Profile description
 * sessionRole: worker
 * permissionMode: acceptEdits
 * defaultPermissionPack: manager
 * hooks:
 *   - npm-guard
 *   - git-protect
 * allowedTools:
 *   - Bash(imessenger:*)
 *   - Read
 * cliWeights:
 *   claude: 7
 *   cursor: 3
 * permissions:
 *   allow:
 *     - edit:src/**
 *   deny:
 *     - edit:node_modules/**
 * ---
 *
 * # System Prompt
 *
 * You are a helpful assistant...
 * ```
 */

const FRONTMATTER_REGEX = /^---\r?\n([\s\S]*?)\r?\n---\r?\n?([\s\S]*)$/

/**
 * Parse YAML-like frontmatter (simple implementation)
 * Supports: scalars, top-level arrays, and one level of nested object whose
 * values are scalars or arrays of scalars (e.g. `permissions.allow`).
 *
 * State is tracked per top-level block: the block's key, its array items
 * (top-level list form) and its object entries (nested `key:` form). While a
 * nested key with no inline value is open, `- item` lines belong to that
 * nested array — never to the top-level block or to `result`.
 */
function parseYaml(yaml: string): Record<string, unknown> {
  const result: Record<string, unknown> = {}
  const lines = yaml.split('\n')

  let blockKey: string | null = null
  let blockArray: string[] = []
  let blockObject: Record<string, unknown> = {}
  let nestedArray: string[] | null = null

  const flushBlock = () => {
    if (blockKey) {
      if (Object.keys(blockObject).length > 0) {
        result[blockKey] = blockObject
      } else if (blockArray.length > 0) {
        result[blockKey] = blockArray
      }
    }
    blockKey = null
    blockArray = []
    blockObject = {}
    nestedArray = null
  }

  for (const rawLine of lines) {
    const line = rawLine.replace(/\r$/, '')
    const trimmed = line.trim()
    if (!trimmed) continue

    const indented = /^\s/.test(line)

    // Array item (indented with -)
    if (indented && /^-\s+/.test(trimmed)) {
      const value = trimmed.replace(/^-\s+/, '').trim()
      if (nestedArray) {
        nestedArray.push(value)
      } else if (blockKey) {
        blockArray.push(value)
      }
      continue
    }

    const match = trimmed.match(/^([\w-]+):\s*(.*)$/)
    if (!match) continue
    const [, key, value] = match

    // Nested object property (indented key: value) inside an open block
    if (indented) {
      if (!blockKey) continue
      if (value) {
        blockObject[key] = parseSimpleValue(value)
        nestedArray = null
      } else {
        nestedArray = []
        blockObject[key] = nestedArray
      }
      continue
    }

    // Top-level key
    flushBlock()
    if (value) {
      result[key] = parseSimpleValue(value)
    } else {
      // Array or object — decided by the following indented lines
      blockKey = key
    }
  }

  flushBlock()
  return result
}

/**
 * Parse simple YAML value
 */
function parseSimpleValue(value: string): string | number | boolean | unknown[] | Record<string, never> {
  // Inline empty collections (emitted by the serializer for empty nested values)
  if (value === '[]') return []
  if (value === '{}') return {}

  // Boolean
  if (value === 'true') return true
  if (value === 'false') return false

  // Number
  const num = Number(value)
  if (!isNaN(num) && value !== '') return num

  // String (remove quotes if present)
  return value.replace(/^["']|["']$/g, '')
}

/**
 * Serialize value to YAML
 */
function serializeValue(value: unknown, indent = 0): string {
  const prefix = '  '.repeat(indent)

  if (Array.isArray(value)) {
    if (value.length === 0) return '[]'
    return '\n' + value.map(v => `${prefix}  - ${v}`).join('\n')
  }

  if (typeof value === 'object' && value !== null) {
    const entries = Object.entries(value)
    if (entries.length === 0) return '{}'
    return '\n' + entries
      .map(([k, v]) => {
        if (Array.isArray(v)) {
          // Non-empty → newline + items; empty → inline ` []` (parsed back to [])
          const sv = serializeValue(v, indent + 1)
          return sv.startsWith('\n') ? `${prefix}  ${k}:${sv}` : `${prefix}  ${k}: ${sv}`
        }
        return `${prefix}  ${k}: ${v}`
      })
      .join('\n')
  }

  return String(value)
}

/**
 * Parse Markdown+Frontmatter content into Profile
 */
export function parseProfileFrontmatter(content: string): ProfileWithProperties {
  const match = content.match(FRONTMATTER_REGEX)

  if (!match) {
    throw new Error('Invalid profile format: missing frontmatter')
  }

  const [, frontmatter, body] = match
  const data = parseYaml(frontmatter)

  if (!data.name || typeof data.name !== 'string') {
    throw new Error('Invalid profile: missing name')
  }

  const profile: ProfileWithProperties = {
    name: data.name
  }

  // Optional string fields
  if (typeof data.description === 'string') {
    profile.description = data.description
  }
  if (typeof data.job === 'string') {
    profile.job = data.job
  }
  // Session role (canonical, single source of truth). Only the `sessionRole` key
  // is recognized — profile inheritance and the legacy `tdaRole` key are retired.
  if (typeof data.sessionRole === 'string') {
    profile.sessionRole = data.sessionRole
  }
  if (typeof data.permissionMode === 'string') {
    profile.permissionMode = data.permissionMode as Profile['permissionMode']
  }
  if (typeof data.defaultPermissionPack === 'string') {
    profile.defaultPermissionPack = data.defaultPermissionPack
  }

  // Optional array fields
  if (Array.isArray(data.allowedTools)) {
    profile.allowedTools = data.allowedTools as string[]
  }
  if (Array.isArray(data.hooks)) {
    profile.hooks = data.hooks as string[]
  }

  // Optional object fields
  if (typeof data.permissions === 'object' && data.permissions !== null) {
    profile.permissions = data.permissions as Profile['permissions']
  }
  if (typeof data.cliWeights === 'object' && data.cliWeights !== null) {
    profile.cliWeights = data.cliWeights as Record<string, number>
  }

  // Opaque generic properties bag (kit-agnostic).
  // sesh does not interpret its contents; it only preserves the bag so higher
  // layers can carry their own metadata (e.g. properties.role) without the core
  // learning their vocabulary. Handled like cliWeights / permissions (one-level
  // object whose values are scalars or scalar arrays).
  if (
    typeof data.properties === 'object' &&
    data.properties !== null &&
    !Array.isArray(data.properties)
  ) {
    profile.properties = data.properties as Record<string, unknown>
  }

  // Body becomes systemPrompt (trimmed)
  const systemPrompt = body.trim()
  if (systemPrompt) {
    profile.systemPrompt = systemPrompt
  }

  return profile
}

/**
 * Serialize Profile to Markdown+Frontmatter format
 */
export function serializeProfileFrontmatter(profile: ProfileWithProperties): string {
  const lines: string[] = ['---']

  // Required field
  lines.push(`name: ${profile.name}`)

  // Optional string fields
  if (profile.description) {
    lines.push(`description: ${profile.description}`)
  }
  if (profile.job) {
    lines.push(`job: ${profile.job}`)
  }
  // Session role (canonical key, single source of truth).
  if (profile.sessionRole) {
    lines.push(`sessionRole: ${profile.sessionRole}`)
  }
  if (profile.permissionMode) {
    lines.push(`permissionMode: ${profile.permissionMode}`)
  }
  if (profile.defaultPermissionPack) {
    lines.push(`defaultPermissionPack: ${profile.defaultPermissionPack}`)
  }

  // Optional array fields
  if (profile.hooks && profile.hooks.length > 0) {
    lines.push(`hooks:${serializeValue(profile.hooks)}`)
  }
  if (profile.allowedTools && profile.allowedTools.length > 0) {
    lines.push(`allowedTools:${serializeValue(profile.allowedTools)}`)
  }

  // Optional object fields
  if (profile.cliWeights && Object.keys(profile.cliWeights).length > 0) {
    lines.push(`cliWeights:${serializeValue(profile.cliWeights)}`)
  }
  if (profile.permissions) {
    const { allow, deny } = profile.permissions
    if ((allow && allow.length > 0) || (deny && deny.length > 0)) {
      lines.push(`permissions:${serializeValue(profile.permissions)}`)
    }
  }

  // Opaque generic properties bag (kit-agnostic) — preserved verbatim so it
  // survives a parse → serialize round-trip. Contents are never interpreted.
  if (profile.properties && Object.keys(profile.properties).length > 0) {
    lines.push(`properties:${serializeValue(profile.properties)}`)
  }

  lines.push('---')
  lines.push('')

  // System prompt as body
  if (profile.systemPrompt) {
    lines.push(profile.systemPrompt)
  }

  return lines.join('\n')
}
