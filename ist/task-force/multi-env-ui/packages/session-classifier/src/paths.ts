import { homedir } from 'node:os';
import { join } from 'node:path';

/** Default directory holding profile definition files (`<name>.md`). */
export function defaultProfilesDir(): string {
  return join(homedir(), '.ist', 'profiles');
}

/**
 * Default path to the classifier registry config file.
 *
 * Documented location: `~/.ist/classifiers.json`
 */
export function defaultConfigPath(): string {
  return join(homedir(), '.ist', 'classifiers.json');
}
