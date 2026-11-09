/**
 * ANSI/VT escape-code stripping.
 *
 * Byte-identical to the regex used across the legacy tmux wrappers
 * (ist-detector/agent, ist-detector/debug, multi-env-ui/dev-detector-agent):
 *   /\x1B(?:[@-Z\\-_]|\[[0-?]*[ -/]*[@-~])/g
 */
// eslint-disable-next-line no-control-regex
const ANSI_PATTERN = /\x1B(?:[@-Z\\-_]|\[[0-?]*[ -/]*[@-~])/g

export function stripAnsi(input: string): string {
  return input.replace(ANSI_PATTERN, '')
}
