/**
 * @ist/basic-messenger - Session name resolver
 *
 * Resolves logical session names to tmux session IDs.
 * Supports auto-discovery of sessions by prefix.
 */

import { ResolvedSession, ResolverOptions } from './types'
import * as tmux from './tmux'
import { DEFAULT_PREFIXES } from './prefixes.js'

export class SessionResolver {
  private prefixes: string[]
  private cache: Map<string, ResolvedSession> = new Map()

  constructor(options?: ResolverOptions) {
    this.prefixes = options?.prefixes ?? [...DEFAULT_PREFIXES]
  }

  /**
   * Resolve name to tmux session
   * Tries multiple resolution strategies:
   * 1. Cache lookup
   * 2. Exact match
   * 3. Prefix + name
   * 4. Auto-discover
   */
  async resolve(name: string): Promise<ResolvedSession | null> {
    // 1. Check cache
    const cached = this.cache.get(name)
    if (cached) {
      // Verify still exists
      if (await tmux.hasSession(cached.tmuxSession)) {
        return cached
      }
      this.cache.delete(name)
    }

    // 2. Try exact match
    if (await tmux.hasSession(name)) {
      const resolved = { name, tmuxSession: name }
      this.cache.set(name, resolved)
      return resolved
    }

    // 3. Try each prefix
    for (const prefix of this.prefixes) {
      const tmuxSession = `${prefix}${name}`
      if (await tmux.hasSession(tmuxSession)) {
        const resolved = { name, tmuxSession }
        this.cache.set(name, resolved)
        return resolved
      }
    }

    // 4. Auto-discover and retry
    await this.discover()
    return this.cache.get(name) ?? null
  }

  /**
   * Register a name → tmux mapping
   */
  register(name: string, tmuxSession: string): void {
    this.cache.set(name, { name, tmuxSession })
  }

  /**
   * List all known sessions (from cache)
   */
  list(): ResolvedSession[] {
    return Array.from(this.cache.values())
  }

  /**
   * Auto-discover sessions matching known prefixes
   */
  async discover(): Promise<ResolvedSession[]> {
    const discovered: ResolvedSession[] = []
    const sessions = await tmux.listSessions()

    for (const tmuxSession of sessions) {
      for (const prefix of this.prefixes) {
        if (tmuxSession.startsWith(prefix)) {
          const name = tmuxSession.slice(prefix.length)
          if (name && !this.cache.has(name)) {
            const resolved = { name, tmuxSession }
            this.cache.set(name, resolved)
            discovered.push(resolved)
          }
          break
        }
      }
    }

    return discovered
  }

  /**
   * Get current tmux session name (if running in tmux)
   */
  async getCurrentSession(): Promise<string | null> {
    return tmux.getCurrentSession()
  }

  /**
   * Clear cache
   */
  clearCache(): void {
    this.cache.clear()
  }
}
