#!/usr/bin/env node

/**
 * smon - Session Monitor Daemon
 *
 * CLI entry point that combines:
 * - @ist/smon-core: SessionMonitor, Notifier
 * - @ist/smon-approval: Approver
 * - @ist/sbot: Approval strategies
 */

import { Command } from 'commander'
import { readFileSync } from 'fs'
import { join, dirname } from 'path'
import { fileURLToPath } from 'url'

import { registerWatchCommand } from './cli/watch.js'
import { registerStopCommand } from './cli/stop.js'
import { registerReconnectCommand } from './cli/reconnect.js'
import { registerStatusCommand } from './cli/status.js'
import { registerListCommand } from './cli/list.js'
import { registerPromptCommand } from './cli/prompt.js'
import { registerPassCommand } from './cli/pass.js'
import { registerGatekeeperCommand } from './cli/gatekeeper.js'
import { registerAllowAlias, registerRulesAlias } from './cli/passAlias.js'
import { registerConfigCommand } from './cli/config.js'
import { registerPromptsCommand } from './cli/prompts.js'
import { registerSyncCommand } from './cli/sync.js'

const __dirname = dirname(fileURLToPath(import.meta.url))
const pkg = JSON.parse(readFileSync(join(__dirname, '..', 'package.json'), 'utf-8'))
const VERSION = pkg.version

const program = new Command()

program
  .name('smon')
  .description(
    'Session monitor daemon - auto-approve & notify on events\n' +
    'AI auto-approval (Tier B): see `smon watch --strategy session` (config: `smon config`).'
  )
  .version(VERSION)

// Register commands
registerWatchCommand(program)
registerListCommand(program)
registerPromptCommand(program)
registerStatusCommand(program)
registerStopCommand(program)
registerSyncCommand(program)
registerReconnectCommand(program)
registerPassCommand(program)
registerGatekeeperCommand(program)
// Deprecated aliases (passbook P1): warn and forward to `smon pass`.
registerAllowAlias(program)
registerRulesAlias(program)
registerConfigCommand(program)
registerPromptsCommand(program)

program.parse()
