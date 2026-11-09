import { existsSync } from 'node:fs';
import { readdir, readFile, stat } from 'node:fs/promises';
import { homedir } from 'node:os';
import { basename, join } from 'node:path';
import type {
  TokenReaderAdapter,
  TokenScanOptions,
  UsageBucket,
} from '@ist/token-reader-types';

export type CliProvider = 'gemini';

export interface TokenUsage {
  inputTokens: number;
  outputTokens: number;
  cacheCreationInputTokens: number;
  cacheReadInputTokens: number;
  estimatedCostUSD: number;
}

export interface CliSessionTokenStats {
  provider: CliProvider;
  sessionId: string;
  sourcePath: string;
  startTime?: Date;
  lastUpdated: Date;
  model?: string;
  tokenUsage: TokenUsage;
  messageCount: number;
  status: 'ok' | 'partial' | 'estimated' | 'unsupported';
  note?: string;
}

export interface CliScanResult {
  provider: CliProvider;
  sessions: CliSessionTokenStats[];
  scannedPaths: string[];
  warnings: string[];
}

export class GeminiTokenReader implements TokenReaderAdapter {
  readonly provider = 'gemini' as const;

  scan(_options: TokenScanOptions = {}): Promise<CliScanResult> {
    return scanGeminiCli();
  }
}

interface GeminiTokens {
  input?: number;
  output?: number;
  cached?: number;
  thoughts?: number;
  tool?: number;
  total?: number;
}

interface GeminiEntry {
  sessionId?: string;
  id?: string;
  timestamp?: string;
  type?: string;
  tokens?: GeminiTokens;
  model?: string;
}

export async function scanGeminiCli(): Promise<CliScanResult> {
  const geminiDir = join(homedir(), '.gemini');
  const roots = [join(geminiDir, 'tmp'), join(geminiDir, 'history')];
  const warnings: string[] = [];
  const scannedPaths = roots.filter(existsSync);
  const sessionMap = new Map<string, CliSessionTokenStats>();

  for (const root of scannedPaths) {
    const files = await findFiles(root, (path) =>
      /\/chats\/session-.*\.(jsonl|json)$/.test(path)
    );

    for (const file of files) {
      try {
        const entries = await readGeminiEntries(file);
        for (const entry of entries) {
          if (!entry.tokens) continue;

          const sessionId = entry.sessionId ?? sessionIdFromGeminiPath(file);
          const timestamp = parseDate(entry.timestamp);
          const existing = sessionMap.get(sessionId);
          const stats =
            existing ??
            createCliSession('gemini', sessionId, file, timestamp, entry.model);

          stats.sourcePath = file;
          stats.model = entry.model ?? stats.model;
          stats.lastUpdated = maxDate(stats.lastUpdated, timestamp);
          stats.messageCount += 1;
          addGeminiTokens(stats.tokenUsage, entry.tokens);
          stats.status = 'ok';
          sessionMap.set(sessionId, stats);
        }
      } catch (err) {
        warnings.push(`Failed to parse ${file}: ${formatError(err)}`);
      }
    }
  }

  return {
    provider: 'gemini',
    scannedPaths,
    warnings,
    sessions: sortCliSessions(Array.from(sessionMap.values())),
  };
}

async function readGeminiEntries(file: string): Promise<GeminiEntry[]> {
  const content = await readFile(file, 'utf-8');
  if (file.endsWith('.jsonl')) {
    return content
      .split(/\r?\n/)
      .filter((line) => line.trim().length > 0)
      .map((line) => JSON.parse(line) as GeminiEntry);
  }

  const data = JSON.parse(content) as unknown;
  if (Array.isArray(data)) return data as GeminiEntry[];
  if (isObject(data) && Array.isArray(data.messages)) {
    return data.messages as GeminiEntry[];
  }
  return [];
}

function addGeminiTokens(usage: TokenUsage, tokens: GeminiTokens) {
  usage.inputTokens += tokens.input ?? 0;
  usage.outputTokens += tokens.output ?? 0;
  usage.cacheReadInputTokens += tokens.cached ?? 0;
  usage.inputTokens += (tokens.thoughts ?? 0) + (tokens.tool ?? 0);
}

async function findFiles(
  root: string,
  predicate: (path: string) => boolean
): Promise<string[]> {
  const found: string[] = [];

  async function visit(path: string): Promise<void> {
    let entryStat;
    try {
      entryStat = await stat(path);
    } catch (_err) {
      /* intentional: stat may fail on broken symlinks or permission errors */
      return;
    }

    if (entryStat.isFile()) {
      if (predicate(path)) found.push(path);
      return;
    }

    if (!entryStat.isDirectory()) return;

    let entries: string[];
    try {
      entries = await readdir(path);
    } catch (_err) {
      /* intentional: readdir may fail on permission-restricted directories */
      return;
    }

    await Promise.all(entries.map((entry) => visit(join(path, entry))));
  }

  await visit(root);
  return found;
}

function createCliSession(
  provider: CliProvider,
  sessionId: string,
  sourcePath: string,
  startTime?: Date,
  model?: string
): CliSessionTokenStats {
  return {
    provider,
    sessionId,
    sourcePath,
    startTime,
    lastUpdated: startTime ?? new Date(0),
    model,
    tokenUsage: createEmptyTokenUsage(),
    messageCount: 0,
    status: 'partial',
  };
}

