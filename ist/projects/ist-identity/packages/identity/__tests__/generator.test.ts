import { describe, it, expect } from 'vitest';
import { generateUsername, isValidUsername } from '../src/generator.js';

describe('generateUsername', () => {
  it('should return a string in adjective-animal-4char format', () => {
    const username = generateUsername();
    expect(username).toMatch(/^[a-z]+-[a-z]+-[a-z0-9]{4}$/);
  });

  it('should generate unique usernames', () => {
    const set = new Set<string>();
    for (let i = 0; i < 100; i++) {
      set.add(generateUsername());
    }
    // With 48 adjectives * 48 animals * 36^4 suffixes, collisions should be extremely rare
    expect(set.size).toBe(100);
  });

  it('should have exactly 3 parts separated by hyphens', () => {
    const username = generateUsername();
    const parts = username.split('-');
    expect(parts).toHaveLength(3);
    expect(parts[0].length).toBeGreaterThan(0);
    expect(parts[1].length).toBeGreaterThan(0);
    expect(parts[2]).toHaveLength(4);
  });
});

describe('isValidUsername', () => {
  it('should accept the auto-generated default format', () => {
    expect(isValidUsername('bright-fox-7k2m')).toBe(true);
    expect(isValidUsername('calm-owl-ab12')).toBe(true);
    expect(isValidUsername('zen-yak-0000')).toBe(true);
  });

  it('should accept user-settable names (lowercase alphanumeric + hyphen, 3–24 chars)', () => {
    expect(isValidUsername('bright')).toBe(true); // single token now allowed
    expect(isValidUsername('sisung')).toBe(true);
    expect(isValidUsername('a1b')).toBe(true); // minimum length 3
    expect(isValidUsername('my-cool-name-123')).toBe(true);
    expect(isValidUsername('abcdefghijklmnopqrstuvwx')).toBe(true); // 24 chars
  });

  it('should reject invalid usernames', () => {
    expect(isValidUsername('')).toBe(false);
    expect(isValidUsername('ab')).toBe(false); // too short (<3)
    expect(isValidUsername('a'.repeat(25))).toBe(false); // too long (>24)
    expect(isValidUsername('Bright-Fox')).toBe(false); // uppercase
    expect(isValidUsername('bright_fox')).toBe(false); // underscores
    expect(isValidUsername('bright fox')).toBe(false); // spaces
    expect(isValidUsername('bright.fox')).toBe(false); // dots
    expect(isValidUsername('john@doe')).toBe(false); // at-sign
  });

  it('should validate generated usernames', () => {
    for (let i = 0; i < 50; i++) {
      const username = generateUsername();
      expect(isValidUsername(username)).toBe(true);
    }
  });
});
