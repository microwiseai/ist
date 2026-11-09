/**
 * Text matching utilities for sync operations
 */

/**
 * Normalize text for matching:
 * - Collapse multiple whitespace to single space
 * - Remove ANSI escape codes
 * - Remove markdown formatting (backticks, bold, etc.)
 * - Trim
 */
export function normalizeText(text: string): string {
  return text
    // Remove ANSI escape codes
    .replace(/\x1B\[[0-9;]*[A-Za-z]/g, '')
    .replace(/\x1B\][^\x07]*\x07/g, '') // OSC sequences
    // Remove markdown code blocks and inline code
    .replace(/```[\s\S]*?```/g, ' ')  // code blocks
    .replace(/`([^`]+)`/g, '$1')       // inline code -> just the content
    // Remove other markdown formatting
    .replace(/\*\*([^*]+)\*\*/g, '$1') // bold
    .replace(/\*([^*]+)\*/g, '$1')     // italic
    // Collapse whitespace
    .replace(/\s+/g, ' ')
    .trim()
}

/**
 * Extract last N characters as anchor text
 */
export function extractAnchor(text: string, minLen: number, maxLen: number): string | null {
  const normalized = normalizeText(text)

  if (normalized.length < minLen) {
    return null
  }

  // Take last maxLen characters
  const anchor = normalized.slice(-maxLen)
  return anchor
}

/**
 * Find anchor text in target, considering normalization
 * Returns the position after the match, or -1 if not found
 */
export function findAnchorPosition(target: string, anchor: string): number {
  const normalizedTarget = normalizeText(target)
  const normalizedAnchor = normalizeText(anchor)

  const pos = normalizedTarget.lastIndexOf(normalizedAnchor)

  if (pos === -1) {
    return -1
  }

  // Return position after the anchor
  return pos + normalizedAnchor.length
}

/**
 * Extract content after anchor position from original (non-normalized) text
 *
 * Strategy: Find anchor in normalized space, then map back to original
 */
export function extractContentAfterAnchor(
  originalTarget: string,
  anchor: string
): { content: string; position: number } | null {
  const normalizedTarget = normalizeText(originalTarget)
  const normalizedAnchor = normalizeText(anchor)

  // Find the anchor in normalized space
  const normPos = normalizedTarget.lastIndexOf(normalizedAnchor)

  if (normPos === -1) {
    return null
  }

  // Find the end position in normalized space
  const normEndPos = normPos + normalizedAnchor.length

  // Map normalized position back to original by scanning both strings
  let origPos = 0
  let normIdx = 0

  // Create a mapping: for each normalized position, find corresponding original position
  const normToOrig: number[] = []

  let i = 0
  while (i < originalTarget.length) {
    // Skip characters that get removed during normalization
    const char = originalTarget[i]

    // Check if this starts an ANSI sequence
    if (char === '\x1B') {
      // Skip ANSI sequence
      const ansiMatch = originalTarget.slice(i).match(/^\x1B(?:\[[0-9;]*[A-Za-z]|\][^\x07]*\x07)/)
      if (ansiMatch) {
        i += ansiMatch[0].length
        continue
      }
    }

    // Check if this is a backtick (removed in normalization)
    if (char === '`' || char === '*') {
      i++
      continue
    }

    // Whitespace handling - multiple whitespace becomes single space
    if (/\s/.test(char)) {
      // Skip all consecutive whitespace
      while (i < originalTarget.length && /\s/.test(originalTarget[i])) {
        i++
      }
      normToOrig.push(i)
      normIdx++
      continue
    }

    // Regular character
    normToOrig.push(i)
    normIdx++
    i++
  }

  // Find the original position corresponding to normEndPos
  if (normEndPos >= normToOrig.length) {
    // Anchor is at the very end
    return {
      content: '',
      position: originalTarget.length
    }
  }

  const origEndPos = normToOrig[normEndPos] || originalTarget.length

  return {
    content: originalTarget.slice(origEndPos).trim(),
    position: origEndPos
  }
}

function escapeRegex(str: string): string {
  return str.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
}

/**
 * Simple fuzzy find: try progressively shorter anchors
 */
export function fuzzyFindAnchor(
  target: string,
  fullAnchor: string,
  minLen: number
): { content: string; position: number } | null {
  // Try full anchor first
  let result = extractContentAfterAnchor(target, fullAnchor)
  if (result) return result

  // Try progressively shorter anchors (taking from end)
  const steps = [0.8, 0.6, 0.4]

  for (const ratio of steps) {
    const len = Math.max(minLen, Math.floor(fullAnchor.length * ratio))
    const shorterAnchor = fullAnchor.slice(-len)

    result = extractContentAfterAnchor(target, shorterAnchor)
    if (result) return result
  }

  return null
}
