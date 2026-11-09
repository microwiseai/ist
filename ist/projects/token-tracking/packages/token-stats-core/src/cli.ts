#!/usr/bin/env node
/**
 * Token Stats CLI
 */

import {
  getAllSessionStatsWithNames,
  getSessionStats,
  listIstSessions,
} from './session-mapper.js';
import {
  getDailyStats,
  getHourlyStats,
  getSummary,
} from './stats-calculator.js';
import { scanAllCliProviders, scanCliProvider } from './cli-scanner.js';
import { registerDefaultTokenReaders } from './default-readers.js';
import { getRegisteredTokenReader } from './reader-registry.js';
import type { CliProvider, CliScanResult } from './types.js';

const TOKEN_API_URL = process.env.TOKEN_API_URL || 'https://tokens.ism.microwiseai.com';

async function main() {
  registerDefaultTokenReaders();

  const args = process.argv.slice(2);
  const command = args[0] ?? 'help';

  switch (command) {
    case 'scan':
      await cmdScan();
      break;
    case 'cli-scan':
      await cmdCliScan(args);
      break;
    case 'show':
      await cmdShow(args[1]);
      break;
    case 'daily':
      await cmdDaily(parseNumberArg(args, '-n', 7));
      break;
    case 'hourly':
      await cmdHourly(parseNumberArg(args, '-n', 24));
      break;
    case 'summary':
      await cmdSummary();
      break;
    case 'push':
      await cmdPush(args);
      break;
    case 'push-session':
      await cmdPushSession(args);
      break;
    case 'help':
    default:
      showHelp();
      break;
  }
}

function parseNumberArg(args: string[], flag: string, defaultVal: number): number {
  const idx = args.indexOf(flag);
  if (idx !== -1 && args[idx + 1]) {
    const val = parseInt(args[idx + 1], 10);
    return isNaN(val) ? defaultVal : val;
  }
  return defaultVal;
}

// ─────────────────────────────────────────────────────────────────
// Commands
// ─────────────────────────────────────────────────────────────────

async function cmdScan() {
  console.log('\nScanning sessions...\n');

  const sessions = await getAllSessionStatsWithNames();

  if (sessions.length === 0) {
    console.log('No sessions found.');
    return;
  }

  // Table header
  console.log(
    padEnd('Session', 24) +
      padStart('Tokens', 12) +
      padStart('Cost', 10) +
      padStart('Msgs', 6) +
      '  Date'
  );
  console.log('─'.repeat(70));

  // Table rows
  for (const s of sessions) {
    const total =
      s.tokenUsage.inputTokens +
      s.tokenUsage.outputTokens +
      s.tokenUsage.cacheCreationInputTokens +
      s.tokenUsage.cacheReadInputTokens;

    console.log(
      padEnd(truncate(s.sessionName, 22), 24) +
        padStart(formatNumber(total), 12) +
        padStart(formatCost(s.tokenUsage.estimatedCostUSD), 10) +
        padStart(String(s.messageCount), 6) +
        '  ' +
        formatDateShort(s.startTime)
    );
  }

  // Summary
  const summary = getSummary(sessions);
  console.log('─'.repeat(70));
  console.log(
    padEnd('Total', 24) +
      padStart(formatNumber(summary.totalTokens), 12) +
      padStart(formatCost(summary.totalCostUSD), 10) +
      padStart(String(sessions.reduce((a, s) => a + s.messageCount, 0)), 6)
  );
  console.log(`\n${sessions.length} sessions found.\n`);
}

async function cmdCliScan(args: string[]) {
  const provider = parseProviderArg(args);
  const options = { estimateText: args.includes('--estimate-text') };
  const results = provider
    ? [await scanCliProvider(provider, options)]
    : await scanAllCliProviders(options);

  console.log('\nCLI Token Log Scan\n');
  console.log(
    padEnd('Tool', 10) +
      padEnd('Session', 30) +
      padStart('Tokens', 12) +
      padStart('Input', 12) +
      padStart('Output', 12) +
      padStart('Cache', 12) +
      padStart('Msgs', 7) +
      '  Status'
  );
  console.log('-'.repeat(112));

  for (const result of results) {
    printCliScanResult(result);
  }
}