function createEmptyTokenUsage(): TokenUsage {
  return {
    inputTokens: 0,
    outputTokens: 0,
    cacheCreationInputTokens: 0,
    cacheReadInputTokens: 0,
    estimatedCostUSD: 0,
  };
}

function sessionIdFromGeminiPath(file: string): string {
  return basename(file).replace(/^session-/, '').replace(/\.(jsonl|json)$/, '');
}

function sortCliSessions(sessions: CliSessionTokenStats[]): CliSessionTokenStats[] {
  return sessions.sort(
    (a, b) => b.lastUpdated.getTime() - a.lastUpdated.getTime()
  );
}

function parseDate(value?: string): Date | undefined {
  if (!value) return undefined;
  const date = new Date(value);
  return Number.isNaN(date.getTime()) ? undefined : date;
}

function maxDate(a: Date, b?: Date): Date {
  if (!b) return a;
  return a.getTime() > b.getTime() ? a : b;
}

function formatError(err: unknown): string {
  return err instanceof Error ? err.message : String(err);
}

function isObject(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null;
}

// ============================================================================
// §3.5 timestamp-bucketing seam (Gemini — per-entry timestamps = accurate)
// ============================================================================

const DEFAULT_BUCKET_MS = 15 * 60 * 1000;

/** Floor a timestamp to its bucket boundary (UTC, epoch-aligned) as an ISO string. */
export function floorToBucketTime(timestamp: Date, bucketMs: number = DEFAULT_BUCKET_MS): string {
  const floored = Math.floor(timestamp.getTime() / bucketMs) * bucketMs;
  return new Date(floored).toISOString();
}

/**
 * Bucket Gemini entries by each entry's OWN timestamp (§3.5 seam). Gemini logs
 * carry a per-entry `timestamp`, so this gives accurate 15-min windowing (parity
 * with the Claude reader). Entries without a usable timestamp are skipped (no
 * "now" fallback — keeps re-scans idempotent). Gemini has no cost data here, so
 * estimatedCostUSD stays 0.
 */
export function bucketGeminiEntries(
  entries: GeminiEntry[],
  bucketMs: number = DEFAULT_BUCKET_MS,
): Map<string, UsageBucket> {
  const buckets = new Map<string, UsageBucket>();
  for (const entry of entries) {
    if (!entry.tokens) continue;
    const ts = parseDate(entry.timestamp);
    if (!ts) continue; // no per-entry timestamp → cannot bucket accurately, skip
    const bucketTime = floorToBucketTime(ts, bucketMs);
    const t = entry.tokens;
    const input = (t.input ?? 0) + (t.thoughts ?? 0) + (t.tool ?? 0);
    const output = t.output ?? 0;
    const cacheRead = t.cached ?? 0;

    let bucket = buckets.get(bucketTime);
    if (!bucket) {
      bucket = {
        bucketTime,
        tokenUsage: { inputTokens: 0, outputTokens: 0, cacheCreationInputTokens: 0, cacheReadInputTokens: 0, estimatedCostUSD: 0 },
        totalTokens: 0,
        messageCount: 0,
      };
      buckets.set(bucketTime, bucket);
    }
    bucket.tokenUsage.inputTokens += input;
    bucket.tokenUsage.outputTokens += output;
    bucket.tokenUsage.cacheReadInputTokens += cacheRead;
    bucket.totalTokens += input + output + cacheRead;
    bucket.messageCount += 1;
  }
  return buckets;
}

/** Merge `source` buckets into `target` (sum by bucketTime). */
function mergeBuckets(target: Map<string, UsageBucket>, source: Map<string, UsageBucket>): void {
  for (const [bucketTime, b] of source) {
    const e = target.get(bucketTime);
    if (!e) { target.set(bucketTime, b); continue; }
    e.tokenUsage.inputTokens += b.tokenUsage.inputTokens;
    e.tokenUsage.outputTokens += b.tokenUsage.outputTokens;
    e.tokenUsage.cacheCreationInputTokens += b.tokenUsage.cacheCreationInputTokens;
    e.tokenUsage.cacheReadInputTokens += b.tokenUsage.cacheReadInputTokens;
    e.tokenUsage.estimatedCostUSD += b.tokenUsage.estimatedCostUSD;
    e.totalTokens += b.totalTokens;
    e.messageCount += b.messageCount;
  }
}

/**
 * Scan local Gemini logs and return per-15-min usage buckets (real per-entry
 * timestamps), merged across all session files. For the §3.5 producer.
 */
export async function scanGeminiBuckets(bucketMs: number = DEFAULT_BUCKET_MS): Promise<Map<string, UsageBucket>> {
  const geminiDir = join(homedir(), '.gemini');
  const roots = [join(geminiDir, 'tmp'), join(geminiDir, 'history')].filter(existsSync);
  const merged = new Map<string, UsageBucket>();
  for (const root of roots) {
    const files = await findFiles(root, (path) => /\/chats\/session-.*\.(jsonl|json)$/.test(path));
    for (const file of files) {
      try {
        const entries = await readGeminiEntries(file);
        mergeBuckets(merged, bucketGeminiEntries(entries, bucketMs));
      } catch {
        /* skip unreadable file */
      }
    }
  }
  return merged;
}
