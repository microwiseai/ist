import { describe, it, expect } from 'vitest';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { makeTmp, removeTmp } from './tmp';

describe('test tmp guard', () => {
  it('removes only its own mkdtemp dir', () => {
    const d = makeTmp('sesh-guard-');
    removeTmp(d, 'sesh-guard-');
    expect(fs.existsSync(d)).toBe(false);
  });
  it('refuses paths outside tmpdir / other prefixes / the bare prefix / nested', () => {
    const d = makeTmp('sesh-guard-');
    try {
      expect(() => removeTmp('/home', 'sesh-guard-')).toThrow(/refusing/);
      expect(() => removeTmp(d, 'other-')).toThrow(/refusing/);
      expect(() => removeTmp(path.join(os.tmpdir(), 'sesh-guard-'), 'sesh-guard-')).toThrow(/refusing/);
      expect(() => removeTmp(path.join(d, 'x'), 'sesh-guard-')).toThrow(/refusing/);
      expect(() => removeTmp(path.join(d, '..', '..', 'etc'), 'sesh-guard-')).toThrow(/refusing/);
    } finally {
      removeTmp(d, 'sesh-guard-');
    }
  });
});
