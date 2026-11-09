import { spawn } from 'child_process'
import { ILogProcessor } from './ILogProcessor'
import { stopRawLog } from './log-backend'

/**
 * Event-driven processor using tmux pipe-pane
 *
 * Instead of polling with capture-pane (1-10s delay), this uses
 * tmux pipe-pane to stream output to a raw file, then watches
 * that file with fs.watch for near-instant change detection.
 *
 * Flow:
 * 1. Spawn detached node process
 * 2. Node process starts the backend raw output log (tmux: `pipe-pane -t {session} 'cat >> {rawFile}'`)
 * 3. fs.watch(rawFile) detects changes
 * 4. Read new data from rawFile (offset-based)
 * 5. Feed to TerminalEmulator.write()
 * 6. Debounce 50ms, then write emulator.getOutput() to .txt
 *
 * Safety: truncate raw file at 50MB (TerminalEmulator keeps screen state)
 */
export class PipePaneProcessor implements ILogProcessor {
  private childProcess: any = null

  start(txtFile: string, tmuxSession: string): number {
    // Get path to TerminalEmulator
    let terminalEmulatorPath: string
    try {
      terminalEmulatorPath = require.resolve('../TerminalEmulator.js')
    } catch {
      terminalEmulatorPath = require.resolve('../TerminalEmulator.ts')
    }
    // Terminal access goes through @ist/terminal-backend (D10) via the compiled log-backend module.
    let logBackendPath: string
    try {
      logBackendPath = require.resolve('./log-backend.js')
    } catch {
      logBackendPath = require.resolve('./log-backend.ts')
    }

    const rawFile = `/tmp/ist-pipe-raw-${tmuxSession}`

    const processorScript = `
const fs = require('fs');
const path = require('path');
const { StringDecoder } = require('string_decoder');
// Stateful UTF-8 decode: a multi-byte char split across two raw reads is completed on the
// next read instead of becoming U+FFFD (paired with TerminalEmulator's escape-tail carry).
const decoder = new StringDecoder('utf8');

const TerminalEmulator = require("${terminalEmulatorPath}").TerminalEmulator;
const { captureForLog, startRawLog, stopRawLog } = require("${logBackendPath}");

const TMUX_SESSION = '${tmuxSession}';
const TXT_FILE = '${txtFile}';
const RAW_FILE = '${rawFile}';
const MAX_RAW_SIZE = 50 * 1024 * 1024; // 50MB
const DEBOUNCE_MS = 50;

// === STATE ===
let readOffset = 0;
let debounceTimer = null;
let fd = null;
const emulator = new TerminalEmulator(200, 5000);

// === INIT RAW FILE ===
// Ensure raw file exists (truncate if leftover)
fs.writeFileSync(RAW_FILE, '', 'utf-8');

let watcher = null;
let fallbackInterval = null;

async function main() {
// === SETUP PIPE-PANE (backend raw output log) ===
// First, clear any existing pipe
try {
  await stopRawLog(TMUX_SESSION);
} catch (e) {
  // ignore
}

// Start pipe-pane: append all output to raw file (failure is fatal, as before)
await startRawLog(TMUX_SESSION, RAW_FILE);
console.error('[PipePane] pipe-pane started for session:', TMUX_SESSION);

// Open raw file for reading
fd = fs.openSync(RAW_FILE, 'r');

// === PROCESS NEW DATA ===
function processNewData() {
  try {
    const stat = fs.fstatSync(fd);
    const fileSize = stat.size;

    if (fileSize <= readOffset) return;

    // Safety: truncate if too large
    if (fileSize > MAX_RAW_SIZE) {
      console.error('[PipePane] Raw file exceeded 50MB, truncating');
      fs.closeSync(fd);
      fs.writeFileSync(RAW_FILE, '', 'utf-8');
      fd = fs.openSync(RAW_FILE, 'r');
      readOffset = 0;
      // emulator keeps its screen state, no need to reset
      return;
    }

    // Read new chunk
    const chunkSize = fileSize - readOffset;
    const buffer = Buffer.alloc(chunkSize);
    fs.readSync(fd, buffer, 0, chunkSize, readOffset);
    readOffset = fileSize;

    const newData = decoder.write(buffer);

    // Feed to terminal emulator
    emulator.write(newData);

    // Debounce: write .txt after 50ms of quiet
    if (debounceTimer) {
      clearTimeout(debounceTimer);
    }
    debounceTimer = setTimeout(() => {
      try {
        const cleanContent = emulator.getOutput();
        fs.writeFileSync(TXT_FILE, cleanContent, 'utf-8');
      } catch (err) {
        console.error('[PipePane] Error writing txt:', err.message);
      }
    }, DEBOUNCE_MS);
  } catch (err) {
    console.error('[PipePane] Error processing data:', err.message);
  }
}

// === WATCH RAW FILE ===
try {
  watcher = fs.watch(RAW_FILE, { persistent: true }, (eventType) => {
    if (eventType === 'change') {
      processNewData();
    }
  });
  console.error('[PipePane] Watching raw file:', RAW_FILE);
} catch (err) {
  console.error('[PipePane] fs.watch failed, falling back to polling:', err.message);
}

// === FALLBACK POLLING (in case fs.watch misses events) ===
// Check every 500ms as safety net
fallbackInterval = setInterval(() => {
  try {
    const stat = fs.fstatSync(fd);
    if (stat.size > readOffset) {
      processNewData();
    }
  } catch (e) {
    // ignore
  }
}, 500);

// === INITIAL CAPTURE ===
// Do one capture-pane to get current screen content
try {
  const initialContent = await captureForLog(TMUX_SESSION, 2000);
  emulator.write(initialContent);
  const cleanContent = emulator.getOutput();
  fs.writeFileSync(TXT_FILE, cleanContent, 'utf-8');
  console.error('[PipePane] Initial capture complete');
} catch (err) {
  console.error('[PipePane] Initial capture failed:', err.message);
}
}

// === GRACEFUL SHUTDOWN ===
async function shutdown() {
  console.error('[PipePane] Shutting down...');

  // Stop pipe-pane
  try {
    await stopRawLog(TMUX_SESSION);
  } catch (e) {
    // session might be gone
  }

  // Cleanup
  if (debounceTimer) clearTimeout(debounceTimer);
  if (fallbackInterval) clearInterval(fallbackInterval);
  if (watcher) watcher.close();
  if (fd !== null) {
    try { fs.closeSync(fd); } catch (e) {}
  }

  // Remove raw file
  try { fs.unlinkSync(RAW_FILE); } catch (e) {}

  process.exit(0);
}

process.on('SIGTERM', shutdown);
process.on('SIGINT', shutdown);

main().catch((err) => {
  console.error('[PipePane] pipe-pane start failed:', (err && err.message) || err);
  process.exit(1);
});
`

    // Spawn detached node process
    this.childProcess = spawn('node', ['-e', processorScript], {
      detached: true,
      stdio: 'ignore'
    })

    this.childProcess.unref()

    const pid = this.childProcess.pid
    console.log(`✅ Started pipe-pane processor (PID: ${pid})`)

    return pid || 0
  }

  stop(tmuxSession: string): void {
    // Stop pipe-pane first (backend). ILogProcessor.stop is sync, so this is fire-and-forget:
    // failures are ignored as before, and the streamer's SIGTERM handler clears the pipe again.
    void stopRawLog(tmuxSession).catch(() => {
      // session might be gone
    })

    // Kill child process
    if (this.childProcess) {
      try {
        process.kill(this.childProcess.pid, 'SIGTERM')
        console.log(`✅ Stopped pipe-pane processor (PID: ${this.childProcess.pid})`)
      } catch {
        // Process might already be dead
      }
      this.childProcess = null
    }

    // Cleanup raw file
    const rawFile = `/tmp/ist-pipe-raw-${tmuxSession}`
    try {
      require('fs').unlinkSync(rawFile)
    } catch {
      // might not exist
    }
  }
}
