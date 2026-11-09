/**
 * @ist/loggable-cli
 *
 * CLI for Loggable Session - Auto-logging AI CLI sessions
 *
 * This module exports the CLI for programmatic usage.
 */

import { main } from './cli'

/**
 * CLI runner for ist integration
 */
export const cli = {
  /**
   * Run CLI with given arguments
   * @param args - Command line arguments (without node and script name)
   */
  run: async (args: string[]): Promise<void> => {
    const originalArgv = process.argv
    process.argv = ['node', 'ilogsession', ...args]
    try {
      await main()
    } finally {
      process.argv = originalArgv
    }
  }
}

// Re-export main for direct usage
export { main }