function parseProviderArg(args: string[]): CliProvider | undefined {
  const idx = args.indexOf('--provider');
  const value = idx !== -1 ? args[idx + 1] : undefined;
  if (!value) return undefined;
  if (['claude', 'gemini', 'codex', 'cursor'].includes(value)) {
    return value as CliProvider;
  }
  console.error(`Unknown provider: ${value}`);
  console.error('Expected one of: claude, gemini, codex, cursor');
  process.exit(1);
}

function printCliScanResult(result: CliScanResult) {
  if (result.sessions.length === 0) {
    console.log(
      padEnd(result.provider, 10) +
        padEnd('(none)', 30) +
        padStart('0', 12) +
        padStart('0', 12) +
        padStart('0', 12) +
        padStart('0', 12) +
        padStart('0', 7) +
        '  no sessions'
    );
  }

  for (const session of result.sessions) {
    const usage = session.tokenUsage;
    const cache = usage.cacheCreationInputTokens + usage.cacheReadInputTokens;
    const total = usage.inputTokens + usage.outputTokens + cache;
    console.log(
      padEnd(session.provider, 10) +
        padEnd(truncate(session.sessionId, 28), 30) +
        padStart(formatNumber(total), 12) +
        padStart(formatNumber(usage.inputTokens), 12) +
        padStart(formatNumber(usage.outputTokens), 12) +
        padStart(formatNumber(cache), 12) +
        padStart(String(session.messageCount), 7) +
        `  ${session.status}${session.note ? ` - ${truncate(session.note, 44)}` : ''}`
    );
  }

  for (const warning of result.warnings) {
    console.log(`  warning: ${warning}`);
  }
}

async function cmdShow(sessionName?: string) {
  if (!sessionName) {
    console.error('Usage: token-stats show <session-name>');
    process.exit(1);
  }

  const stats = await getSessionStats(sessionName);

  if (!stats) {
    // Try to find similar sessions
    const mappings = await listIstSessions();
    const similar = mappings.filter((m) =>
      m.sessionName.toLowerCase().includes(sessionName.toLowerCase())
    );

    console.error(`Session "${sessionName}" not found.`);
    if (similar.length > 0) {
      console.log('\nDid you mean:');
      for (const m of similar.slice(0, 5)) {
        console.log(`  - ${m.sessionName}`);
      }
    }
    process.exit(1);
  }

  const { tokenUsage } = stats;
  const total =
    tokenUsage.inputTokens +
    tokenUsage.outputTokens +
    tokenUsage.cacheCreationInputTokens +
    tokenUsage.cacheReadInputTokens;

  console.log(`
Session: ${sessionName}
─────────────────────────────────
Started:      ${stats.startTime.toISOString()}
Messages:     ${stats.messageCount}

Token Usage:
  Input:      ${formatNumber(tokenUsage.inputTokens).padStart(12)}
  Output:     ${formatNumber(tokenUsage.outputTokens).padStart(12)}
  Cache (+):  ${formatNumber(tokenUsage.cacheCreationInputTokens).padStart(12)}
  Cache (R):  ${formatNumber(tokenUsage.cacheReadInputTokens).padStart(12)}
  ──────────  ────────────
  Total:      ${formatNumber(total).padStart(12)}

Estimated Cost: ${formatCost(tokenUsage.estimatedCostUSD)}
`);
}

