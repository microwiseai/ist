/**
 * @ist/sesh-core - Path utilities tests
 */

import { describe, it, expect } from 'vitest';
import * as os from 'os';
import { join } from 'path';
import {
  IST_BASE,
  PATHS,
  getSessionPath,
  getSessionConfigPath,
  getSessionsDir,
} from './paths';

const HOME = os.homedir();

describe('paths', () => {
  describe('constants', () => {
    it('IST_BASE should be ~/.ist', () => {
      expect(IST_BASE).toBe(join(HOME, '.ist'));
    });

    it('PATHS.sesh.configs should be ~/.ist/sesh/configs', () => {
      expect(PATHS.sesh.configs).toBe(join(HOME, '.ist', 'sesh', 'configs'));
    });
  });

  describe('getSessionsDir', () => {
    it('should return ~/.ist/sesh/configs', () => {
      expect(getSessionsDir()).toBe(join(HOME, '.ist', 'sesh', 'configs'));
    });
  });

  describe('getSessionPath', () => {
    it('should return ~/.ist/sesh/configs/{name}.json', () => {
      expect(getSessionPath('test-session')).toBe(
        join(HOME, '.ist', 'sesh', 'configs', 'test-session.json')
      );
    });
  });

  describe('getSessionConfigPath', () => {
    it('should return same path as getSessionPath (SSOT)', () => {
      const name = 'my-session';
      expect(getSessionConfigPath(name)).toBe(getSessionPath(name));
    });

    it('should return ~/.ist/sesh/configs/{name}.json', () => {
      expect(getSessionConfigPath('monitor-mgr')).toBe(
        join(HOME, '.ist', 'sesh', 'configs', 'monitor-mgr.json')
      );
    });

    it('should NOT return ~/.ist/logs/{name}/config.json (old wrong path)', () => {
      const wrongPath = join(HOME, '.ist', 'logs', 'test', 'config.json');
      expect(getSessionConfigPath('test')).not.toBe(wrongPath);
    });
  });
});
