/**
 * Passthrough commands to @ist/loggable
 *
 * Commands: attach, stop, kill, logs
 * These are forwarded to @ist/loggable via @ist/sesh-session
 */

import {
  attachSession,
  stopSession,
  passthrough as sessionPassthrough,
} from '@ist/sesh-session';
import { LoggableSession, createRegistryFromWorkspace } from '@ist/loggable-core';

/** Commands that are passed through to loggable */
export const PASSTHROUGH_COMMANDS = ['attach', 'stop', 'kill', 'logs'] as const;

export type PassthroughCommand = (typeof PASSTHROUGH_COMMANDS)[number];

/**
 * Check if a command should be passed through to loggable
 */
export function isPassthroughCommand(
  command: string
): command is PassthroughCommand {
  return PASSTHROUGH_COMMANDS.includes(command as PassthroughCommand);
}

/**
 * Execute a passthrough command via @ist/loggable
 */
export async function passthrough(args: string[]): Promise<number> {
  const command = args[0];
  const name = args[1];

  if (!name) {
    console.error(`Error: Missing session name for '${command}' command`);
    return 1;
  }

  switch (command) {
    case 'attach':
      return attachSession(name);

    case 'stop':
    case 'kill':
      return stopSession(name);

    case 'logs':
      // Use LoggableSession.showLogs
      try {
        const registry = createRegistryFromWorkspace();
        LoggableSession.showLogs(name, registry);
        return 0;
      } catch (error) {
        console.error(
          'Error:',
          error instanceof Error ? error.message : String(error)
        );
        return 1;
      }

    default:
      // Fallback to session passthrough for unknown commands
      return sessionPassthrough(args);
  }
}
