import type { AgentConfig } from './types.js'
import { scanAllProviders } from './scanner.js'
import { pushTokens } from './pusher.js'

export async function startAgent(config: AgentConfig, once = false): Promise<void> {
  const intervalSec = Math.round(config.scanInterval / 1000)
  console.log('room-token-agent starting...')
  console.log('  Server:', config.serverUrl)
  console.log('  User:', config.userId)
  console.log('  Providers:', config.providers.join(', '))
  console.log('  Mode:', once ? 'once' : `daemon (every ${intervalSec}s)`)
  console.log('  Auth:', config.apiKey ? 'X-Agent-Key set' : 'NONE (set ROOM_AGENT_API_KEY or --api-key)')
  if (!config.apiKey) {
    console.warn('  ⚠ No API key — pushes will be rejected if the server requires auth.')
  }
  console.log()

  let lastPushAt: string | null = null
  let pushCount = 0
  let authWarned = false

  const tick = async () => {
    const ts = new Date().toISOString().slice(11, 19)
    try {
      const snapshots = await scanAllProviders(config.providers)

      if (snapshots.length === 0) {
        console.log(`[${ts}] No token data found`)
        return
      }

      const result = await pushTokens(config.serverUrl, config.userId, snapshots, config.apiKey)

      if (result.ok) {
        pushCount++
        authWarned = false // recovered — allow a fresh warning if auth breaks later
        lastPushAt = new Date().toISOString()
        const summary = snapshots
          .map(s => `${s.provider}:${s.totalTokens.toLocaleString()}tok`)
          .join(', ')
        console.log(`[${ts}] Push #${pushCount} — ${snapshots.length} providers — ${summary}`)
      } else if (result.authFailed) {
        // Auth/config failure — surface a prominent, actionable banner once,
        // then keep it terse on subsequent ticks to avoid log spam.
        console.error(`[${ts}] Push failed: ${result.error}`)
        if (!authWarned) {
          authWarned = true
          console.error('  ┌──────────────────────────────────────────────────────────────')
          console.error('  │ ⚠ AGENT AUTHENTICATION FAILED — token pushes are being rejected.')
          console.error('  │   Set ROOM_AGENT_API_KEY (or pass --api-key) to the server\'s key.')
          console.error('  │   Pushes will keep failing until the key matches.')
          console.error('  └──────────────────────────────────────────────────────────────')
        }
      } else {
        // Non-auth failure (e.g. network/5xx): reset the latch so a subsequent
        // auth failure shows the banner again.
        authWarned = false
        console.error(`[${ts}] Push failed: ${result.error}`)
      }
    } catch (err) {
      console.error(`[${ts}] Scan error:`, err instanceof Error ? err.message : err)
    }
  }

  // Initial scan
  await tick()

  if (once) {
    console.log('Done (--once mode)')
    return
  }

  // Daemon mode — recurring scan with graceful shutdown
  const timer = setInterval(tick, config.scanInterval)

  const shutdown = (signal: string) => {
    console.log(`\n[${signal}] Shutting down...`)
    clearInterval(timer)
    console.log(`  Total pushes: ${pushCount}`)
    if (lastPushAt) console.log(`  Last push: ${lastPushAt}`)
    console.log('  Goodbye!')
    process.exit(0)
  }

  process.on('SIGINT', () => shutdown('SIGINT'))
  process.on('SIGTERM', () => shutdown('SIGTERM'))

  console.log(`Agent running (every ${intervalSec}s). Press Ctrl+C to stop.`)
}