async function cmdDaily(days: number) {
  console.log(`\nDaily Statistics (last ${days} days)\n`);

  const sessions = await getAllSessionStatsWithNames();
  const daily = getDailyStats(sessions, days);

  // Table header
  console.log(
    padEnd('Date', 12) +
      padStart('Tokens', 14) +
      padStart('Input', 12) +
      padStart('Output', 12) +
      padStart('Cache', 12) +
      padStart('Cost', 10) +
      padStart('Sessions', 10)
  );
  console.log('─'.repeat(82));

  for (const d of daily) {
    console.log(
      padEnd(d.date, 12) +
        padStart(formatNumber(d.totalTokens), 14) +
        padStart(formatNumber(d.inputTokens), 12) +
        padStart(formatNumber(d.outputTokens), 12) +
        padStart(formatNumber(d.cacheTokens), 12) +
        padStart(formatCost(d.totalCostUSD), 10) +
        padStart(String(d.sessionCount), 10)
    );
  }

  // Total
  const totals = daily.reduce(
    (acc, d) => ({
      tokens: acc.tokens + d.totalTokens,
      cost: acc.cost + d.totalCostUSD,
      sessions: acc.sessions + d.sessionCount,
    }),
    { tokens: 0, cost: 0, sessions: 0 }
  );

  console.log('─'.repeat(82));
  console.log(
    padEnd('Total', 12) +
      padStart(formatNumber(totals.tokens), 14) +
      padStart('', 12) +
      padStart('', 12) +
      padStart('', 12) +
      padStart(formatCost(totals.cost), 10) +
      padStart(String(totals.sessions), 10)
  );
  console.log();
}

async function cmdHourly(hours: number) {
  console.log(`\nHourly Statistics (last ${hours} hours)\n`);

  const sessions = await getAllSessionStatsWithNames();
  const hourly = getHourlyStats(sessions, hours);

  // Table header
  console.log(padEnd('Hour', 18) + padStart('Tokens', 14) + padStart('Cost', 10));
  console.log('─'.repeat(42));

  for (const h of hourly) {
    // Show hour in local format
    const hourDisplay = h.hour.replace('T', ' ');
    console.log(
      padEnd(hourDisplay, 18) +
        padStart(formatNumber(h.totalTokens), 14) +
        padStart(formatCost(h.totalCostUSD), 10)
    );
  }

  // Total
  const totals = hourly.reduce(
    (acc, h) => ({
      tokens: acc.tokens + h.totalTokens,
      cost: acc.cost + h.totalCostUSD,
    }),
    { tokens: 0, cost: 0 }
  );

  console.log('─'.repeat(42));
  console.log(
    padEnd('Total', 18) +
      padStart(formatNumber(totals.tokens), 14) +
      padStart(formatCost(totals.cost), 10)
  );
  console.log();
}

async function cmdSummary() {
  const sessions = await getAllSessionStatsWithNames();

  if (sessions.length === 0) {
    console.log('\nNo sessions found.\n');
    return;
  }

  const summary = getSummary(sessions);

  console.log(`
═══════════════════════════════════════
         TOKEN USAGE SUMMARY
═══════════════════════════════════════

Sessions:     ${String(summary.sessionCount).padStart(12)}
Total Tokens: ${formatNumber(summary.totalTokens).padStart(12)}
Total Cost:   ${formatCost(summary.totalCostUSD).padStart(12)}

Date Range:
  From: ${summary.dateRange.start.toISOString().slice(0, 10)}
  To:   ${summary.dateRange.end.toISOString().slice(0, 10)}

═══════════════════════════════════════
`);
}

