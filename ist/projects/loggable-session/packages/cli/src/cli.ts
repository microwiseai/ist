#!/usr/bin/env node

import {
  LoggableSession,
  createRegistryFromWorkspace,
  ISessionRegistry,
  CliType,
  initAppDir,
  generateSessionName,
  showConfig,
  setInterval,
  resetConfig,
  showWorkspaceConfig,
  AdapterRegistry
} from '@ist/loggable-core'
import { setProcessTitle, getDisplayConfig } from '@ist/terminal-display'
// Stream G: the `tail` command routes through @ist/terminal-backend (win32-safe, OS-branch 0).
import {
  tailSessionViaBackend as tailSession,
  listSessionsViaBackend as listTmuxSessions,
  captureScreen,
  describeSession,
  tailFromLogFile,
  formatEndedHeader,
  trimTrailing,
} from '@ist/loggable-tail'
import { getTurn, getTurns, getTurnCount, sessionExists as turnSessionExists } from '@ist/loggable-turn'
import {
  findCopilotEvents,
  readCopilotEvents,
  renderTranscript,
  tailTranscript,
  copilotTurns,
  selectTurn,
  selectTurns,
} from './copilot-transcript'

/** Exit code: the session is not running any more, but its logs exist (ended). */
export const EXIT_ENDED = 3

/** CLI command name */
const CLI_NAME = 'ilogsession'

// Import adapters directly to auto-register them
// These are devDependencies so they are always available
import '@ist/adapters-claude'
import '@ist/adapters-cursor'
import '@ist/adapters-codex'
import '@ist/adapters-gemini'

/**
 * CLI for Loggable Session
 *
 * Usage:
 *   ilogsession start <name>           Start a new session
 *   ilogsession list                   List all sessions
 *   ilogsession show <name>            Show session logs
 *   ilogsession attach <name>          Attach to running session
 *   ilogsession stop <name>            Stop a session
 *   ilogsession info                   Show app info
 *   ilogsession clean                  Clean old logs
 */

async function main(): Promise<void> {
  const args = process.argv.slice(2)

  if (args.length === 0) {
    printHelp()
    process.exit(0)
  }

  const command = args[0]

  // Handle --version flag
  if (command === '--version' || command === '-v') {
    const packageJson = require('../package.json')
    console.log(packageJson.version)
    process.exit(0)
  }

  // Create registry from workspace config (or use default)
  const registry = createRegistryFromWorkspace()

  try {
    switch (command) {
      case 'start':
        await handleStart(args.slice(1), registry)
        break

      case 'list':
        await handleList(args.slice(1), registry)
        break

      case 'show':
        handleShow(args.slice(1), registry)
        break

      case 'attach':
        await handleAttach(args.slice(1), registry)
        break

      case 'stop':
        await handleStop(args.slice(1), registry)
        break

      case 'delete':
        await handleDelete(args.slice(1), registry)
        break

      case 'rename':
        await handleRename(args.slice(1), registry)
        break

      case 'info':
        handleInfo(registry)
        break

      case 'init':
        handleInit()
        break

      case 'config':
        handleConfig(args.slice(1))
        break

      case 'tail':
        await handleTail(args.slice(1))
        break

      case 'screen':
        await handleScreen(args.slice(1))
        break

      case 'turn':
        await handleTurn(args.slice(1))
        break

      case 'turns':
        await handleTurns(args.slice(1))
        break

      case 'help':
      case '--help':
      case '-h':
        printHelp()
        break

      case 'examples':
        printExamples()
        break

      default:
        console.error(`Unknown command: ${command}`)
        printHelp()
        process.exit(1)
    }
  } catch (error) {
    console.error('Error:', error instanceof Error ? error.message : error)
    process.exit(1)
  }
}

/**
 * Start a new session
 */
async function handleStart(args: string[], registry: ISessionRegistry): Promise<void> {
  if (args.includes('--help') || args.includes('-h')) {
    printStartHelp()
    return
  }

  const options = parseStartOptions(args)
  const name = options.name || generateSessionName()

  const session = new LoggableSession(name, registry)
  const effectiveCliType = options.cliType || 'claude'

  setProcessTitle(name, effectiveCliType)

  await session.start({
    detach: options.detach,
    claudeSessionId: options.claudeSessionId,
    cliType: effectiveCliType
  })
}

