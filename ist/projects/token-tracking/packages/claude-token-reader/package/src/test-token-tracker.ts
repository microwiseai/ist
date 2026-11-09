#!/usr/bin/env tsx
/**
 * Test script for TokenTracker
 * Run: npx tsx src/test-token-tracker.ts
 */

import { TokenTracker } from './token-tracker.js'
import { listAllSessions } from './session-reader.js'

async function main() {
  console.log('\n=== TokenTracker Test ===\n')

  // Get a recent session to test with
  const sessions = await listAllSessions()

  if (sessions.length === 0) {
    console.log('No Claude sessions found. Run Claude Code first.')
    return
  }

  console.log(`Found ${sessions.length} sessions`)
  console.log(`Testing with most recent: ${sessions[0].sessionId}\n`)

  const tracker = new TokenTracker(sessions[0].sessionId)

  // Initialize
  const found = await tracker.init()
  console.log(`Session file found: ${found}`)

  if (!found) {
    console.log('Could not find session file')
    return
  }

  // Get total usage
  const total = await tracker.getTotal()
  if (total) {
    console.log('\nTotal usage:')
    console.log(`  Input tokens: ${total.inputTokens.toLocaleString()}`)
    console.log(`  Output tokens: ${total.outputTokens.toLocaleString()}`)
    console.log(`  Cache creation: ${total.cacheCreationTokens.toLocaleString()}`)
    console.log(`  Cache read: ${total.cacheReadTokens.toLocaleString()}`)
    console.log(`  Total: ${total.totalTokens.toLocaleString()}`)
    console.log(`  Cost: $${total.estimatedCostUSD.toFixed(4)}`)
    console.log(`  Messages: ${total.messageCount}`)
  }

  // Test delta (should be null since no change)
  console.log('\nTesting getDelta (should be null - no change):')
  const delta1 = await tracker.getDelta()
  console.log(`  Delta: ${delta1 ? JSON.stringify(delta1) : 'null (no change)'}`)

  // Reset and test again
  console.log('\nResetting tracker...')
  tracker.reset()

  const delta2 = await tracker.getDelta()
  console.log('Delta after reset (should show full usage as delta):')
  if (delta2) {
    console.log(`  Total tokens: ${delta2.totalTokens.toLocaleString()}`)
    console.log(`  Cost: $${delta2.estimatedCostUSD.toFixed(4)}`)
  }

  console.log('\n=== Test Complete ===\n')
}

main().catch(console.error)
