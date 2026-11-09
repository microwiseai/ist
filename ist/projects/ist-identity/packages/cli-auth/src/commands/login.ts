/**
 * ist-auth login — interactive Firebase (IdP) login.
 *
 * Flow (v2):
 *   1. obtainFirebaseIdToken()  — browser loopback Google sign-in -> idToken
 *   2. POST /api/auth/provider  — exchange idToken -> { uid, token, username|null }
 *   3. if username is null      — generateUsername() + register via /api/username
 *   4. writeCredentials({ uid, token, username, apiUrl, savedAt })
 *
 * The canonical IST uid IS the Firebase sub. The anonymous /api/auth/register
 * path is retired (model C). `login()` is the CLI wrapper; `loginWithIdP()` is
 * the programmatic API returning the written Credentials.
 */

import { generateUsername, IdentityClient } from '@microwiseai/identity';
import { writeCredentials, readCredentials, type Credentials } from '../credentials.js';
import { getApiUrl } from '../config.js';
import { exchangeProviderToken, type IdpProvider } from '../provider.js';
import { obtainFirebaseIdToken } from '../idp/firebase-login.js';
import { bold, green, cyan, dim } from '../colors.js';
import { verboseLog } from '../debug.js';

/**
 * Programmatic login. Returns the written Credentials. Throws on failure.
 * `provider` currently supports 'firebase' only.
 */
export async function loginWithIdP(provider: IdpProvider = 'firebase'): Promise<Credentials> {
  if (provider !== 'firebase') {
    throw new Error(`Unsupported provider: ${provider}`);
  }
  const apiUrl = getApiUrl();

  // 1. Obtain an idToken from the browser.
  const { idToken } = await obtainFirebaseIdToken();

  // 2. Exchange for an IST session.
  const session = await exchangeProviderToken(apiUrl, provider, idToken);

  // 3. Ensure a username exists.
  let username = session.username;
  if (!username) {
    username = generateUsername();
    verboseLog(`No username yet; registering generated username: ${username}`);
    const client = new IdentityClient({ baseUrl: apiUrl });
    const result = await client.registerUsername(session.uid, username, session.token);
    if (!result.success) {
      throw new Error(`Failed to register username: ${result.error || 'Unknown error'}`);
    }
    username = result.username ?? username;
  }

  // 4. Persist canonical credentials.
  const creds: Credentials = {
    uid: session.uid,
    token: session.token,
    username,
    apiUrl,
    savedAt: Date.now(),
  };
  writeCredentials(creds);
  return creds;
}

/** CLI wrapper for `ist-auth login`. */
export async function login(): Promise<void> {
  const existing = readCredentials();
  if (existing) {
    console.log(dim('Already logged in as ') + bold(existing.username));
    console.log(dim('Run `ist-auth logout` first to switch accounts.'));
    process.exitCode = 1;
    return;
  }

  try {
    const creds = await loginWithIdP('firebase');
    console.log(green('Logged in successfully!'));
    console.log(`  ${dim('uid:')}      ${cyan(creds.uid)}`);
    console.log(`  ${dim('username:')} ${bold(creds.username)}`);
    console.log(`  ${dim('api:')}      ${dim(creds.apiUrl)}`);
  } catch (err) {
    console.error(dim('Login failed: ') + (err instanceof Error ? err.message : String(err)));
    process.exitCode = 1;
  }
}