/**
 * Print start command help
 */
function printStartHelp(): void {
  console.log(`
Usage: ${CLI_NAME} start [name] [options]

Start a new AI CLI session with auto-logging.

Arguments:
  name                          Session name (optional, auto-generated if not provided)

Options:
  -d, --detach                  Start in background (don't attach)
  --cli <type>                  CLI type: claude (default), cursor, codex, gemini
  --claude-session-id <uuid>    Specify Claude session ID
  -h, --help                    Show this help

Examples:
  ${CLI_NAME} start                        # Start with random name (Claude)
  ${CLI_NAME} start my-task                # Start with custom name (Claude)
  ${CLI_NAME} start my-task --cli cursor   # Start Cursor Agent
  ${CLI_NAME} start my-task -d             # Start in background
`)
}

interface StartOptions {
  name?: string
  detach: boolean
  claudeSessionId?: string
  cliType?: CliType
}

/**
 * Parse start command options
 */
function parseStartOptions(args: string[]): StartOptions {
  const options: StartOptions = { detach: false }

  for (let i = 0; i < args.length; i++) {
    const arg = args[i]

    if (arg === '--detach' || arg === '-d') {
      options.detach = true
    } else if (arg === '--claude-session-id' || arg === '--session-id') {
      options.claudeSessionId = requireNextArg(args, i, '--claude-session-id', 'UUID value')
      i++
    } else if (arg === '--cli') {
      const cliTypeValue = requireNextArg(args, i, '--cli', 'type')
      validateCliType(cliTypeValue)
      options.cliType = cliTypeValue as CliType
      i++
    } else if (!options.name) {
      options.name = arg
    }
  }

  return options
}

/**
 * Require next argument or exit with error
 */
function requireNextArg(args: string[], index: number, flag: string, description: string): string {
  if (index + 1 >= args.length) {
    console.error(`Error: ${flag} requires a ${description}`)
    process.exit(1)
  }
  return args[index + 1]
}

/**
 * Validate CLI type or exit with error
 */
function validateCliType(cliTypeValue: string): void {
  const knownTypes = ['claude', 'cursor', 'codex', 'gemini']
  const registeredTypes = AdapterRegistry.listTypes()
  const validTypes = [...new Set([...knownTypes, ...registeredTypes])]

  if (!validTypes.includes(cliTypeValue)) {
    console.error(`Error: Invalid CLI type '${cliTypeValue}'. Available: ${validTypes.join(', ')}`)
    process.exit(1)
  }
}


/**
 * List all sessions
 */
async function handleList(args: string[], registry: ISessionRegistry): Promise<void> {
  const options = parseListOptions(args)
  if (options.showHelp) return

  const sessions = await LoggableSession.listSessions(registry)

  if (options.jsonOutput) {
    console.log(JSON.stringify(sessions, null, 2))
    return
  }

  printSessionList(sessions)
}

interface ListOptions {
  jsonOutput: boolean
  showHelp: boolean
}

/**
 * Parse list command options
 */
function parseListOptions(args: string[]): ListOptions {
  const options: ListOptions = { jsonOutput: false, showHelp: false }

  for (let i = 0; i < args.length; i++) {
    const arg = args[i]

    if (arg === '--json' || arg === '-j') {
      options.jsonOutput = true
    } else if (arg === '--help' || arg === '-h') {
      console.log(`Usage: ${CLI_NAME} list [options]`)
      console.log('Options:')
      console.log('  --json, -j           Output in JSON format')
      console.log('  --help, -h           Show this help')
      options.showHelp = true
      return options
    }
  }

  return options
}

/**
 * Print session list
 */
function printSessionList(
  sessions: Awaited<ReturnType<typeof LoggableSession.listSessions>>
): void {
  if (sessions.length === 0) {
    console.log('No sessions found')
    return
  }

  console.log('Sessions:')
  console.log('=========\n')

  for (const session of sessions) {
    const status = session.active ? '(active)' : ''
    const duration = session.duration || '—'
    const profile = session.profile ? `[${session.profile}]` : ''
    const cliTag = session.cliType ? getDisplayConfig(session.cliType).icon : ''
    const cliLabel = session.active ? ` ${cliTag}` : ''
    console.log(`${session.timestamp}_${session.name} ${profile}`)
    console.log(`  Duration: ${duration}  Logs: ${session.log_count}  ${status}${cliLabel}`)
    console.log()
  }
}

