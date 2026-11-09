/**
 * Random username generator.
 * Format: adjective-animal-4char (e.g., bright-fox-7k2m)
 */

import { ADJECTIVES, ANIMALS } from './words.js';

const SUFFIX_CHARS = 'abcdefghijklmnopqrstuvwxyz0123456789';
const SUFFIX_LENGTH = 4;

function randomItem<T>(arr: readonly T[]): T {
  return arr[Math.floor(Math.random() * arr.length)];
}

function randomSuffix(length: number = SUFFIX_LENGTH): string {
  let result = '';
  for (let i = 0; i < length; i++) {
    result += SUFFIX_CHARS[Math.floor(Math.random() * SUFFIX_CHARS.length)];
  }
  return result;
}

/**
 * Generate a random *default* username.
 * Format: adjective-animal-4char (e.g., bright-fox-7k2m).
 *
 * This is only the auto-assigned default — users may later set any value that
 * passes {@link isValidUsername} (lowercase alphanumeric + hyphen, 3–24 chars).
 */
export function generateUsername(): string {
  const adj = randomItem(ADJECTIVES);
  const animal = randomItem(ANIMALS);
  const suffix = randomSuffix();
  return `${adj}-${animal}-${suffix}`;
}

/** Allowed username format: lowercase letters, digits and hyphens, 3–24 chars. */
export const USERNAME_REGEX = /^[a-z0-9-]{3,24}$/;

/**
 * Validate username format (user-settable rule).
 *
 * Accepts lowercase letters, digits and hyphens, length 3–24 — converging with
 * `@ist/user-routing`. The auto-generated `adjective-animal-4char` default is a
 * strict subset and therefore always valid.
 */
export function isValidUsername(username: string): boolean {
  return USERNAME_REGEX.test(username);
}
