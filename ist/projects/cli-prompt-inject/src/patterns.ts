/**
 * CLI-specific ready patterns for detecting input-ready state.
 * Each pattern is a regex that matches against tmux pane capture output.
 */

export interface CliReadyPattern {
  /** Regex patterns to match against pane content (any match = ready) */
  patterns: RegExp[];
  /** Description for debugging */
  description: string;
}

/**
 * Ready patterns by CLI type.
 * These detect when the CLI is waiting for user input.
 */
export const CLI_READY_PATTERNS: Record<string, CliReadyPattern> = {
  codex: {
    patterns: [
      /Codex is ready/i,
      /sandbox/i,
      />\s*$/m,
    ],
    description: 'Codex CLI input prompt',
  },

  cursor: {
    patterns: [
      /Composer 2/i,
      /Plan, search, build/i,
      /→\s/m,
      />\s*$/m,
    ],
    description: 'Cursor CLI input prompt',
  },

  gemini: {
    patterns: [
      />\s*$/m,
      /\?\s*$/m,
      /gemini/i,
    ],
    description: 'Gemini CLI input prompt',
  },
};

/**
 * Get ready patterns for a CLI type.
 * Returns undefined if CLI type is not supported for ready detection.
 */
export function getReadyPatterns(cliType: string): CliReadyPattern | undefined {
  return CLI_READY_PATTERNS[cliType];
}