/**
 * Show session files (logs and summaries)
 */
function handleShow(args: string[], registry: ISessionRegistry): void {
  if (args.length === 0) {
    console.error('Error: Missing session name')
    console.log(`Usage: ${CLI_NAME} show <session-name>`)
    process.exit(1)
  }

  const sessionName = args[0]
  LoggableSession.showLogs(sessionName, registry)

  // Copilot runs in the alt screen, so its .txt log holds only the last screen — the full
  // conversation comes from copilot's own events.jsonl (latest run).
  const events = findCopilotEvents(sessionName, 1, { logsDir: registry.getLogsDir() })
  if (events) {
    console.log(`\n📜 Copilot transcript (latest run): ${events}`)
    console.log('='.repeat(50))
    console.log(renderTranscript(readCopilotEvents(events)))
  }
}

/**
 * Attach to running session
 */
async function handleAttach(args: string[], registry: ISessionRegistry): Promise<void> {
  if (args.length === 0) {
    console.error('Error: Missing session name')
    console.log(`Usage: ${CLI_NAME} attach <name>`)
    process.exit(1)
  }

  const name = args[0]
  const session = new LoggableSession(name, registry)

  const activeSession = registry.loadActiveSession(name)
  const cliType = activeSession?.cliType || 'claude'
  setProcessTitle(name, cliType)

  await session.attach()
}

/**
 * Stop a session
 */
async function handleStop(args: string[], registry: ISessionRegistry): Promise<void> {
  if (args.length === 0) {
    console.error('Error: Missing session name')
    console.log(`Usage: ${CLI_NAME} stop <name>`)
    process.exit(1)
  }

  const name = args[0]
  const session = new LoggableSession(name, registry)

  await session.stop()
}

/**
 * Delete a session (stop + remove logs)
 */
async function handleDelete(args: string[], registry: ISessionRegistry): Promise<void> {
  if (args.length === 0) {
    console.error('Error: Missing session name')
    console.log(`Usage: ${CLI_NAME} delete <name>`)
    process.exit(1)
  }

  const name = args[0]
  const session = new LoggableSession(name, registry)

  try {
    await session.stop()
    console.log(`Session stopped: ${name}`)
  } catch {
    // Session might not be running, continue to delete logs
  }

  await session.delete()
  console.log(`Session deleted: ${name}`)
}

/**
 * Rename a session
 */
async function handleRename(args: string[], registry: ISessionRegistry): Promise<void> {
  if (args.length < 2) {
    console.error('Error: Missing session names')
    console.log(`Usage: ${CLI_NAME} rename <old-name> <new-name>`)
    process.exit(1)
  }

  const oldName = args[0]
  const newName = args[1]

  await LoggableSession.rename(oldName, newName, registry)
}

/**
 * Show app info
 */
function handleInfo(registry: ISessionRegistry): void {
  LoggableSession.getInfo(registry)
}

/**
 * Initialize app directory
 */
function handleInit(): void {
  console.log('Initializing loggable-session...')
  initAppDir()
  console.log('Initialized')
  LoggableSession.getInfo()
}

/**
 * Handle config commands
 */
function handleConfig(args: string[]): void {
  if (args.length === 0) {
    showConfig()
    return
  }

  const subcommand = args[0]

  switch (subcommand) {
    case 'show':
      showConfig()
      break

    case 'workspace':
      showWorkspaceConfig()
      break

    case 'set':
      handleConfigSet(args)
      break

    case 'reset':
      resetConfig()
      showConfig()
      break

    default:
      printConfigHelp(subcommand)
      process.exit(1)
  }
}

/**
 * Handle config set subcommand
 */
function handleConfigSet(args: string[]): void {
  if (args.length < 3 || args[1] !== 'interval') {
    console.error('Error: Invalid config set command')
    console.log(`Usage: ${CLI_NAME} config set interval <milliseconds>`)
    console.log(`Example: ${CLI_NAME} config set interval 200`)
    process.exit(1)
  }

  const intervalValue = parseInt(args[2], 10)
  if (isNaN(intervalValue)) {
    console.error(`Error: Invalid interval value: ${args[2]}`)
    console.log('Interval must be a number in milliseconds')
    process.exit(1)
  }

  setInterval(intervalValue)
  console.log(`Interval set to ${intervalValue}ms`)
  console.log()
  showConfig()
}

