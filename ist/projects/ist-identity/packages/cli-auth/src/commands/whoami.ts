/**
 * ist-auth whoami — show current identity.
 */

import { readCredentials } from '../credentials.js';
import { bold, dim, cyan, yellow } from '../colors.js';

export async function whoami(): Promise<void> {
  const creds = readCredentials();
  if (!creds) {
    console.log(yellow('Not logged in.'));
    console.log(dim('Run `ist-auth login` to get started.'));
    process.exitCode = 1;
    return;
  }

  console.log(bold('Current identity:'));
  console.log(`  ${dim('username:')} ${bold(creds.username)}`);
  console.log(`  ${dim('uid:')}      ${cyan(creds.uid)}`);
  console.log(`  ${dim('api:')}      ${dim(creds.apiUrl)}`);
  const savedLabel = creds.savedAt ? new Date(creds.savedAt).toISOString() : 'unknown';
  console.log(`  ${dim('saved:')}    ${dim(savedLabel)}`);
}
