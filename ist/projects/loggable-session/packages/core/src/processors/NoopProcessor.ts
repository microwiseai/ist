import { ILogProcessor } from './ILogProcessor'

/**
 * NoopProcessor — the win32 log processor after W1(b).
 *
 * The ConPTY supervisor HOST now tees each session's rendered transcript to the .txt log
 * SERVER-SIDE (see Supervisor `logFile`), so the log persists for the session's whole lifetime —
 * independent of any client process. The previous client-side `SupervisorStreamProcessor`
 * subscribed and wrote the same file in-process, so it (a) died when the creating CLI exited
 * (detached-session logs froze at startup — the W1 gap) and (b) would now DOUBLE-WRITE the same
 * path the host owns. This no-op replaces it: it satisfies the ILogProcessor contract (returns a
 * pid for session metadata) while the host is the single writer.
 *
 * Linux is unaffected — ProcessorFactory still returns PipePane/OptimizedCapture there.
 */
export class NoopProcessor implements ILogProcessor {
  start(_txtFile: string, _session: string): number {
    // Synthetic pid: logging is hosted by the supervisor, not a child of this process.
    return process.pid
  }

  stop(_session: string): void {
    /* nothing to stop — the supervisor host owns the log tee (flushes on kill/exit). */
  }
}
