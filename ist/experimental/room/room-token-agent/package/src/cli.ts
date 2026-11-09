#!/usr/bin/env node

import { loadConfig } from './config.js'
import { startAgent } from './agent.js'

const args = process.argv.slice(2)
const once = args.includes('--once')
const config = loadConfig(args)

startAgent(config, once).catch(err => {
  console.error('Fatal:', err)
  process.exit(1)
})
