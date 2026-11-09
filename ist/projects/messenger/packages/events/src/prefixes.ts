/** Known tmux session-name prefixes (shared by the resolver and the event log). */
export const DEFAULT_PREFIXES: readonly string[] = ['ist--', 'logsession-']

/** Strip the first matching known prefix (e.g. 'ist--msg-mgr' → 'msg-mgr'); unchanged otherwise. */
export function stripKnownPrefix(name: string, prefixes: readonly string[] = DEFAULT_PREFIXES): string {
  for (const p of prefixes) {
    if (name.startsWith(p) && name.length > p.length) return name.slice(p.length)
  }
  return name
}
