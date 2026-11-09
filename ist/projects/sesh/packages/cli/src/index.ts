/**
 * @ist/sesh - Library exports
 *
 * Provides CLI integration for ist ecosystem
 */

export { run } from './cli.js';
export { passthrough, isPassthroughCommand, PASSTHROUGH_COMMANDS } from './passthrough.js';

// Re-export from sub-packages for convenience
export * from '@ist/sesh-core';
export * as session from '@ist/sesh-session';
export * as prompt from '@ist/sesh-prompt';

/**
 * CLI object for ist integration
 *
 * @example
 * import { cli } from '@ist/sesh';
 * await cli.run(['create', 'my-session', '-p', 'developer']);
 */
export const cli = {
  run: async (args: string[]): Promise<number> => {
    const { run } = await import('./cli.js');
    return run(args);
  },
};
