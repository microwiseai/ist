/**
 * Minimal ANSI color helpers (no external deps).
 */

const isColorSupported = process.env.NO_COLOR == null && process.env.TERM !== 'dumb';

function wrap(code: number, resetCode: number): (s: string) => string {
  if (!isColorSupported) return (s) => s;
  return (s) => `\x1b[${code}m${s}\x1b[${resetCode}m`;
}

export const bold = wrap(1, 22);
export const dim = wrap(2, 22);
export const green = wrap(32, 39);
export const red = wrap(31, 39);
export const yellow = wrap(33, 39);
export const cyan = wrap(36, 39);
