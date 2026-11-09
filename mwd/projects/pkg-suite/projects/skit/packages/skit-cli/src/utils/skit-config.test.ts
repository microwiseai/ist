import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { mkdtempSync, mkdirSync, writeFileSync, rmSync } from 'node:fs';
import { tmpdir, homedir } from 'node:os';
import { join } from 'node:path';
import {
  getSkitConfigPath,
  readSkitConfig,
  loadSkitConfig,
  resetSkitConfigCache,
} from './skit-config.js';

describe('skit-config loader (P1)', () => {
  const originalEnv = process.env;
  let root: string;

  beforeEach(() => {
    process.env = { ...originalEnv };
    root = mkdtempSync(join(tmpdir(), 'skit-config-unit-'));
    process.env.XDG_CONFIG_HOME = root;
    resetSkitConfigCache();
  });

  afterEach(() => {
    process.env = originalEnv;
    resetSkitConfigCache();
    rmSync(root, { recursive: true, force: true });
  });

  function writeConfig(content: unknown): void {
    const dir = join(root, 'skit');
    mkdirSync(dir, { recursive: true });
    writeFileSync(
      join(dir, 'config.json'),
      typeof content === 'string' ? content : JSON.stringify(content)
    );
    resetSkitConfigCache();
  }

  describe('getSkitConfigPath (XDG resolution)', () => {
    it('(e) uses $XDG_CONFIG_HOME/skit/config.json when set', () => {
      process.env.XDG_CONFIG_HOME = '/tmp/xdg-example';
      expect(getSkitConfigPath()).toBe(join('/tmp/xdg-example', 'skit', 'config.json'));
    });

    it('(e) falls back to ~/.config/skit/config.json when XDG unset', () => {
      delete process.env.XDG_CONFIG_HOME;
      expect(getSkitConfigPath()).toBe(join(homedir(), '.config', 'skit', 'config.json'));
    });

    it('(e) treats blank XDG_CONFIG_HOME as unset', () => {
      process.env.XDG_CONFIG_HOME = '   ';
      expect(getSkitConfigPath()).toBe(join(homedir(), '.config', 'skit', 'config.json'));
    });
  });

  describe('readSkitConfig', () => {
    it('(a) missing file → {} (silent, no warning)', () => {
      const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
      expect(readSkitConfig()).toEqual({});
      expect(warn).not.toHaveBeenCalled();
      warn.mockRestore();
    });

    it('parses registryUrl', () => {
      writeConfig({ registryUrl: 'https://proxy.acme.dev' });
      expect(readSkitConfig()).toEqual({ registryUrl: 'https://proxy.acme.dev' });
    });

    it('ignores a non-string registryUrl', () => {
      writeConfig({ registryUrl: 123 });
      expect(readSkitConfig()).toEqual({});
    });

    it('ignores unknown fields (scopeRegistries etc. not honored)', () => {
      writeConfig({ registryUrl: 'https://p.dev', scopeRegistries: { '@x': 'https://y' } });
      expect(readSkitConfig()).toEqual({ registryUrl: 'https://p.dev' });
    });

    it('parses gitlabHost + gitlabGroup (P2 T1)', () => {
      writeConfig({ gitlabHost: 'gitlab.acme.com', gitlabGroup: 'acme-group' });
      expect(readSkitConfig()).toEqual({ gitlabHost: 'gitlab.acme.com', gitlabGroup: 'acme-group' });
    });

    it('parses all three fields together', () => {
      writeConfig({
        registryUrl: 'https://p.dev',
        gitlabHost: 'gitlab.acme.com',
        gitlabGroup: 'acme-group',
      });
      expect(readSkitConfig()).toEqual({
        registryUrl: 'https://p.dev',
        gitlabHost: 'gitlab.acme.com',
        gitlabGroup: 'acme-group',
      });
    });

    it('ignores non-string gitlabHost / gitlabGroup', () => {
      writeConfig({ gitlabHost: 123, gitlabGroup: ['x'] });
      expect(readSkitConfig()).toEqual({});
    });

    it('(d) malformed JSON → {} + single warning', () => {
      const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
      writeConfig('{ broken');
      expect(readSkitConfig()).toEqual({});
      expect(warn).toHaveBeenCalledWith(expect.stringMatching(/not valid JSON/));
      warn.mockRestore();
    });
  });

  describe('loadSkitConfig (caching)', () => {
    it('(f) caches the first read; resetSkitConfigCache re-reads', () => {
      writeConfig({ registryUrl: 'https://first.dev' });
      expect(loadSkitConfig().registryUrl).toBe('https://first.dev');

      // Overwrite the file WITHOUT resetting → cached value persists.
      writeFileSync(
        join(root, 'skit', 'config.json'),
        JSON.stringify({ registryUrl: 'https://second.dev' })
      );
      // (writeConfig above resets cache; here we wrote directly, so no reset)
      expect(loadSkitConfig().registryUrl).toBe('https://first.dev'); // still cached

      resetSkitConfigCache();
      expect(loadSkitConfig().registryUrl).toBe('https://second.dev'); // re-read
    });
  });
});