/**
 * Print config help
 */
function printConfigHelp(subcommand: string): void {
  console.error(`Unknown config subcommand: ${subcommand}`)
  console.log(`Usage: ${CLI_NAME} config [show|workspace|set|reset]`)
  console.log(`  ${CLI_NAME} config show              Show current configuration`)
  console.log(`  ${CLI_NAME} config workspace         Show workspace configuration`)
  console.log(`  ${CLI_NAME} config set interval <ms> Set update interval`)
  console.log(`  ${CLI_NAME} config reset             Reset to defaults`)
}

/**
 * Parse a positive integer option value or exit with an error.
 */
function parsePositiveIntArg(args: string[], i: number, flag: string, what: string): number {
  const nextArg = args[i + 1]
  if (!nextArg || nextArg.startsWith('-')) {
    console.error(`Error: ${flag} requires a number`)
    process.exit(1)
  }
  const value = parseInt(nextArg, 10)
  if (isNaN(value) || value <= 0) {
    console.error(`Error: Invalid ${what}: ${nextArg}`)
    process.exit(1)
  }
  return value
}

/** Error line for a session that is neither running nor has logs (unchanged legacy wording). */
function notFoundMessage(sessionName: string): string {
  return `Session '${sessionName}' not found (tmux session: ist--${sessionName})`
}

/**
 * Ended-session view shared by tail / screen: header on stderr, last N log lines on stdout,
 * exit code {@link EXIT_ENDED}. Falls back to the not-found error when there is nothing to show.
 */
async function exitWithEndedOrNotFound(
  sessionName: string,
  run: number,
  lines: number,
  trim: boolean,
): Promise<never> {
  const desc = await describeSession(sessionName)
  if (desc.state !== 'ended') {
    console.error(notFoundMessage(sessionName))
    process.exit(1)
  }
  const events = findCopilotEvents(sessionName, run)
  if (events) {
    console.error(`${formatEndedHeader(sessionName, desc)} Last transcript (copilot events.jsonl):`)
    process.stdout.write(`${tailTranscript(readCopilotEvents(events), lines)}\n`)
    process.exit(EXIT_ENDED)
  }
  console.error(`${formatEndedHeader(sessionName, desc)} Last screen (log):`)
  try {
    const out = tailFromLogFile(sessionName, run, lines, { trim })
    process.stdout.write(trim ? `${out}\n` : out)
  } catch (error) {
    console.error(error instanceof Error ? error.message : error)
  }
  process.exit(EXIT_ENDED)
}

/**
 * Handle tail command - show recent output from a session
 */
async function handleTail(args: string[]): Promise<void> {
  if (args.includes('--help') || args.includes('-h')) {
    printTailHelp()
    return
  }

  // Parse options
  let sessionName: string | undefined
  let lines = 50
  let run = 1  // 1 = current/latest, 2 = previous, etc.
  let trim = true

  for (let i = 0; i < args.length; i++) {
    const arg = args[i]

    if (arg === '-n' || arg === '--lines') {
      lines = parsePositiveIntArg(args, i, '-n', 'line count')
      i++
    } else if (arg === '-r' || arg === '--run') {
      run = parsePositiveIntArg(args, i, '-r/--run', 'run number')
      i++
    } else if (arg === '--no-trim') {
      trim = false
    } else if (!arg.startsWith('-')) {
      sessionName = arg
    }
  }

  // If no session name, list available sessions
  if (!sessionName) {
    const sessions = await listTmuxSessions()
    if (sessions.length === 0) {
      console.error('No active sessions found')
      process.exit(1)
    }
    console.error('Error: Missing session name')
    console.log('\nActive sessions:')
    sessions.forEach(s => console.log(`  - ${s}`))
    console.log(`\nUsage: ${CLI_NAME} tail <session> [-n lines] [-r run] [--no-trim]`)
    process.exit(1)
  }

  if (run === 1) {
    // Current/latest run - live capture from the terminal backend
    let output: string
    try {
      output = await tailSession(sessionName, { lines })
    } catch {
      // Not running: ended (logs exist → last screen from the log, rc=3) or never existed (rc=1)
      return exitWithEndedOrNotFound(sessionName, run, lines, trim)
    }
    process.stdout.write(trim ? `${trimTrailing(output)}\n` : output)
    return
  }

  // Previous run - read from log file
  const desc = await describeSession(sessionName)
  if (desc.state === 'ended') {
    return exitWithEndedOrNotFound(sessionName, run, lines, trim)
  }
  const events = findCopilotEvents(sessionName, run)
  if (events) {
    process.stdout.write(`${tailTranscript(readCopilotEvents(events), lines)}\n`)
    return
  }
  try {
    const output = tailFromLogFile(sessionName, run, lines, { trim })
    process.stdout.write(trim ? `${output}\n` : output)
  } catch (error) {
    console.error(error instanceof Error ? error.message : error)
    process.exit(1)
  }
}

