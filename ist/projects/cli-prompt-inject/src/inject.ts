import { tmux } from '@ist/basic-messenger';
import { waitForReady } from './ready';

export interface InjectOptions {
  tmuxSession: string;
  cliType: string;
  systemPrompt: string;
  sessionName?: string;
  waitForReady?: boolean;
  readyTimeout?: number;
}

export interface InjectResult {
  success: boolean;
  skipped?: boolean;
  error?: string;
  method: 'cli-arg' | 'first-message' | 'skipped';
}

/** For claude/codex: skips (handled via CLI args) */
const SKIP_CLI_TYPES = new Set(['claude', 'codex']);

/**
 * Inject a system prompt into an AI CLI session.
 *
 * - For claude: skips (handled via --system-prompt CLI arg)
 * - For cursor/codex/gemini: waits for ready state, then sends as first message
 */
export async function injectSystemPrompt(options: InjectOptions): Promise<InjectResult> {
  const {
    tmuxSession,
    cliType,
    systemPrompt,
    sessionName,
    waitForReady: shouldWait = true,
    readyTimeout = 30000,
  } = options;

  // Skip for CLIs that handle system prompt via CLI args
  if (SKIP_CLI_TYPES.has(cliType)) {
    return {
      success: true,
      skipped: true,
      method: 'skipped',
    };
  }

  // Apply template substitutions
  let prompt = systemPrompt;
  if (sessionName) {
    prompt = prompt.replace(/\{\{SESSION_NAME\}\}/g, sessionName);
  }

  // Wait for CLI to be ready
  if (shouldWait) {
    const readyResult = await waitForReady({
      tmuxSession,
      cliType,
      timeout: readyTimeout,
    });

    if (!readyResult.ready) {
      return {
        success: false,
        error: readyResult.error || `CLI ${cliType} not ready`,
        method: 'first-message',
      };
    }
  }

  // Send the system prompt as first message
  try {
    await tmux.sendKeys(tmuxSession, prompt);

    return {
      success: true,
      method: 'first-message',
    };
  } catch (err: unknown) {
    const errorMsg = err instanceof Error ? err.message : String(err);
    return {
      success: false,
      error: `Failed to send prompt: ${errorMsg}`,
      method: 'first-message',
    };
  }
}
