/**
 * ist-auth logout — clear stored credentials.
 */

import { readCredentials, clearCredentials } from '../credentials.js';
import { bold, green, yellow, dim } from '../colors.js';

export async function logout(): Promise<void> {
  const creds = readCredentials();
  if (!creds) {
    console.log(yellow('Not logged in.'));
    process.exitCode = 1;
    return;
  }

  const username = creds.username;
  clearCredentials();
  console.log(green('Logged out.') + dim(` (was ${bold(username)})`));
}