/**
 * Print tail command help
 */
function printTailHelp(): void {
  console.log(`
Usage: ${CLI_NAME} tail <session> [options]

Show recent output from a running session or previous runs.
Output = the last <count> scrollback lines + the visible screen (tmux capture-pane -S -<count>).

Arguments:
  session                 Session name (without ist-- prefix)

Options:
  -n, --lines <count>     Scrollback lines above the visible screen (default: 50)
  -r, --run <N>           Which run to show (default: 1 = current/latest)
                          2 = previous run, 3 = two runs ago, etc.
  --no-trim               Keep trailing blank lines (default: trimmed)
  -h, --help              Show this help

Exit codes:
  0  ok    1  session not found    3  session ended (header on stderr + last log lines)

Examples:
  ${CLI_NAME} tail my-task           # 50 scrollback lines + visible screen
  ${CLI_NAME} tail my-task -n 100    # 100 scrollback lines + visible screen
  ${CLI_NAME} tail my-task -r 2      # Last 50 lines of previous run (log)
  ${CLI_NAME} tail my-task -r 2 -n 100  # Previous run, 100 lines
`)
}

/**
 * Handle screen command - raw current screen of a session (smon prompt parity by default)
 */
async function handleScreen(args: string[]): Promise<void> {
  if (args.includes('--help') || args.includes('-h')) {
    printScreenHelp()
    return
  }

  let sessionName: string | undefined
  let lines = 50
  let visibleOnly = false
  let ansi = false
  let joinWrapped = false
  let trim = true

  for (let i = 0; i < args.length; i++) {
    const arg = args[i]

    if (arg === '-n' || arg === '-S' || arg === '--lines') {
      lines = parsePositiveIntArg(args, i, arg, 'line count')
      i++
    } else if (arg === '--visible') {
      visibleOnly = true
    } else if (arg === '--ansi' || arg === '-e') {
      ansi = true
    } else if (arg === '--join' || arg === '-J') {
      joinWrapped = true
    } else if (arg === '--no-trim') {
      trim = false
    } else if (!arg.startsWith('-')) {
      sessionName = arg
    } else {
      console.error(`Error: Unknown option: ${arg}`)
      console.log(`Usage: ${CLI_NAME} screen <session> [-n|-S|--lines N] [--visible] [--ansi] [--join] [--no-trim]`)
      process.exit(1)
    }
  }

  if (!sessionName) {
    console.error('Error: Missing session name')
    console.log(`Usage: ${CLI_NAME} screen <session> [-n|-S|--lines N] [--visible] [--ansi] [--join] [--no-trim]`)
    process.exit(1)
  }

  const screen = await captureScreen(sessionName, { lines, visibleOnly, ansi, joinWrapped, trim })
  if (screen != null) {
    process.stdout.write(trim ? `${screen}\n` : screen)
    return
  }

  const desc = await describeSession(sessionName)
  if (desc.state === 'running') {
    // Live but nothing captured (blank screen / capture failure) — same as smon prompt
    console.error(`No screen for session: ${sessionName} (empty screen or capture failed)`)
    process.exit(1)
  }
  return exitWithEndedOrNotFound(sessionName, 1, lines, trim)
}

/**
 * Print screen command help
 */
