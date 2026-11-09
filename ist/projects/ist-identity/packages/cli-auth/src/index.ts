#!/usr/bin/env node

/**
 * @ist/cli-auth v2 — IST CLI authentication.
 *
 * Single client surface:
 *   - loginWithIdP('firebase') / login   — interactive Firebase login -> IST JWT
 *   - logout / whoami
 *   - credentials read/write              — sole writer of ~/.ist/credentials.json
 *   - getProxyAuthToken()                 — the single .token getter for readers
 *
 * device = audit metadata (not auth) and entitlement = license-api authority are
 * intentionally NOT handled here (consolidation-lens).
 *
 * Usage:
 *   ist-auth login              Sign in with Google (Firebase)
 *   ist-auth whoami             Show current identity
 *   ist-auth logout             Clear credentials
 *   ist-auth username           Show current username
 *   ist-auth username change    Change username
 */

import { pathToFileURL } from 'node:url';
import { realpathSync } from 'node:fs';
import { createRequire } from 'node:module';
import { login, loginWithIdP } from './commands/login.js';
import { logout } from './commands/logout.js';
import { whoami } from './commands/whoami.js';
import { showUsername, changeUsername } from './commands/username.js';
import { bold, dim, red } from './colors.js';
import { setVerbose, isVerbose } from './debug.js';

// --- Public programmatic API ---

// Credentials (sole writer) + types.
export {
  readCredentials,
  writeCredentials,
  clearCredentials,
  type Credentials,
  type IdpLink,
  type DeviceInfo,
  type Entitlement,
} from './credentials.js';

// Token access — the single getter all readers should use.
export {
  getProxyAuthToken,
  decodeTokenPayload,
  getTokenExp,
  isTokenExpired,
} from './token.js';

// Provider exchange (low-level).
export { exchangeProviderToken, type IdpProvider, type ProviderExchangeResult } from './provider.js';

// IdP browser login (low-level).
export { obtainFirebaseIdToken, type IdTokenResult } from './idp/firebase-login.js';

// Config seam.
export {
  getApiUrl,
  DEFAULT_API_URL,
  getLoginUrl,
  getFirebaseConfig,
  LOGIN_CALLBACK_PORT,
  type FirebaseWebConfig,
} from './config.js';

// Debug.
export { setVerbose, isVerbose } from './debug.js';

// Commands.
export { login, loginWithIdP, logout, whoami, showUsername, changeUsername };

// Transition adapters (legacy 0.2.x read-side). Removal: 2026-06-30.
export { loadCredentials, hasValidCredentials, isExpired } from './compat.js';

const HELP = `
${bold('ist-auth')} — IST CLI authentication

${bold('Commands:')}
  ${bold('login')}             Sign in with Google (Firebase)
  ${bold('whoami')}            Show current identity
  ${bold('logout')}            Clear credentials
  ${bold('username')}          Show current username
  ${bold('username change')}   Change to a new random username

${bold('Options:')}
  ${bold('--version, -V')}     Print the version and exit

${dim('Credentials are stored at ~/.ist/credentials.json')}
`;

async function main(): Promise<void> {
  const rawArgs = process.argv.slice(2);

  const verbose = rawArgs.includes('--verbose') || rawArgs.includes('-v');
  const args = rawArgs.filter((a) => a !== '--verbose' && a !== '-v');
  if (verbose) setVerbose(true);

  const cmd = args[0];
  const sub = args[1];

  // Version flag (note: -v is --verbose; the version flag is -V / --version).
  if (rawArgs.includes('--version') || rawArgs.includes('-V') || cmd === 'version') {
    const require = createRequire(import.meta.url);
    const { version } = require('../package.json') as { version: string };
    console.log(version);
    return;
  }

  switch (cmd) {
    case 'login':
      return login();
    case 'whoami':
      return whoami();
    case 'logout':
      return logout();
    case 'username':
      if (sub === 'change') return changeUsername();
      return showUsername();
    case '--help':
    case '-h':
    case 'help':
      console.log(HELP);
      return;
    default:
      if (cmd) {
        console.error(red(`Unknown command: ${cmd}`));
      }
      console.log(HELP);
      process.exitCode = cmd ? 1 : 0;
  }
}

// Run the CLI ONLY when invoked as a binary — importing this module
// programmatically must NOT trigger main() (fixes the v1.0.x import side-effect).
// NOTE: npm installs bins as symlinks (.bin/ist -> ../@microwiseai/cli-auth/dist/index.js).
// node sets import.meta.url to the REAL path but leaves process.argv[1] as the symlink,
// so a raw string compare is always false on a real install (silent no-op). Resolve the
// symlink with realpathSync before comparing.
const entry = process.argv[1];
let invokedDirectly = false;
if (typeof entry === 'string') {
  try {
    invokedDirectly = pathToFileURL(realpathSync(entry)).href === import.meta.url;
  } catch {
    invokedDirectly = pathToFileURL(entry).href === import.meta.url;
  }
}

if (invokedDirectly) {
  main().catch((err) => {
    if (isVerbose() && err instanceof Error && err.stack) {
      console.error(red('Fatal error: ') + err.stack);
    } else {
      console.error(red('Fatal error: ') + (err instanceof Error ? err.message : String(err)));
    }
    process.exitCode = 1;
  });
}
