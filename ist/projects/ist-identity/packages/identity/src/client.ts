/**
 * Identity API client.
 *
 * Endpoints:
 *   POST   /api/username           — register or change username
 *   GET    /api/username/:uid      — get username by uid
 *   GET    /api/username/lookup/:username — get uid by username
 */

import type { IdentityConfig, Logger, RegisterResult, ChangeResult, LookupResult } from './types.js';

export class IdentityClient {
  private baseUrl: string;
  private logger?: Logger;

  constructor(config: IdentityConfig) {
    this.baseUrl = config.baseUrl.replace(/\/$/, '');
    this.logger = config.logger;
  }

  /**
   * Register a username for a uid.
   */
  async registerUsername(uid: string, username: string, token: string): Promise<RegisterResult> {
    const url = `${this.baseUrl}/api/username`;
    this.logger?.debug('request', 'POST', url);

    let res: Response;
    try {
      res = await fetch(url, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'Authorization': `Bearer ${token}`,
        },
        body: JSON.stringify({ uid, username, action: 'register' }),
      });
    } catch (err) {
      const error = `Network error: ${err instanceof Error ? err.message : String(err)}`;
      this.logger?.debug('error', error);
      return { success: false, error };
    }

    this.logger?.debug('response', res.status);

    if (!res.ok) {
      const body = await res.text().catch(() => '');
      return { success: false, error: `HTTP ${res.status}: ${body}` };
    }

    const data = await res.json() as { username: string };
    return { success: true, username: data.username };
  }

  /**
   * Change a uid's username.
   */
  async changeUsername(uid: string, newUsername: string, token: string): Promise<ChangeResult> {
    const url = `${this.baseUrl}/api/username`;
    this.logger?.debug('request', 'POST', url);

    let res: Response;
    try {
      res = await fetch(url, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'Authorization': `Bearer ${token}`,
        },
        body: JSON.stringify({ uid, username: newUsername, action: 'change' }),
      });
    } catch (err) {
      const error = `Network error: ${err instanceof Error ? err.message : String(err)}`;
      this.logger?.debug('error', error);
      return { success: false, error };
    }

    this.logger?.debug('response', res.status);

    if (!res.ok) {
      const body = await res.text().catch(() => '');
      return { success: false, error: `HTTP ${res.status}: ${body}` };
    }

    const data = await res.json() as { oldUsername: string; newUsername: string };
    return { success: true, oldUsername: data.oldUsername, newUsername: data.newUsername };
  }

  /**
   * Get username by uid.
   */
  async getUsername(uid: string, token: string): Promise<LookupResult> {
    const url = `${this.baseUrl}/api/username/${encodeURIComponent(uid)}`;
    this.logger?.debug('request', 'GET', url);

    let res: Response;
    try {
      res = await fetch(url, {
        headers: { 'Authorization': `Bearer ${token}` },
      });
    } catch (err) {
      const error = `Network error: ${err instanceof Error ? err.message : String(err)}`;
      this.logger?.debug('error', error);
      return { found: false, error };
    }

    this.logger?.debug('response', res.status);

    if (res.status === 404) {
      return { found: false };
    }

    if (!res.ok) {
      const body = await res.text().catch(() => '');
      return { found: false, error: `HTTP ${res.status}: ${body}` };
    }

    const data = await res.json() as { uid: string; username: string };
    return { found: true, uid: data.uid, username: data.username };
  }

  /**
   * Lookup uid by username (public, no auth).
   */
  async getUserByUsername(username: string): Promise<LookupResult> {
    const url = `${this.baseUrl}/api/username/lookup/${encodeURIComponent(username)}`;
    this.logger?.debug('request', 'GET', url);

    let res: Response;
    try {
      res = await fetch(url);
    } catch (err) {
      const error = `Network error: ${err instanceof Error ? err.message : String(err)}`;
      this.logger?.debug('error', error);
      return { found: false, error };
    }

    this.logger?.debug('response', res.status);

    if (res.status === 404) {
      return { found: false };
    }

    if (!res.ok) {
      const body = await res.text().catch(() => '');
      return { found: false, error: `HTTP ${res.status}: ${body}` };
    }

    const data = await res.json() as { uid: string; username: string };
    return { found: true, uid: data.uid, username: data.username };
  }
}
