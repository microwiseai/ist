/**
 * Fixture-based regression tests
 *
 * These tests validate that known data formats from each CLI provider
 * can still be parsed correctly. When an upstream tool changes its
 * storage format, these tests will break — giving early warning.
 */

import { describe, it, expect } from 'vitest';
import { readFileSync, existsSync } from 'node:fs';
import { join } from 'node:path';
import { homedir } from 'node:os';
import { execFileSync } from 'node:child_process';

// Always resolve to src/fixtures/ regardless of whether vitest runs
// from src/ (ts) or dist/ (compiled js).
const thisFile = new URL(import.meta.url).pathname;
const packageRoot = join(thisFile, '..', '..');
const fixturesDir = join(packageRoot, 'src', 'fixtures');

// ─── Helpers ────────────────────────────────────────────────────

function readFixture(name: string): string {
  return readFileSync(join(fixturesDir, name), 'utf-8');
}

function parseJsonlLines(content: string): unknown[] {
  return content
    .split(/\r?\n/)
    .filter((l) => l.trim().length > 0)
    .map((l) => JSON.parse(l));
}

function readSqlFixture(name: string): string {
  return readFixture(name);
}

// ─── 1. Claude JSONL fixture ────────────────────────────────────

describe('claude fixture', () => {
  const entries = parseJsonlLines(readFixture('claude-session-sample.jsonl'));

  it('fixture has at least 3 entries', () => {
    expect(entries.length).toBeGreaterThanOrEqual(3);
  });

  it('first entry is file-history-snapshot', () => {
    const entry = entries[0] as Record<string, unknown>;
    expect(entry.type).toBe('file-history-snapshot');
    expect(entry.messageId).toBeDefined();
    expect(entry.snapshot).toBeDefined();
  });

  it('user entry has expected fields', () => {
    const user = entries.find(
      (e) => (e as Record<string, unknown>).type === 'user'
    ) as Record<string, unknown>;
    expect(user).toBeDefined();
    expect(user.uuid).toBeDefined();
    expect(user.sessionId).toBeDefined();
    expect(user.timestamp).toBeDefined();
    expect(typeof (user.message as Record<string, unknown>).role).toBe('string');
    expect(typeof (user.message as Record<string, unknown>).content).toBe('string');
  });

  it('assistant entry has usage with token fields', () => {
    const assistant = entries.find(
      (e) => (e as Record<string, unknown>).type === 'assistant'
    ) as Record<string, unknown>;
    expect(assistant).toBeDefined();

    const message = assistant.message as Record<string, unknown>;
    expect(message.model).toBeDefined();
    expect(message.role).toBe('assistant');

    const usage = message.usage as Record<string, unknown>;
    expect(usage).toBeDefined();
    expect(typeof usage.input_tokens).toBe('number');
    expect(typeof usage.output_tokens).toBe('number');
    expect(typeof usage.cache_creation_input_tokens).toBe('number');
    expect(typeof usage.cache_read_input_tokens).toBe('number');
  });
});

// ─── 2. Gemini JSONL fixture ────────────────────────────────────

describe('gemini fixture', () => {
  const entries = parseJsonlLines(readFixture('gemini-session-sample.jsonl'));

  it('fixture has at least 3 entries', () => {
    expect(entries.length).toBeGreaterThanOrEqual(3);
  });

  it('first entry is session header with sessionId and startTime', () => {
    const header = entries[0] as Record<string, unknown>;
    expect(typeof header.sessionId).toBe('string');
    expect(typeof header.startTime).toBe('string');
    expect(typeof header.lastUpdated).toBe('string');
    expect(header.kind).toBeDefined();
  });

  it('gemini entry has tokens object with expected numeric fields', () => {
    const geminiEntry = entries.find(
      (e) => (e as Record<string, unknown>).type === 'gemini'
    ) as Record<string, unknown>;
    expect(geminiEntry).toBeDefined();
    expect(geminiEntry.model).toBeDefined();
    expect(geminiEntry.timestamp).toBeDefined();

    const tokens = geminiEntry.tokens as Record<string, unknown>;
    expect(tokens).toBeDefined();
    expect(typeof tokens.input).toBe('number');
    expect(typeof tokens.output).toBe('number');
    expect(typeof tokens.cached).toBe('number');
    expect(typeof tokens.thoughts).toBe('number');
    expect(typeof tokens.tool).toBe('number');
    expect(typeof tokens.total).toBe('number');
  });
});

