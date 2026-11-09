/**
 * Local Store
 * Persistent storage for token statistics
 */

import { readFile, writeFile, mkdir } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { homedir } from 'node:os';

import type { SessionStats, StoredStats } from './types.js';

const STORE_VERSION = '1.0.0';
const DEFAULT_STORE_PATH = join(homedir(), '.config', 'ist', 'token-stats.json');

export interface LocalStoreOptions {
  storePath?: string;
}

/**
 * Local store for persisting token statistics
 */
export class LocalStore {
  private storePath: string;

  constructor(options: LocalStoreOptions = {}) {
    this.storePath = options.storePath ?? DEFAULT_STORE_PATH;
  }

  /**
   * Load stored statistics
   */
  async load(): Promise<StoredStats> {
    try {
      const content = await readFile(this.storePath, 'utf-8');
      const data = JSON.parse(content) as StoredStats;
      // Restore Date objects
      data.lastUpdated = new Date(data.lastUpdated);
      data.sessions = data.sessions.map((s) => ({
        ...s,
        startTime: new Date(s.startTime),
        endTime: s.endTime ? new Date(s.endTime) : undefined,
      }));
      return data;
    } catch (_err) {
      /* intentional: file may not exist or contain invalid JSON on first run */
      return this.createEmpty();
    }
  }

  /**
   * Save statistics to store
   */
  async save(stats: StoredStats): Promise<void> {
    await mkdir(dirname(this.storePath), { recursive: true });
    await writeFile(this.storePath, JSON.stringify(stats, null, 2), 'utf-8');
  }

  /**
   * Add or update session stats
   */
  async upsertSession(session: SessionStats): Promise<void> {
    const stored = await this.load();
    const index = stored.sessions.findIndex(
      (s) => s.sessionId === session.sessionId
    );

    if (index >= 0) {
      stored.sessions[index] = session;
    } else {
      stored.sessions.push(session);
    }

    stored.lastUpdated = new Date();
    await this.save(stored);
  }

  /**
   * Add multiple session stats
   */
  async upsertSessions(sessions: SessionStats[]): Promise<void> {
    const stored = await this.load();

    for (const session of sessions) {
      const index = stored.sessions.findIndex(
        (s) => s.sessionId === session.sessionId
      );

      if (index >= 0) {
        stored.sessions[index] = session;
      } else {
        stored.sessions.push(session);
      }
    }

    stored.lastUpdated = new Date();
    await this.save(stored);
  }

  /**
   * Get all stored sessions
   */
  async getSessions(): Promise<SessionStats[]> {
    const stored = await this.load();
    return stored.sessions;
  }

  /**
   * Clear all stored data
   */
  async clear(): Promise<void> {
    await this.save(this.createEmpty());
  }

  private createEmpty(): StoredStats {
    return {
      version: STORE_VERSION,
      lastUpdated: new Date(),
      sessions: [],
    };
  }
}
