/**
 * parent-cli-env.ts — keep a PARENT AI-CLI session's markers out of a new session's env.
 *
 * `isesh start` run from inside an AI CLI session (e.g. a claude worker starting another worker)
 * inherits that CLI's per-session markers. They describe the PARENT session, and a CLI launched in
 * the new session reads them as "I am a child of that session" (e.g. CLAUDE_CODE_CHILD_SESSION=1,
 * CLAUDECODE=1, the parent's IDE/messaging endpoints).
 *
 * How the env reaches the new session:
 *   - win32 ConPTY: terminal-backend ConPtyBackend.createSession sends `{...process.env, ...env}`
 *     of the CLIENT (this isesh process) and the supervisor uses it as the complete env; a daemon
 *     it spawns also gets a copy of process.env.
 *   - Linux tmux: the pane gets the tmux SERVER's global env (+ update-environment vars), not the
 *     client's. A server cold-started by this isesh process inherits process.env.
 * So removing the markers from this process's env for the duration of the launch covers both.
 * LIMIT (follow-up): a tmux server that was ALREADY started with markers in its global env still
 * hands them to new panes. tmux `new-session -e NAME` cannot unset (verified on tmux 3.4: ignored;
 * `NAME=` sets an empty value), and the launch argv is built inside loggable-core, so the fix is a
 * create-time `unsetEnv` in terminal-backend/loggable-core that sesh will then pass this list to.
 *
 * Exact names only (no prefix match): CLAUDE_CODE_* also holds user settings that must pass
 * through (CLAUDE_CODE_USE_BEDROCK, CLAUDE_CODE_GIT_BASH_PATH, CLAUDE_CODE_AUTO_CONNECT_IDE …).
 */

/**
 * Per-session markers a running AI CLI sets for its child processes. Sources: the env of a
 * claude-code 2.1.x session; names the codex / agy / cursor-agent binaries set for commands they run.
 */
export const PARENT_CLI_SESSION_MARKERS: readonly string[] = [
  // Claude Code
  'CLAUDECODE',
  'CLAUDE_CODE_CHILD_SESSION',
  'CLAUDE_CODE_ENTRYPOINT',
  'CLAUDE_CODE_SSE_PORT',
  'CLAUDE_CODE_SESSION_ID',
  'CLAUDE_CODE_SESSION_ATTENDED',
  'CLAUDE_CODE_MESSAGING_SOCKET',
  'CLAUDE_CODE_MESSAGING_TOKEN',
  'CLAUDE_CODE_EXECPATH',
  'CLAUDE_PID',
  'CLAUDE_EFFORT',
  'AI_AGENT',
  // Codex
  'CODEX_THREAD_ID',
  'CODEX_TOOL_CALL_ID',
  'CODEX_SANDBOX',
  'CODEX_SANDBOX_NETWORK_DISABLED',
  // Antigravity (agy) / Gemini CLI
  'ANTIGRAVITY_AGENT',
  'GEMINI_CLI',
  // Cursor agent
  'CURSOR_AGENT',
  'CURSOR_CONVERSATION_ID',
];

/**
 * Remove the markers from `env` (in place). Returns a function that puts the removed values back.
 * win32 env names are case-insensitive, so names are matched case-insensitively.
 */
export function stripParentCliMarkers(env: NodeJS.ProcessEnv = process.env): {
  removed: string[];
  restore: () => void;
} {
  const markers = new Set(PARENT_CLI_SESSION_MARKERS.map((m) => m.toUpperCase()));
  const saved: Array<[string, string | undefined]> = [];
  for (const key of Object.keys(env)) {
    if (markers.has(key.toUpperCase())) {
      saved.push([key, env[key]]);
      delete env[key];
    }
  }
  return {
    removed: saved.map(([k]) => k),
    restore: () => {
      for (const [k, v] of saved) {
        if (v !== undefined) env[k] = v;
      }
    },
  };
}