// ─── 3. Codex schema regression ─────────────────────────────────

describe('codex schema fixture', () => {
  const schema = readSqlFixture('codex-schema.sql');

  it('schema defines threads table', () => {
    expect(schema).toContain('CREATE TABLE threads');
  });

  it('threads table has critical token-tracking columns', () => {
    const requiredColumns = [
      'id TEXT PRIMARY KEY',
      'tokens_used INTEGER',
      'model',
      'created_at_ms INTEGER',
      'updated_at_ms INTEGER',
    ];
    for (const col of requiredColumns) {
      expect(schema).toContain(col);
    }
  });

  it('threads table has expected indexes', () => {
    expect(schema).toContain('idx_threads_created_at_ms');
    expect(schema).toContain('idx_threads_updated_at_ms');
  });

  describe.runIf(existsSync(join(homedir(), '.codex', 'state_5.sqlite')))(
    'live codex schema matches baseline',
    () => {
      it('live threads schema contains all baseline columns', () => {
        const liveSchema = execFileSync(
          'sqlite3',
          [join(homedir(), '.codex', 'state_5.sqlite'), '.schema threads'],
          { encoding: 'utf-8', maxBuffer: 1024 * 1024 }
        );
        // Every column defined in the baseline must exist in the live schema
        const baselineColumns = [
          'id TEXT PRIMARY KEY',
          'tokens_used INTEGER',
          'model TEXT',
          'created_at_ms INTEGER',
          'updated_at_ms INTEGER',
          'cwd TEXT',
          'title TEXT',
        ];
        for (const col of baselineColumns) {
          expect(liveSchema).toContain(col);
        }
      });
    }
  );
});

// ─── 4. Cursor schema regression ────────────────────────────────

describe('cursor schema fixture', () => {
  const schema = readSqlFixture('cursor-schema.sql');

  it('schema defines ai_code_hashes table', () => {
    expect(schema).toContain('CREATE TABLE ai_code_hashes');
  });

  it('ai_code_hashes has critical columns', () => {
    const requiredColumns = [
      'hash TEXT PRIMARY KEY',
      'conversationId TEXT',
      'model TEXT',
      'timestamp INTEGER',
    ];
    for (const col of requiredColumns) {
      expect(schema).toContain(col);
    }
  });

  it('schema defines conversation_summaries table', () => {
    expect(schema).toContain('CREATE TABLE conversation_summaries');
    expect(schema).toContain('conversationId TEXT PRIMARY KEY');
  });

  it('schema defines scored_commits table', () => {
    expect(schema).toContain('CREATE TABLE scored_commits');
    expect(schema).toContain('commitHash TEXT NOT NULL');
  });

  describe.runIf(
    existsSync(join(homedir(), '.cursor', 'ai-tracking', 'ai-code-tracking.db'))
  )('live cursor schema matches baseline', () => {
    it('live schema contains all baseline tables', () => {
      const liveSchema = execFileSync(
        'sqlite3',
        [
          join(homedir(), '.cursor', 'ai-tracking', 'ai-code-tracking.db'),
          '.schema',
        ],
        { encoding: 'utf-8', maxBuffer: 1024 * 1024 }
      );
      const requiredTables = [
        'ai_code_hashes',
        'scored_commits',
        'tracking_state',
        'conversation_summaries',
      ];
      for (const table of requiredTables) {
        expect(liveSchema).toContain(`CREATE TABLE ${table}`);
      }
    });
  });
});