async function cmdPush(args: string[]) {
  // Parse arguments
  const userIdIdx = args.indexOf('--user');
  const userId = userIdIdx !== -1 ? args[userIdIdx + 1] : process.env.USER_ID;
  const daysIdx = args.indexOf('-n');
  const days = daysIdx !== -1 ? parseInt(args[daysIdx + 1], 10) : 7;
  const dryRun = args.includes('--dry-run');

  if (!userId) {
    console.error('Error: User ID required');
    console.error('Usage: token-stats push --user <user-id> [-n <days>] [--dry-run]');
    console.error('Or set USER_ID environment variable');
    process.exit(1);
  }

  console.log(`\nPushing token stats to ${TOKEN_API_URL}`);
  console.log(`User ID: ${userId}`);
  console.log(`Period: last ${days} days`);
  if (dryRun) console.log('Mode: DRY RUN (no actual push)\n');
  else console.log();

  // Get sessions from last N days
  const sessions = await getAllSessionStatsWithNames();
  const cutoff = new Date();
  cutoff.setDate(cutoff.getDate() - days);

  const recentSessions = sessions.filter((s) => s.startTime >= cutoff);

  if (recentSessions.length === 0) {
    console.log('No sessions found in the specified period.');
    return;
  }

  console.log(`Found ${recentSessions.length} sessions to push\n`);

  let success = 0;
  let failed = 0;

  for (const session of recentSessions) {
    const { tokenUsage } = session;
    const total =
      tokenUsage.inputTokens +
      tokenUsage.outputTokens +
      tokenUsage.cacheCreationInputTokens +
      tokenUsage.cacheReadInputTokens;

    const payload = {
      machineId: userId,
      sessionId: session.sessionId,
      tokens: {
        input: tokenUsage.inputTokens,
        output: tokenUsage.outputTokens,
        cache: tokenUsage.cacheCreationInputTokens + tokenUsage.cacheReadInputTokens,
        total,
      },
      costUSD: tokenUsage.estimatedCostUSD,
      timestamp: session.startTime.toISOString(),
    };

    if (dryRun) {
      console.log(`  [DRY] ${truncate(session.sessionName, 30)} - ${formatNumber(total)} tokens, ${formatCost(tokenUsage.estimatedCostUSD)}`);
      success++;
      continue;
    }

    try {
      const resp = await fetch(`${TOKEN_API_URL}/api/tokens`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(payload),
      });

      if (resp.ok) {
        console.log(`  ✓ ${truncate(session.sessionName, 30)} - ${formatNumber(total)} tokens`);
        success++;
      } else {
        const err = await resp.text();
        console.log(`  ✗ ${truncate(session.sessionName, 30)} - ${err}`);
        failed++;
      }
    } catch (err) {
      console.log(`  ✗ ${truncate(session.sessionName, 30)} - ${err instanceof Error ? err.message : 'Unknown error'}`);
      failed++;
    }
  }

  console.log(`\nDone: ${success} pushed, ${failed} failed`);
}