function printScreenHelp(): void {
  console.log(`
Usage: ${CLI_NAME} screen <session> [options]

Print a session's current screen (raw, live tmux capture — permission/approval boxes included).
Defaults match \`smon prompt <session>\` (same capture, trailing whitespace trimmed).

Arguments:
  session                 Session name (without ist-- prefix)

Options:
  -n, -S, --lines <N>     Scrollback lines above the visible screen (default: 50)
  --visible               Visible screen only (no scrollback; overrides --lines)
  --ansi, -e              Keep ANSI escape sequences (colors)
  --join, -J              Join wrapped lines
  --no-trim               Keep trailing blank lines
  -h, --help              Show this help

Exit codes:
  0  ok    1  session not found / empty screen    3  session ended (header on stderr + last log lines)

Examples:
  ${CLI_NAME} screen my-task                 # Same as: smon prompt my-task
  ${CLI_NAME} screen my-task --visible       # Only what is on screen now
  ${CLI_NAME} screen my-task -S 200 | grep -n 'Do you want'
`)
}

/**
 * Turn commands: when a session has no turns and is not running, print the ended header
 * (stderr) and exit {@link EXIT_ENDED}. No-op for running / unknown sessions.
 */
async function exitIfEndedWithoutTurns(sessionName: string): Promise<void> {
  const desc = await describeSession(sessionName)
  if (desc.state === 'ended') {
    console.error(formatEndedHeader(sessionName, desc))
    process.exit(EXIT_ENDED)
  }
}

/**
 * Turn commands with turns to show: an ended session gets the ended header on stderr (exit code
 * unchanged, 0) and its turns are printed without [LIVE] — a stopped session cannot be live,
 * whatever the turn library reports. Returns whether the session has ended.
 */
async function announceIfEnded(sessionName: string): Promise<boolean> {
  const desc = await describeSession(sessionName)
  if (desc.state !== 'ended') return false
  console.error(formatEndedHeader(sessionName, desc))
  return true
}

/**
 * Handle turn command - show a specific turn from a session
 */
async function handleTurn(args: string[]): Promise<void> {
  if (args.includes('--help') || args.includes('-h')) {
    printTurnHelp()
    return
  }

  if (args.length < 2) {
    console.error('Error: Missing session name or turn number')
    console.log(`Usage: ${CLI_NAME} turn <session> <number>`)
    console.log('  number: positive = from start, negative = from end (-1 = last)')
    process.exit(1)
  }

  const sessionName = args[0]
  const turnNumber = parseInt(args[1], 10)

  if (isNaN(turnNumber) || turnNumber === 0) {
    console.error(`Error: Invalid turn number: ${args[1]}`)
    console.log('Turn number must be a non-zero integer')
    process.exit(1)
  }

  const cpTurns = copilotTurnsOf(sessionName)
  if (cpTurns) {
    const turn = selectTurn(cpTurns, turnNumber)
    if (!turn) {
      console.error(`Error: Turn ${turnNumber} not found (session has ${cpTurns.length} turns)`)
      if (cpTurns.length === 0) await exitIfEndedWithoutTurns(sessionName)
      process.exit(1)
    }
    printTurn(turn, await announceIfEnded(sessionName))
    return
  }

  if (!turnSessionExists(sessionName)) {
    console.error(`Error: Session '${sessionName}' not found`)
    process.exit(1)
  }

  const turn = await getTurn(sessionName, turnNumber)

  if (!turn) {
    const total = getTurnCount(sessionName)
    console.error(`Error: Turn ${turnNumber} not found (session has ${total} turns)`)
    if (total === 0) await exitIfEndedWithoutTurns(sessionName)
    process.exit(1)
  }

  printTurn(turn, await announceIfEnded(sessionName))
}

/**
 * Handle turns command - show multiple turns from a session
 */
