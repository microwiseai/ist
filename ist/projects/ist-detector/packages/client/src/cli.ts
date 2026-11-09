#!/usr/bin/env node
/**
 * ist-status-log - View status change history
 */

import { createReadStream, existsSync, statSync } from 'fs'
import { createInterface } from 'readline'
import { join } from 'path'
import { spawn } from 'child_process'

const STATUS_LOG_DIR = process.env.STATUS_LOG_DIR ?? join(process.env.HOME ?? '/tmp', '.ist', 'logs')
const STATUS_LOG_FILE = join(STATUS_LOG_DIR, 'status-history.jsonl')

const args = process.argv.slice(2)
const showPath = args.includes('--path') || args.includes('-p')
const isFollow = args.includes('-f') || args.includes('--follow')
const countIdx = args.findIndex(a => a === '-n' || a === '--lines')
const count = countIdx >= 0 ? parseInt(args[countIdx + 1]) || 20 : 20

async function main() {
  if (showPath) {
    console.log(STATUS_LOG_FILE)
    process.exit(0)
  }

  if (!existsSync(STATUS_LOG_FILE)) {
    console.log(`No status history yet.`)
    console.log(`Log file: ${STATUS_LOG_FILE}`)
    process.exit(0)
  }

  if (isFollow) {
    // Use tail -f for following
    const tail = spawn('tail', ['-f', STATUS_LOG_FILE], { stdio: 'inherit' })
    tail.on('error', () => {
      console.error('Failed to spawn tail command')
      process.exit(1)
    })
    return
  }

  // Read last N lines
  const lines: string[] = []
  const rl = createInterface({
    input: createReadStream(STATUS_LOG_FILE),
    crlfDelay: Infinity
  })

  for await (const line of rl) {
    lines.push(line)
    if (lines.length > count) lines.shift()
  }

  for (const line of lines) {
    try {
      const entry = JSON.parse(line)
      const time = new Date(entry.ts).toLocaleTimeString()
      console.log(`[${time}] ${entry.session}: ${entry.from} → ${entry.to}`)
    } catch {
      console.log(line)
    }
  }
}

main().catch(console.error)
