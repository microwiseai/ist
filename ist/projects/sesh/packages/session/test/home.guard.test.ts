import { describe, it, expect } from 'vitest';
import * as os from 'os';
import * as path from 'path';

describe('test HOME isolation', () => {
  it('os.homedir() is a per-file temp dir, never the real home', () => {
    const home = os.homedir();
    expect(path.dirname(home)).toBe(path.resolve(os.tmpdir()));
    expect(path.basename(home).startsWith('hx-session-')).toBe(true);
    expect(process.env.HOME).toBe(home);
  });
});
