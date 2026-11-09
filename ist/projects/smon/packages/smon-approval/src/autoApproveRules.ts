/**
 * AutoApproveRules — runtime regex allow-rules for the Tier D deterministic gate.
 *
 * Holds a live, replaceable set of regex rules (process-scoped). Matching a
 * request's target against any rule yields an immediate Tier D MATCH (approve).
 *
 * This logic was previously embedded in sbot's DeterministicStrategy. It has
 * been promoted into the Tier D gate (smon-approval) so that ALL deterministic
 * judgment lives in one place. The regex source strings are unchanged, so the
 * on-disk config (~/.ist/smon/allow-patterns.json, `{ "patterns": [...] }`)
 * remains fully backward-compatible.
 */

export class AutoApproveRules {
  private regexes: Map<string, RegExp> = new Map()

  constructor(patterns?: string[]) {
    if (patterns) {
      for (const p of patterns) this.addPattern(p)
    }
  }

  /**
   * Add a single rule. Returns false if the pattern is not a valid regex.
   */
  addPattern(pattern: string): boolean {
    try {
      this.regexes.set(pattern, new RegExp(pattern, 'i'))
      return true
    } catch {
      console.warn(`[AutoApproveRules] Invalid pattern: ${pattern}`)
      return false
    }
  }

  /** Remove a rule. Returns true if it existed. */
  removePattern(pattern: string): boolean {
    return this.regexes.delete(pattern)
  }

  /** Current rule source strings. */
  getPatterns(): string[] {
    return Array.from(this.regexes.keys())
  }

  /** Atomically replace the entire rule set. */
  replacePatterns(patterns: string[]): void {
    const next = new Map<string, RegExp>()
    for (const p of patterns) {
      try {
        next.set(p, new RegExp(p, 'i'))
      } catch {
        console.warn(`[AutoApproveRules] Invalid pattern: ${p}`)
      }
    }
    this.regexes = next
  }

  get size(): number {
    return this.regexes.size
  }

  /**
   * Match a target string against the rule set.
   * @returns the matched rule source string, or null if no rule matched.
   */
  match(target: string | undefined): string | null {
    if (!target || this.regexes.size === 0) return null
    for (const [source, regex] of this.regexes) {
      if (regex.test(target)) return source
    }
    return null
  }
}