async function handleTurns(args: string[]): Promise<void> {
  if (args.includes('--help') || args.includes('-h')) {
    printTurnsHelp()
    return
  }

  if (args.length < 1) {
    console.error('Error: Missing session name')
    console.log(`Usage: ${CLI_NAME} turns <session> [-n count] [range]`)
    process.exit(1)
  }

  const sessionName = args[0]
  let lastN: number | undefined
  let from: number | undefined
  let to: number | undefined

  // Parse options
  for (let i = 1; i < args.length; i++) {
    const arg = args[i]

    if (arg === '-n' || arg === '--last') {
      const nextArg = args[i + 1]
      if (!nextArg || nextArg.startsWith('-')) {
        console.error('Error: -n requires a number')
        process.exit(1)
      }
      lastN = parseInt(nextArg, 10)
      if (isNaN(lastN) || lastN <= 0) {
        console.error(`Error: Invalid count: ${nextArg}`)
        process.exit(1)
      }
      i++
    } else if (arg.includes('-') && !arg.startsWith('-')) {
      // Range format: 2-5
      const parts = arg.split('-')
      if (parts.length === 2) {
        from = parseInt(parts[0], 10)
        to = parseInt(parts[1], 10)
        if (isNaN(from) || isNaN(to)) {
          console.error(`Error: Invalid range: ${arg}`)
          process.exit(1)
        }
      }
    }
  }

  const cpTurns = copilotTurnsOf(sessionName)
  if (!cpTurns && !turnSessionExists(sessionName)) {
    console.error(`Error: Session '${sessionName}' not found`)
    process.exit(1)
  }

  const total = cpTurns ? cpTurns.length : getTurnCount(sessionName)
  if (total === 0) {
    console.log('No turns found in session')
    await exitIfEndedWithoutTurns(sessionName)
    return
  }

  let turns: TurnView[]
  if (cpTurns) {
    turns = lastN !== undefined
      ? selectTurns(cpTurns, { last: lastN })
      : from !== undefined && to !== undefined
        ? selectTurns(cpTurns, { from, to })
        : selectTurns(cpTurns, { last: 3 })
  } else if (lastN !== undefined) {
    turns = await getTurns(sessionName, { last: lastN })
  } else if (from !== undefined && to !== undefined) {
    turns = await getTurns(sessionName, { from, to })
  } else {
    // Default: last 3 turns
    turns = await getTurns(sessionName, { last: 3 })
  }

  const ended = await announceIfEnded(sessionName)
  console.log(`Session: ${sessionName} (${total} turns total)\n`)

  for (const turn of turns) {
    printTurn(turn, ended)
    console.log()
  }
}

/** Fields printTurn needs — satisfied by both loggable-turn turns and copilot turns. */
type TurnView = {
  number: number
  userMessage: string
  assistantMessage: string
  timestamp: string
  isLive?: boolean
}

/** Copilot sessions: turns from events.jsonl (latest run); undefined for other CLIs. */
function copilotTurnsOf(sessionName: string): ReturnType<typeof copilotTurns> | undefined {
  const events = findCopilotEvents(sessionName, 1)
  return events ? copilotTurns(readCopilotEvents(events)) : undefined
}

/**
 * Print a single turn
 */
function printTurn(turn: TurnView | null | undefined, ended = false): void {
  if (!turn) return

  const liveTag = turn.isLive && !ended ? ' [LIVE]' : ''
  console.log(`=== Turn ${turn.number}${liveTag} ===`)
  console.log(`Timestamp: ${turn.timestamp}`)
  console.log()
  console.log('User:')
  console.log(turn.userMessage)
  console.log()
  console.log('Assistant:')
  console.log(turn.assistantMessage || (ended ? '(no response — session ended)' : '(no response yet)'))
}

/**
 * Print turn command help
 */
function printTurnHelp(): void {
  console.log(`
Usage: ${CLI_NAME} turn <session> <number>

Show a specific conversation turn from a session.

Arguments:
  session     Session name
  number      Turn number (positive = from start, negative = from end)

Examples:
  ${CLI_NAME} turn my-task 1     # First turn
  ${CLI_NAME} turn my-task 5     # Fifth turn
  ${CLI_NAME} turn my-task -1    # Last turn
  ${CLI_NAME} turn my-task -2    # Second to last turn
`)
}

/**
 * Print turns command help
 */
function printTurnsHelp(): void {
  console.log(`
Usage: ${CLI_NAME} turns <session> [options]

Show multiple conversation turns from a session.

Arguments:
  session             Session name

Options:
  -n, --last <count>  Show last N turns (default: 3)
  <from>-<to>         Show turns in range (e.g., 2-5)
  -h, --help          Show this help

Examples:
  ${CLI_NAME} turns my-task          # Last 3 turns (default)
  ${CLI_NAME} turns my-task -n 5     # Last 5 turns
  ${CLI_NAME} turns my-task 2-5      # Turns 2 through 5
  ${CLI_NAME} turns my-task 1-3      # First 3 turns
`)
}

/**
 * Print help message
 */
