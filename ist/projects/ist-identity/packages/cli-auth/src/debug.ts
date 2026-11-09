/**
 * Verbose/debug logging support.
 */

import { dim, cyan } from './colors.js';

let _verbose = false;

export function setVerbose(value: boolean): void {
  _verbose = value;
}

export function isVerbose(): boolean {
  return _verbose;
}

/**
 * Log a message only when verbose mode is enabled.
 * Prefixed with [verbose] in dim text.
 */
export function verboseLog(message: string): void {
  if (_verbose) {
    console.error(dim('[verbose] ') + message);
  }
}

/**
 * Log an HTTP request (verbose only).
 */
export function verboseRequest(method: string, url: string): void {
  verboseLog(`${cyan(method)} ${url}`);
}

/**
 * Log an HTTP response status (verbose only).
 */
export function verboseResponse(status: number, statusText?: string): void {
  const label = statusText ? `${status} ${statusText}` : `${status}`;
  verboseLog(`Response: ${label}`);
}
