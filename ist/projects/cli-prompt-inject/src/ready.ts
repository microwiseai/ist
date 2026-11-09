import { execSync } from 'child_process';
import { getReadyPatterns } from './patterns';

export interface WaitForReadyOptions {
  tmuxSession: string;
  cliType: string;
  timeout?: number;       // ms, default 30000
  checkInterval?: number; // ms, default 1000
  maxAttempts?: number;   // override: if set, ignores timeout
}

export interface WaitForReadyResult {
  ready: boolean;
  elapsed: number;
  attempts: number;
  error?: string;
}

/**
 * Capture the current tmux pane content.
 */
function captureTmuxPane(tmuxSession: string): string {
  try {
    return execSync(`tmux capture-pane -t "${tmuxSession}" -p`, {
      encoding: 'utf-8',
      timeout: 5000,
    });
  } catch {
    return '';
  }
}

/**
 * Check if CLI is ready by matching pane content against ready patterns.
 */
function isCliReady(paneContent: string, cliType: string): boolean {
  const readyPattern = getReadyPatterns(cliType);
  if (!readyPattern) return false;

  return readyPattern.patterns.some(pattern => pattern.test(paneContent));
}

/**
 * Wait until the CLI is in input-ready state.
 * Polls tmux pane capture at regular intervals.
 */
export async function waitForReady(options: WaitForReadyOptions): Promise<WaitForReadyResult> {
  const {
    tmuxSession,
    cliType,
    timeout = 30000,
    checkInterval = 1000,
  } = options;

  const maxAttempts = options.maxAttempts ?? Math.ceil(timeout / checkInterval);
  const startTime = Date.now();
  let attempts = 0;

  while (attempts < maxAttempts) {
    attempts++;

    const paneContent = captureTmuxPane(tmuxSession);
    if (isCliReady(paneContent, cliType)) {
      return {
        ready: true,
        elapsed: Date.now() - startTime,
        attempts,
      };
    }

    // Check timeout
    if (Date.now() - startTime >= timeout) {
      return {
        ready: false,
        elapsed: Date.now() - startTime,
        attempts,
        error: `Timeout after ${timeout}ms waiting for ${cliType} to be ready`,
      };
    }

    // Wait before next check
    await new Promise(resolve => setTimeout(resolve, checkInterval));
  }

  return {
    ready: false,
    elapsed: Date.now() - startTime,
    attempts,
    error: `Max attempts (${maxAttempts}) reached waiting for ${cliType} to be ready`,
  };
}