function printHelp(): void {
  const packageJson = require('../package.json')
  console.log(`
Loggable Session v${packageJson.version} - Auto-logging AI CLI sessions

Commands:
  ${CLI_NAME} start [name] [options]           Start a new session (attaches by default)
    Options:
      --detach, -d                            Start in background
      --cli <type>                            CLI type: claude (default), cursor, codex, gemini
      --claude-session-id <uuid>              Specify Claude Code session ID (UUID)
  ${CLI_NAME} list [options]                   List all sessions
    Options:
      --json, -j                              Output in JSON format
      --help, -h                              Show help for this command
  ${CLI_NAME} show <session-name>              Show logs for a session
  ${CLI_NAME} tail <session> [-n lines]        Scrollback N + visible screen (ended → last log lines, rc=3)
  ${CLI_NAME} screen <session> [options]       Raw current screen (= smon prompt; --visible/--ansi/--join)
  ${CLI_NAME} turn <session> <n>               Show specific turn (n: 1=first, -1=last)
  ${CLI_NAME} turns <session> [-n count]       Show multiple turns (default: last 3)
  ${CLI_NAME} attach <name>                    Attach to detached session
  ${CLI_NAME} stop <name>                      Stop a session
  ${CLI_NAME} delete <name>                    Delete a session (stop + remove logs)
  ${CLI_NAME} rename <old-name> <new-name>     Rename a session
  ${CLI_NAME} info                             Show app info
  ${CLI_NAME} config [show|set|reset]          Manage configuration
  ${CLI_NAME} init                             Initialize app directory
  ${CLI_NAME} examples                         Show usage examples
  ${CLI_NAME} help                             Show this help
  ${CLI_NAME} --version, -v                    Show version

For detailed usage examples, run: ${CLI_NAME} examples
`)
}

/**
 * Print examples
 */
function printExamples(): void {
  console.log(`
Usage Examples
==============

Starting Sessions:
  ${CLI_NAME} start                        # Start and enter (random name, Claude)
  ${CLI_NAME} start my-task                # Start and enter with custom name (Claude)
  ${CLI_NAME} start --detach               # Start in background (random name, Claude)
  ${CLI_NAME} start my-task --detach       # Start in background (custom name, Claude)

Using Different CLIs:
  ${CLI_NAME} start my-task --cli claude   # Use Claude Code (default)
  ${CLI_NAME} start my-task --cli cursor   # Use Cursor Agent
  ${CLI_NAME} start my-task --cli codex    # Use OpenAI Codex
  ${CLI_NAME} start my-task --cli gemini   # Use Gemini CLI
  ${CLI_NAME} start --cli cursor --detach  # Start in background

Using Specific Claude Session ID:
  ${CLI_NAME} start my-task --claude-session-id abc-123-xyz
                                          # Start with specific UUID for tracking

Managing Sessions:
  ${CLI_NAME} list                         # List all sessions (text format)
  ${CLI_NAME} list --json                  # List sessions in JSON format
  ${CLI_NAME} attach my-task               # Re-attach to session (after Ctrl+B D)
  ${CLI_NAME} stop my-task                 # Stop session
  ${CLI_NAME} rename old-module new-module # Rename session (updates tmux session too)

Viewing Logs:
  ${CLI_NAME} show my-task                 # Show all logs for my-task
  ${CLI_NAME} screen my-task               # Current screen (approval boxes included)
  ${CLI_NAME} tail my-task -n 200          # 200 scrollback lines + visible screen

Configuration:
  ${CLI_NAME} config                       # Show current configuration
  ${CLI_NAME} config set interval 200      # Set update interval to 200ms (default: 200ms)
  ${CLI_NAME} config set interval 100      # Ultra-responsive (higher CPU)
  ${CLI_NAME} config set interval 500      # Battery-friendly (lower CPU)
  ${CLI_NAME} config reset                 # Reset configuration to defaults

Session Structure:
  Each session creates: ~/.ist/logs/<session-name>/
  Inside: timestamp.txt (log)
  Multiple logs can exist for the same session name

Tmux Shortcuts (when attached):
  Mouse wheel           Scroll up/down (enabled automatically)
  Ctrl+B [              Enter copy mode (arrows/PgUp/PgDn, 'q' to exit)
  Ctrl+B D              Detach from session (keeps running)
  Ctrl+D or exit        Exit session (stops logging)

For more information, see README.md
`)
}

// Export main for programmatic usage
export { main }

// Run CLI when executed directly (not when imported as module)
if (require.main === module) {
  main().catch(error => {
    console.error('Fatal error:', error)
    process.exit(1)
  })
}
