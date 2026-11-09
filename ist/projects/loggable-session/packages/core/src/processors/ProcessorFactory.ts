import { ILogProcessor } from './ILogProcessor'
import { NoopProcessor } from './NoopProcessor'
import { OptimizedCaptureProcessor } from './OptimizedCaptureProcessor'
import { PipePaneProcessor } from './PipePaneProcessor'

export type ProcessorType = 'pipe-pane' | 'optimized-capture'

/**
 * Factory for creating log processors
 */
export class ProcessorFactory {
  /**
   * Create a log processor based on type
   */
  static create(type: ProcessorType): ILogProcessor {
    // win32 (W1(b)): the ConPTY supervisor HOST now tees the transcript to the .txt log
    // server-side (persists for the session's life, independent of this client), so the client
    // processor is a no-op — the host is the single writer (the old in-process SupervisorStream-
    // Processor froze detached logs at CLI exit and would double-write). Linux path below unchanged.
    if (process.platform === 'win32') {
      return new NoopProcessor()
    }

    switch (type) {
      case 'pipe-pane':
        return new PipePaneProcessor()

      case 'optimized-capture':
        return new OptimizedCaptureProcessor()

      default:
        throw new Error(`Unknown processor type: ${type}`)
    }
  }

  /**
   * Get description of processor type
   */
  static getDescription(type: ProcessorType): string {
    switch (type) {
      case 'pipe-pane':
        return 'Event-driven via tmux pipe-pane (near-instant, recommended)'

      case 'optimized-capture':
        return 'Smart adaptive polling (1-10s based on activity, low CPU)'

      default:
        return 'Unknown'
    }
  }
}
