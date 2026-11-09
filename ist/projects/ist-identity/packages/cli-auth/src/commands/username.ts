/**
 * ist-auth username       — show current username
 * ist-auth username change — change to a new random username
 */

import { generateUsername, IdentityClient } from '@microwiseai/identity';
import { readCredentials, writeCredentials } from '../credentials.js';
import { getApiUrl } from '../config.js';
import { bold, green, red, yellow, dim, cyan } from '../colors.js';
import { isVerbose, verboseRequest, verboseLog } from '../debug.js';

export async function showUsername(): Promise<void> {
  const creds = readCredentials();
  if (!creds) {
    console.log(yellow('Not logged in.'));
    console.log(dim('Run `ist-auth login` to get started.'));
    process.exitCode = 1;
    return;
  }

  console.log(bold(creds.username));
}

export async function changeUsername(): Promise<void> {
  const creds = readCredentials();
  if (!creds) {
    console.log(yellow('Not logged in.'));
    console.log(dim('Run `ist-auth login` to get started.'));
    process.exitCode = 1;
    return;
  }

  const apiUrl = getApiUrl();
  const newUsername = generateUsername();
  const client = new IdentityClient({ baseUrl: apiUrl });

  verboseRequest('POST', `${apiUrl}/api/username`);
  verboseLog(`Changing username to: ${newUsername}`);
  const result = await client.changeUsername(creds.uid, newUsername, creds.token);
  verboseLog(`Change result: success=${result.success}`);

  if (!result.success) {
    if (isVerbose()) {
      console.error(red('Failed to change username: ') + (result.error || 'Unknown error'));
    } else {
      console.error(red('Failed to change username: ') + (result.error || 'Unknown error'));
    }
    process.exitCode = 1;
    return;
  }

  // Update local credentials
  creds.username = result.newUsername!;
  writeCredentials(creds);

  console.log(green('Username changed!'));
  console.log(`  ${dim('old:')} ${cyan(result.oldUsername!)}`);
  console.log(`  ${dim('new:')} ${bold(result.newUsername!)}`);
}