async function cmdPushSession(args: string[]) {
  const sessionId = args[1];
  const userIdIdx = args.indexOf('--user');
  const userId = userIdIdx !== -1 ? args[userIdIdx + 1] : process.env.USER_ID;

  if (!sessionId) {
    console.error('Usage: token-stats push-session <session-id> --user <user-id>');
    process.exit(1);
  }

  if (!userId) {
    console.error('Error: User ID required (--user or USER_ID env)');
    process.exit(1);
  }

  // Current 15-min bucket (aligned to hour: XX:00, XX:15, XX:30, XX:45)
  const now = new Date();
  const minutes = Math.floor(now.getMinutes() / 15) * 15;
  now.setMinutes(minutes, 0, 0);
  const bucketTime = now.toISOString();

  // Check if already pushed this bucket
  const stateFile = `/tmp/token-push-${sessionId}.json`;
  try {
    const fs = await import('fs');
    const content = await fs.promises.readFile(stateFile, 'utf-8');
    const lastState = JSON.parse(content);
    if (lastState?.bucketTime === bucketTime) {
      // Already pushed this 15-min bucket, skip
      process.exit(0);
    }
  } catch {
    // No state file - first push
  }

  const verbose = args.includes('-v') || args.includes('--verbose');
  if (verbose) console.log(`[DEBUG] Session: ${sessionId}, Bucket: ${bucketTime}`);

  const reader = getRegisteredTokenReader('claude');
  const usage = await reader?.getSessionUsage?.(sessionId);

  if (!usage) {
    if (verbose) console.log('[DEBUG] Session not found');
    process.exit(1);
  }

  const current = {
    input: usage.tokenUsage.inputTokens,
    output: usage.tokenUsage.outputTokens,
    cache: usage.tokenUsage.cacheCreationInputTokens + usage.tokenUsage.cacheReadInputTokens,
    total:
      usage.tokenUsage.inputTokens +
      usage.tokenUsage.outputTokens +
      usage.tokenUsage.cacheCreationInputTokens +
      usage.tokenUsage.cacheReadInputTokens,
    cost: usage.tokenUsage.estimatedCostUSD,
  };

  if (verbose) console.log(`[DEBUG] Current:`, current);

  // Load previous state
  let prev = { input: 0, output: 0, cache: 0, total: 0, cost: 0 };
  try {
    const fs = await import('fs');
    const content = await fs.promises.readFile(stateFile, 'utf-8');
    const state = JSON.parse(content);
    if (state.bucketTime === bucketTime) {
      if (verbose) console.log('[DEBUG] Already pushed this bucket');
      process.exit(0);
    }
    prev = state.usage || prev;
  } catch {
    // No state file - first push for this session
  }

  if (verbose) console.log(`[DEBUG] Previous:`, prev);

  // Calculate delta
  const delta = {
    input: Math.max(0, current.input - prev.input),
    output: Math.max(0, current.output - prev.output),
    cache: Math.max(0, current.cache - prev.cache),
    total: Math.max(0, current.total - prev.total),
    cost: Math.max(0, current.cost - prev.cost),
  };

  if (verbose) console.log(`[DEBUG] Delta:`, delta);

  if (delta.total <= 0) {
    if (verbose) console.log('[DEBUG] No new tokens');
    process.exit(0);
  }

  // Push to API
  const payload = {
    machineId: userId,
    sessionId,
    tokens: {
      input: delta.input,
      output: delta.output,
      cache: delta.cache,
      total: delta.total,
    },
    costUSD: Math.round(delta.cost * 10000) / 10000,
    timestamp: bucketTime,
  };

  if (verbose) console.log(`[DEBUG] Payload:`, JSON.stringify(payload));

  try {
    const resp = await fetch(`${TOKEN_API_URL}/api/tokens`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(payload),
    });

    if (resp.ok) {
      // Save state with current usage for next delta
      const fs = await import('fs');
      await fs.promises.writeFile(stateFile, JSON.stringify({
        bucketTime,
        pushedAt: new Date().toISOString(),
        usage: current,
      }));
      console.log(`+${formatNumber(delta.total)} tokens → ${bucketTime.slice(11, 16)} UTC`);
    } else {
      console.error(`Push failed: ${await resp.text()}`);
      process.exit(1);
    }
  } catch (err) {
    console.error(`Push error: ${err instanceof Error ? err.message : err}`);
    process.exit(1);
  }
}

function showHelp() {
  console.log(`
token-stats - Token statistics CLI

Usage:
  token-stats <command> [options]

Commands:
  scan              Scan all sessions and show token summary
  cli-scan          Scan local CLI logs for claude/gemini/codex/cursor
  show <name>       Show details for a specific session
  daily [-n 7]      Daily statistics (default: 7 days)
  hourly [-n 24]    Hourly statistics (default: 24 hours)
  summary           Show overall summary
  push              Push stats to remote server
  push-session      Push single session (for hooks)
  help              Show this help message

Push Options:
  --user <id>       User/machine ID for stats (required, or set USER_ID env)
  -n <days>         Push sessions from last N days (default: 7)
  --dry-run         Preview without actually pushing

Push-Session Options:
  <session-id>      Claude session UUID
  --user <id>       User/machine ID (required, or set USER_ID env)

Examples:
  token-stats scan
  token-stats cli-scan
  token-stats cli-scan --provider gemini
  token-stats cli-scan --provider cursor --estimate-text
  token-stats show my-session
  token-stats daily -n 14
  token-stats push --user myid123 -n 7
  token-stats push-session abc-123 --user myid123
`);
}

// ─────────────────────────────────────────────────────────────────
// Formatting helpers
// ─────────────────────────────────────────────────────────────────

function formatNumber(n: number): string {
  return n.toLocaleString('en-US');
}

function formatCost(usd: number): string {
  return '$' + usd.toFixed(2);
}

function formatDateShort(date: Date): string {
  return date.toISOString().slice(0, 10);
}

function padStart(str: string, len: number): string {
  return str.padStart(len);
}

function padEnd(str: string, len: number): string {
  return str.padEnd(len);
}

function truncate(str: string, len: number): string {
  return str.length > len ? str.slice(0, len - 1) + '…' : str;
}

main().catch(console.error);
