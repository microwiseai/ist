import { spawn } from 'child_process'
import { ILogProcessor } from './ILogProcessor'

/**
 * Optimized capture processor with smart polling and reduced memory usage
 *
 * Key optimizations:
 * 1. Adaptive polling interval based on activity
 * 2. Single TerminalEmulator instance (no recreation)
 * 3. Reduced memory copies
 * 4. Configurable idle timeout
 */
export class OptimizedCaptureProcessor implements ILogProcessor {
  private childProcess: any = null

  start(txtFile: string, tmuxSession: string): number {
    // Get path to TerminalEmulator (try .js first, then .ts for test environment)
    let terminalEmulatorPath: string
    try {
      terminalEmulatorPath = require.resolve('../TerminalEmulator.js')
    } catch {
      // Fallback to .ts for vitest/ts-node environments
      terminalEmulatorPath = require.resolve('../TerminalEmulator.ts')
    }
    // Terminal access goes through @ist/terminal-backend (D10) via the compiled log-backend module.
    let logBackendPath: string
    try {
      logBackendPath = require.resolve('./log-backend.js')
    } catch {
      logBackendPath = require.resolve('./log-backend.ts')
    }

    // Create optimized processor script with smart polling
    const processorScript = `
const fs = require('fs');

// Debug: Log the path we're trying to load
console.error('[Processor] Loading TerminalEmulator from:', "${terminalEmulatorPath}");

const TerminalEmulator = require("${terminalEmulatorPath}").TerminalEmulator;
const { captureForLog, OPTIMIZED_CAPTURE_MAX_BUFFER } = require("${logBackendPath}");

const TMUX_SESSION = '${tmuxSession}';
const TXT_FILE = '${txtFile}';

// === OPTIMIZATION SETTINGS ===
const MIN_INTERVAL = 1000;     // 1 second minimum (was 200ms)
const MAX_INTERVAL = 10000;    // 10 seconds when idle
const IDLE_THRESHOLD = 300000; // 5 minutes to consider idle
const STOP_THRESHOLD = 1800000; // 30 minutes to stop completely
const ACTIVITY_BOOST = 500;    // 500ms when active

// === STATE MANAGEMENT ===
let currentInterval = MIN_INTERVAL;
let lastContent = null;
let lastChangeTime = Date.now();
let noChangeCount = 0;
let intervalHandle = null;
let isStopped = false;

// === MEMORY OPTIMIZATION ===
// Reuse single TerminalEmulator instance with smaller buffer
// 200x5000 = 1M chars = 2MB buffer (was 20MB with 50000 lines)
const emulator = new TerminalEmulator(200, 5000);

// === ADAPTIVE POLLING FUNCTION ===
async function captureAndProcess() {
  try {
    // Capture only recent content (last 2000 lines, not entire scrollback)
    // This reduces memory usage significantly for long-running sessions
    // backend capture (tmux: capture-pane -t <s> -p -S -2000); rejects on failure like the
    // legacy exec → caught below, tick skipped
    const content = await captureForLog(TMUX_SESSION, 2000, OPTIMIZED_CAPTURE_MAX_BUFFER);

    // Check if content changed
    if (content !== lastContent) {
      // === ACTIVITY DETECTED ===
      lastChangeTime = Date.now();
      noChangeCount = 0;

      // Speed up polling when active
      if (currentInterval > ACTIVITY_BOOST) {
        adjustInterval(ACTIVITY_BOOST);
      }

      // Process content (reuse emulator)
      emulator.reset();  // Clear previous state
      emulator.write(content);
      lastContent = content;

      // Write to file
      const cleanContent = emulator.getOutput();
      fs.writeFileSync(TXT_FILE, cleanContent, 'utf-8');

      console.error('[Processor] Activity detected, interval:', currentInterval);
    } else {
      // === NO CHANGE ===
      noChangeCount++;
      const idleTime = Date.now() - lastChangeTime;

      // Stop completely after 30 minutes of inactivity
      if (idleTime > STOP_THRESHOLD && !isStopped) {
        console.error('[Processor] 30 minutes idle, stopping polling completely');
        console.error('[Processor] Will resume on file system event or manual restart');
        if (intervalHandle) {
          clearInterval(intervalHandle);
          intervalHandle = null;
        }
        isStopped = true;

        // Check every 30 seconds if we should restart
        setTimeout(checkForRestart, 30000);
        return;
      }

      // Gradually slow down polling
      if (noChangeCount > 5 && currentInterval < 2000) {
        adjustInterval(2000);
      } else if (noChangeCount > 20 && currentInterval < 5000) {
        adjustInterval(5000);
      } else if (idleTime > IDLE_THRESHOLD && currentInterval < MAX_INTERVAL) {
        adjustInterval(MAX_INTERVAL);
      }
    }
  } catch (error) {
    console.error('[Processor Error]', error.message || error);
  }
}

// === INTERVAL ADJUSTMENT ===
function adjustInterval(newInterval) {
  if (newInterval === currentInterval) return;

  currentInterval = newInterval;

  // Clear old interval
  if (intervalHandle) {
    clearInterval(intervalHandle);
  }

  // Set new interval
  intervalHandle = setInterval(captureAndProcess, currentInterval);

  console.error('[Processor] Interval adjusted to:', currentInterval, 'ms');
}

// === RESTART CHECK ===
async function checkForRestart() {
  if (!isStopped) return;

  try {
    // Quick check if there's new content (only last 100 lines for restart check)
    const content = await captureForLog(TMUX_SESSION, 100, OPTIMIZED_CAPTURE_MAX_BUFFER);

    if (content !== lastContent) {
      console.error('[Processor] Activity detected while stopped, restarting...');
      isStopped = false;
      lastChangeTime = Date.now();
      noChangeCount = 0;
      currentInterval = ACTIVITY_BOOST;
      intervalHandle = setInterval(captureAndProcess, currentInterval);
      captureAndProcess(); // Process immediately
    } else {
      // Check again in 30 seconds
      setTimeout(checkForRestart, 30000);
    }
  } catch (error) {
    // Session might be gone, check again later
    setTimeout(checkForRestart, 30000);
  }
}

// === INITIALIZATION ===
console.error('[Processor] Starting optimized capture processor');
console.error('[Processor] Session:', TMUX_SESSION);
console.error('[Processor] Initial interval:', MIN_INTERVAL, 'ms');

// Start with minimum interval
intervalHandle = setInterval(captureAndProcess, MIN_INTERVAL);

// === GRACEFUL SHUTDOWN ===
process.on('SIGTERM', () => {
  console.error('[Processor] Received SIGTERM, shutting down gracefully');
  if (intervalHandle) {
    clearInterval(intervalHandle);
  }
  process.exit(0);
});

process.on('SIGINT', () => {
  console.error('[Processor] Received SIGINT, shutting down gracefully');
  if (intervalHandle) {
    clearInterval(intervalHandle);
  }
  process.exit(0);
});
`

    // Spawn node process with the script
    this.childProcess = spawn('node', ['-e', processorScript], {
      detached: true,
      stdio: 'ignore'
    })

    // Allow the process to run independently
    this.childProcess.unref()

    const pid = this.childProcess.pid
    console.log(`✅ Started optimized processor (PID: ${pid})`)

    return pid || 0
  }

  stop(_tmuxSession: string): void {
    if (this.childProcess) {
      try {
        // Send SIGTERM for graceful shutdown
        process.kill(this.childProcess.pid, 'SIGTERM')
        console.log(`✅ Stopped optimized processor (PID: ${this.childProcess.pid})`)
      } catch (error) {
        // Process might already be dead
      }
      this.childProcess = null
    }
  }
}
