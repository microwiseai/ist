/**
 * @ist/messenger-status - Type definitions
 */

/** Session waiting state */
export interface WaitingState {
  waiting: boolean
  /**
   * Only permission/question blocks message delivery. Active state can receive messages.
   * 'ended' (v0.4.1-beta.1, waiting:false): the tmux session no longer exists.
   */
  detail?: 'permission' | 'question' | 'ended'
  hint?: string
  /** Which check decided the result (v0.4.0+) */
  source?: 'server' | 'screen' | 'tmux'
  /** Matched dialog indicator when source is 'screen' (v0.4.0+) */
  reason?: string
  /**
   * v0.5.0-beta.2: the screen verdict differed between dim-dropped and
   * dim-kept text (the fail-closed side was used). Absent otherwise.
   */
  dimDisagree?: true
}

/** Session ready state */
export interface ReadyState {
  ready: boolean
  detail?: string
}

/** Prompt submission state */
export interface SubmissionState {
  submitted: boolean
  enterAttempts?: number
}
