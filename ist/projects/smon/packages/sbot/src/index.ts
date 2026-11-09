#!/usr/bin/env node

/**
 * sbot - Session Permission Utilities
 *
 * CLI utilities for permission handling and safety checks.
 * Main monitoring is done by smon (which uses sbot as a library).
 *
 * Usage:
 *   sbot decide <session> <decision> [reason]
 *   sbot check <input>
 *   sbot test <text>
 *   sbot list
 */

import { Command } from 'commander';
import chalk from 'chalk';
import { readFileSync } from 'fs';
import { join, dirname } from 'path';
import { fileURLToPath } from 'url';
import { isTmuxAvailable, listSessions, sessionExists, sendApproval, sendEscape } from './tmux.js';
import { detectPermissionRequest, isWaitingForInput } from './patterns.js';
import { spawnSync } from 'child_process';
import { approverWorkspace, approverWorkspaceTrusted } from './approverScreen.js';

// ESM equivalent of __dirname
const __filename = fileURLToPath(import.meta.url);
const __dirname = dirname(__filename);

// Read version from package.json
function getVersion(): string {
  try {
    // Try multiple paths for package.json
    const paths = [
      join(__dirname, '..', 'package.json'),
      join(__dirname, 'package.json'),
    ];
    for (const p of paths) {
      try {
        const pkg = JSON.parse(readFileSync(p, 'utf-8'));
        return pkg.version || '0.0.0';
      } catch { /* try next */ }
    }
  } catch { /* ignore */ }
  return '0.0.0';
}

const program = new Command();

program
  .name('sbot')
  .description('Session permission utilities - safety checks and decision execution')
  .version(getVersion());

// List command
program
  .command('list')
  .alias('ls')
  .description('List available tmux sessions')
  .action(async () => {
    if (!(await isTmuxAvailable())) {
      console.error(chalk.red('Error: tmux is not installed or not available'));
      process.exit(1);
    }

    const sessions = await listSessions();
    if (sessions.length === 0) {
      console.log(chalk.yellow('No tmux sessions found'));
      return;
    }

    console.log(chalk.cyan('Available sessions:'));
    sessions.forEach(s => {
      // Strip ist-- prefix for display if present
      const displayName = s.startsWith('ist--') ? s.slice(5) : s;
      console.log(chalk.white(`  - ${displayName}`));
    });
  });


// Test command - test pattern detection
program
  .command('test')
  .description('Test permission detection on sample terminal output')
  .argument('<text>', 'Sample text to test')
  .action((text: string) => {
    console.log(chalk.cyan('Testing detection...\n'));
    console.log(chalk.gray(`Input: "${text.substring(0, 100)}${text.length > 100 ? '...' : ''}"\n`));

    const waiting = isWaitingForInput(text);
    console.log(chalk.white(`Waiting for input: ${waiting}`));

    const request = detectPermissionRequest(text);
    if (request) {
      console.log(chalk.green('\nPermission request detected:'));
      console.log(chalk.white(`  Type: ${request.type}`));
      console.log(chalk.white(`  Action: ${request.action}`));
      console.log(chalk.white(`  Target: ${request.target || 'N/A'}`));
    } else {
      console.log(chalk.yellow('\nNo permission request detected'));
    }
  });

// Decide command - for approver session to respond
program
  .command('decide')
  .description('Send approval decision (used by approver session)')
  .argument('<session>', 'Target session name')
  .argument('<decision>', 'Decision: approve, reject, or escalate')
  .argument('[reason]', 'Reason for decision', 'AI decision')
  .action(async (session: string, decision: string, reason: string) => {
    const validDecisions = ['approve', 'reject', 'escalate'];
    if (!validDecisions.includes(decision.toLowerCase())) {
      console.error(chalk.red(`Invalid decision: ${decision}`));
      console.error(chalk.gray(`Valid: ${validDecisions.join(', ')}`));
      process.exit(1);
    }

    const d = decision.toLowerCase();
    const tmuxSession = session.startsWith('ist--') ? session : `ist--${session}`;

    // Check session exists
    if (!(await sessionExists(session))) {
      console.error(chalk.red(`Session not found: ${session}`));
      process.exit(1);
    }

    // Execute decision
    if (d === 'approve') {
      await sendApproval(tmuxSession);
      console.log(chalk.green(`[DECISION] approve`));
      console.log(chalk.gray(`[REASON] ${reason}`));
      console.log(chalk.green(`✓ Approved: ${session}`));
    } else if (d === 'reject') {
      await sendEscape(tmuxSession);
      console.log(chalk.red(`[DECISION] reject`));
      console.log(chalk.gray(`[REASON] ${reason}`));
      console.log(chalk.red(`✗ Rejected: ${session}`));
    } else {
      // escalate - just output, don't act
      console.log(chalk.yellow(`[DECISION] escalate`));
      console.log(chalk.gray(`[REASON] ${reason}`));
      console.log(chalk.yellow(`⚠ Escalated: ${session}`));
    }
  });

// approver-setup: one-time, MANUAL trust of the neutral approver folder.
// sbot never accepts Claude's trust dialog itself (owner rule 2026-10-10) and
// never writes ~/.claude.json: this runs the CLI in the folder in the
// foreground so the owner picks "Yes, I trust this folder" by hand.
program
  .command('approver-setup')
  .description('One-time: trust the neutral approver folder by hand (runs the CLI there in the foreground)')
  .option('--check', 'only report whether the folder is trusted (exit 1 if not)')
  .option('--cli <bin>', 'CLI binary to run', 'claude')
  .action((opts: { check?: boolean; cli: string }) => {
    const dir = approverWorkspace();
    const trusted = approverWorkspaceTrusted(dir);
    if (trusted) {
      console.log(chalk.green(`✓ approver folder trusted: ${dir}`));
      return;
    }
    if (opts.check) {
      console.log(chalk.yellow(`✗ approver folder NOT trusted${trusted === null ? ' (cannot read Claude state)' : ''}: ${dir}`));
      console.log(chalk.gray('  run: sbot approver-setup'));
      process.exit(1);
    }
    console.log(chalk.cyan(`Approver folder: ${dir}`));
    console.log(chalk.cyan('Starting the CLI there. In the trust dialog choose "Yes, I trust this folder", then type /exit.'));
    console.log(chalk.gray('(Empty, sbot-only folder: approvers use no tools and read no repo settings.)'));
    const r = spawnSync(opts.cli, [], { cwd: dir, stdio: 'inherit' });
    if (r.error) {
      console.error(chalk.red(`could not run ${opts.cli}: ${r.error.message}`));
      process.exit(1);
    }
    const after = approverWorkspaceTrusted(dir);
    if (after) {
      console.log(chalk.green(`✓ approver folder trusted: ${dir}`));
      console.log(chalk.gray('  Approver sessions still showing the trust dialog: tmux kill-session -t <ist--sbot-…-approver> (smon restarts them).'));
    } else {
      console.log(chalk.yellow(`✗ still not trusted${after === null ? ' (cannot read Claude state)' : ''}: ${dir}`));
      process.exit(1);
    }
  });

// Parse and execute
void program.parseAsync();
