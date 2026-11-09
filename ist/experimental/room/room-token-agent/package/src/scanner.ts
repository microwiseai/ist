import {
  registerDefaultTokenReaders,
  scanAllCliProviders,
  sumTokenUsage,
  totalTokenCount,
} from '@ist/token-stats-core'
import type { Provider, TokenSnapshot } from './types.js'

let readersRegistered = false

/**
 * Scan all CLI providers and aggregate token usage per provider.
 * Each provider's sessions are summed into a single TokenSnapshot.
 * Automatically registers default readers on first call.
 */
export async function scanAllProviders(providers: Provider[]): Promise<TokenSnapshot[]> {
  if (!readersRegistered) {
    registerDefaultTokenReaders()
    readersRegistered = true
  }

  const results = await scanAllCliProviders()
  const snapshots: TokenSnapshot[] = []

  for (const result of results) {
    // result.provider is the upstream widened TokenProvider (`… | string`).
    // Narrow it to the closed room Provider by matching the requested list —
    // `provider` is then typed Provider with no cast.
    const provider = providers.find(p => p === result.provider)
    if (!provider) continue
    if (result.sessions.length === 0) continue

    const usage = sumTokenUsage(result.sessions.map(s => s.tokenUsage))

    snapshots.push({
      provider,
      timestamp: new Date(),
      ...usage,
      totalTokens: totalTokenCount(usage),
    })
  }

  return snapshots
}
