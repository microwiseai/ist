/**
 * Interface for log processors
 * Allows different strategies for capturing and processing tmux session output
 */
export interface ILogProcessor {
  /**
   * Start the log processor
   * @param txtFile - Path to the clean output file (.txt)
   * @param tmuxSession - Name of the tmux session to monitor
   * @returns The process ID of the spawned processor
   */
  start(txtFile: string, tmuxSession: string): number

  /**
   * Stop the log processor
   * @param tmuxSession - Name of the tmux session
   */
  stop(tmuxSession: string): void
}
