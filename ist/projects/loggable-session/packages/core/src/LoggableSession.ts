import * as fs from 'fs'
import * as path from 'path'
import { ActiveSession, Profile, SessionListItem, SessionMetadata, CliType, getCliSessionId } from './types'
import { AdapterRegistry } from './adapter-shim'
import {
  createTimestamp,
  getISOTimestamp,
  tmuxSessionExists
} from './utils'
import { applySessionDisplay, getProcessTitle } from '@ist/terminal-display'
import { getProcessorType } from './config'
import { ProcessorFactory } from './processors/ProcessorFactory'
import { ILogProcessor } from './processors/ILogProcessor'
import { ISessionRegistry } from './registry/ISessionRegistry'
import { FileSystemRegistry } from './registry/FileSystemRegistry'
import { ProfileWithProperties } from './registry/profileFrontmatter'
import { getBackend, getV1Backend, startupIO } from './terminal-backend-bridge'
import { processStartupPrompts } from '@ist/cli-startup'
import { surfaceSetLabelSafe, annotateWithSurfaceLabels } from './session-surface-bridge'
import { buildSessionCreateInput, resolveSessionSize, SessionPlacement } from './session-launch'
import { resolveWin32Command } from './win32-command'
import { ensureAdapterLaunchFiles, releaseAdapterTempFiles } from './launch-files'
import type { IAICliAdapter } from './adapter-shim'
import { checkCliPreflight, cliPreflightErrorMessage } from './cli-preflight'
import { captureIdentity } from './process-identity'

// Optional hooks module - loaded dynamically at runtime
let hooksModule: {
  runOnStart: (context: HookContext, options?: { quiet?: boolean }) => Promise<unknown>;
  runOnStop: (context: HookContext, options?: { quiet?: boolean }) => Promise<unknown>;
  hasHooksConfig: () => boolean;
} | null = null;

interface HookContext {
  sessionName: string;
  logDir: string;
  logFile?: string;
  startTime?: string;
  endTime?: string;
  workingDir?: string;
  profile?: string;
}

// Try to load hooks module
try {
  hooksModule = require('@ist/logsession-hooks');
} catch {
  // logsession-hooks not installed - hooks disabled
}


export class LoggableSession {
  private name: string
  private logDir: string
  private tmuxSessionName: string
  private processor: ILogProcessor | null = null
  private registry: ISessionRegistry
  private cleanupHandlers: (() => void)[] = []

  constructor(name: string, registry?: ISessionRegistry) {
    this.name = name
    this.registry = registry || new FileSystemRegistry()
    this.tmuxSessionName = `${this.registry.getTmuxPrefix()}-${name}`
    this.logDir = ''
  }

  /**
   * Build the CLI invocation as a CLEAN argv via the adapter (T-b2).
   *
   * Replaces buildCommand() (a bash shell STRING with `'…'`+escapeForShell wrapping) + the
   * exec-script indirection. buildArgs() returns the semantic argv the CLI actually receives —
   * raw, unquoted, unsplit — so the launcher can escape it exactly once (Linux) or spawn it
   * directly (win32). This closes the adapter shell-injection hole and fixes robustness bugs
   * (spaces/`$`/quotes in values, path traversal).
   */
  private buildArgv(cliType: CliType, claudeSessionId: string, profile?: Profile): string[] {
    // Error centralization (Q5): AdapterRegistry.get() throws a rich,
    // diagnostics-embedded error (registeredTypes, coreVersion, coreModulePath,
    // singletonActive, duplicatesDetected) when the CLI type is unregistered.
    const adapter = AdapterRegistry.get(cliType)
    if (!adapter.buildArgs) {
      throw new Error(`Adapter '${cliType}' does not implement buildArgs(). Update @ist/adapters-${cliType}.`)
    }
    return adapter.buildArgs({
      sessionId: claudeSessionId,
      profile,
      sessionName: this.name,
    })
  }

  /**
   * Session env values (chook hooks + CLI type). Used by the win32 create-time path
   * (ConPTY has no live set-environment — PLAN R6); the Linux path applies these live via
   * tmux set-environment (setupChookEnvironment + IST_CLI_TYPE) to keep the golden byte order.
   */
  private collectSessionEnv(
    cliType: CliType,
    _profile?: Profile,
    envVars?: Record<string, string>,
  ): Record<string, string> {
    // win32 create-time env (called only from launchTmuxSession's win32 branch). chook is a
    // POSIX/bash hook system → skipped on Windows (owner decision), which also removes the
    // process.env.HOME (undefined on win32) and `:` PATH-separator assumptions. Only the CLI-type
    // marker (for detector-agent) is injected at create time (ConPTY has no live set-env, R6).
    // envVars = mechanism-A user injection (already hygiene-filtered upstream). IST_CLI_TYPE is
    // spread LAST so the ist marker always wins over any user value (parity with the Linux path,
    // where IST_CLI_TYPE is applied post-create and thus authoritative for child processes).
    return { ...(envVars ?? {}), IST_CLI_TYPE: cliType }
  }

  /**
   * Create the session for a clean argv and apply session options + env. OS-branched (T-b2):
   *   Linux : escaped-argv `new-session` via the backend (injection-safe, see shell-escape),
   *           then byte-identical set-option ×2 + live set-environment (chook + IST_CLI_TYPE).
   *   win32 : ConPTY supervisor spawns the argv directly with create-time env; tmux-only
   *           set-option is skipped (Unsupported gate). command[0] .cmd/PATHEXT resolution is
   *           the Windows devkit E2E's responsibility.
   *
   * The retired exec-script's auto-terminate semantics are preserved: tmux runs the command as
   * the pane root (exit → session closes); ConPTY spawns the CLI as the pty root (exit → onExit).
   */
  private async launchTmuxSession(argv: string[], cliType: CliType, launchId: string, profile?: Profile, logFile?: string, envVars?: Record<string, string>, placement?: SessionPlacement): Promise<void> {
    const backend = await getBackend()
    const target = { session: this.tmuxSessionName }
    // Capability-gated (D10: no OS branch here). A backend with LIVE set-environment (tmux) gets
    // only the mechanism-A user env at create time (`new-session -e KEY=VAL`) and the chook +
    // IST_CLI_TYPE env applied live after create (golden byte order; IST_CLI_TYPE post-create
    // authoritatively wins for child processes). A create-time-only backend (ConPTY, R6) gets the
    // whole session env at create time.
    const liveEnv = backend.supportsFeature('set-environment')
    // buildSessionCreateInput shapes the input for the platform's backend: Linux → escaped-argv
    // command string; win32 → argv split + B3 command resolution (where.exe, `cmd.exe /c` for
    // batch shims) + W1(b) server-side log tee target (`logFile`, ignored by tmux).
    const input = buildSessionCreateInput(argv, {
      env: liveEnv ? envVars : this.collectSessionEnv(cliType, profile, envVars),
      resolveWin32Command,
      logFile,
      cwd: placement?.cwd,
      cols: placement?.cols,
      rows: placement?.rows,
    })
    // C8: the adapter's launch files exist before the CLI starts. A failure here is a launch
    // failure (released inside, nothing created). A failed create releases them too — the
    // session never ran. They are NOT released after a successful spawn (the CLI may read them).
    const adapter = AdapterRegistry.tryGet(cliType) as IAICliAdapter | undefined
    await ensureAdapterLaunchFiles(adapter, launchId)
    try {
      // Display title (CLI badge + session name, terminal-display SSOT). ConPTY forces it as the
      // tab's OSC-0 title; tmux ignores it (set-titles owns the tab title). Always passed.
      await backend.createSession(this.tmuxSessionName, { ...input, title: getProcessTitle(this.name, cliType) })
    } catch (err) {
      await releaseAdapterTempFiles(adapter, launchId)
      throw err
    }
    if (backend.supportsFeature('set-option')) {
      await backend.setOption!(target, 'mouse', 'on')
      await backend.setOption!(target, 'history-limit', '50000')
    }
    if (liveEnv) {
      await this.setupChookEnvironment(profile)
      await backend.setEnvironment!(target, { IST_CLI_TYPE: cliType })
    }
    // Session-surface (ISessionSurface DIP): make the session name visible in the IDE terminal tab.
    // GUARDED + fire-and-forget + non-fatal; a strict no-op with no channel injected (default), so
    // Linux/non-VSCode behavior is byte-identical (golden-locked commands above are unchanged).
    void surfaceSetLabelSafe(this.name)
  }


  // Rate limiting: track last start attempt per session
  private static lastStartAttempt: Map<string, number> = new Map()
  private static readonly RATE_LIMIT_MS = 5000 // 5 seconds

  /**
   * Start a new loggable session
   */
  async start(options: {
    detach?: boolean
    /** CLI session id to resume/assign (CLI-neutral name). */
    cliSessionId?: string
    /** @deprecated use cliSessionId (kept for compatibility). */
    claudeSessionId?: string
    profile?: ProfileWithProperties
    cliType?: CliType
    envVars?: Record<string, string>
    /** Session working directory (C2). Default: process.cwd(). Always passed to the backend. */
    cwd?: string
    /** Initial terminal columns (C4). Default: caller terminal width (TTY), else backend default. */
    cols?: number
    /** Initial terminal rows (C4). Default: caller terminal height (TTY), else backend default. */
    rows?: number
  } = {}): Promise<void> {
    // Resolve placement up front so an invalid cols/rows fails before any side effect.
    const placement: SessionPlacement = { cwd: options.cwd ?? process.cwd(), ...resolveSessionSize(options) }

    // Preflight check: the terminal backend must be usable (tmux: `which tmux`; ConPTY: the
    // supervisor engine loads/connects). Backend-delegated — no OS branch (tmux-dip, D10).
    const preflightBackend = await getBackend()
    if (!(await preflightBackend.isAvailable())) {
      // The install hints are tmux-specific; the Linux message is unchanged (gate 5).
      throw new Error(
        preflightBackend.type === 'tmux'
          ? 'tmux is not installed. It is required to run sessions.\n' +
            'Install it with:\n' +
            '  macOS:  brew install tmux\n' +
            '  Ubuntu: sudo apt install tmux\n' +
            '  Fedora: sudo dnf install tmux'
          : `${preflightBackend.displayName} is not available. It is required to run sessions.`
      )
    }

    // Preflight check: verify the CLI binary is on PATH — in-process lookup (find-executable:
    // PATH + PATHEXT, no `which`/`where` exec, no OS branch).
    const preflightCliType: CliType = options.cliType || 'claude'
    const preflightAdapter = AdapterRegistry.tryGet(preflightCliType)
    if (preflightAdapter) {
      // Order: adapter resolveLaunchPrefix?.()[0] → resolveExecutable?.() → command (e.g. agy on
      // Windows resolves to an absolute exe path that is not on PATH). See cli-preflight.ts.
      const preflight = checkCliPreflight(preflightAdapter)
      if (!preflight.ok) {
        throw new Error(cliPreflightErrorMessage(preflight, preflightCliType))
      }
    }

    // Rate limiting: reject if same session was attempted within 5 seconds
    const now = Date.now()
    const lastAttempt = LoggableSession.lastStartAttempt.get(this.name)
    if (lastAttempt && (now - lastAttempt) < LoggableSession.RATE_LIMIT_MS) {
      throw new Error(`Session '${this.name}' start rate limited. Please wait ${Math.ceil((LoggableSession.RATE_LIMIT_MS - (now - lastAttempt)) / 1000)} seconds.`)
    }
    LoggableSession.lastStartAttempt.set(this.name, now)

    // Ensure app directory exists
    this.registry.initAppDir()

    // DEFENSE 1: Always check tmux session directly (regardless of activeSession)
    const tmuxAlreadyExists = await tmuxSessionExists(this.tmuxSessionName)
    if (tmuxAlreadyExists) {
      throw new Error(`Terminal session '${this.tmuxSessionName}' already exists. Use 'ilogsession attach ${this.name}' instead.`)
    }

    // Check if session already exists in registry
    const existing = this.registry.loadActiveSession(this.name)
    if (existing) {
      const exists = await tmuxSessionExists(existing.tmux_session)
      if (exists) {
        throw new Error(`Session '${this.name}' already running`)
      }
      // Clean up stale session
      this.registry.removeActiveSession(this.name)
    }

    // Create log directory (session-name-based)
    this.logDir = path.join(this.registry.getLogsDir(), this.name)
    fs.mkdirSync(this.logDir, { recursive: true })

    // Create timestamp-based log file (no .raw file needed with capture-pane)
    const timestamp = createTimestamp()
    const txtFile = path.join(this.logDir, `${timestamp}.txt`)

    // Get CLI type (default to 'claude')
    const cliType: CliType = options.cliType || 'claude'

    // Generate or use provided session ID
    let sessionId: string
    const requestedSessionId = options.cliSessionId ?? options.claudeSessionId
    if (requestedSessionId) {
      sessionId = requestedSessionId
    } else {
      // Error centralization (Q5): get() throws the rich, diagnostics-embedded
      // error when the CLI type is unregistered (see buildArgv above).
      const adapter = AdapterRegistry.get(cliType)
      // generateSessionId is optional - fall back to crypto.randomUUID()
      sessionId = adapter.generateSessionId
        ? await adapter.generateSessionId()
        : crypto.randomUUID()
    }

    // Build the clean argv (T-b2: replaces buildCommand + exec-script; injection-safe).
    const argv = this.buildArgv(cliType, sessionId, options.profile)

    if (options.detach) {
      // Create session (OS-branched) + apply options/env. Linux emits escaped-argv new-session.
      // txtFile → win32 supervisor server-side log tee (W1(b)); Linux ignores it (logs via pipe-pane).
      await this.launchTmuxSession(argv, cliType, sessionId, options.profile, txtFile, options.envVars, placement)

      // Apply display settings via @ist/terminal-display. The OSC-0 terminal title (session name,
      // e.g. `✽ <name>`) is CROSS-PLATFORM — VS Code's terminal list and Windows Terminal both read
      // it from the pty output stream — so it runs on EVERY OS (fixes the win32 "shows node" label).
      // Only the tmux-only surfaces (status line + window rename) are POSIX: pass tmuxSession
      // only when the backend supports set-option (tmux), else just the OSC title. Linux UNCHANGED
      // (tmuxSession still provided → same tmux rename + status + OSC as before).
      // Status bar identity: profile name + the profile's `sessionRole` (role SSOT), verbatim.
      await applySessionDisplay({
        sessionName: this.name,
        cliType,
        tmuxSession: (await getBackend()).supportsFeature('set-option') ? this.tmuxSessionName : undefined,
        profile: options.profile?.name,
        role: options.profile?.sessionRole
      })

      // Start background processor and get PID
      const processorPid = this.startBackgroundProcessor(txtFile)

      // Save active session info
      const activeSession: ActiveSession = {
        tmux_session: this.tmuxSessionName,
        log_dir: this.logDir,
        started_at: getISOTimestamp(),
        current_log_file: `${timestamp}.txt`,
        current_timestamp: timestamp,
        processor_pid: processorPid > 0 ? processorPid : undefined,
        processor_identity: processorPid > 0 ? captureIdentity(processorPid) : undefined,
        profile: options.profile?.name,
        cliType: cliType,
        launch_session_id: sessionId
      }
      this.registry.saveActiveSession(this.name, activeSession)

      this.recordSessionMetadata(timestamp, sessionId, options.profile?.name)

      console.log(`✅ Session started: ${this.name}`)
      console.log(`   Log dir: ${this.logDir}`)
      console.log(`   Tmux session: ${this.tmuxSessionName}`)
      if (options.profile) {
        console.log(`   Profile: ${options.profile.name}`)
      }
      console.log(`\nTo attach: ilogsession attach ${this.name}`)

      // Handle startup prompts (e.g., Codex update/trust) via @ist/cli-startup 0.3 over the
      // terminal backend — every OS (tmux / ConPTY). Non-fatal: a failure only warns.
      await this.runStartupPromptsSafe(cliType)

      // Run onStart hooks
      await this.runStartHooks(txtFile, options.profile?.name)
    } else {
      // Create tmux session and attach immediately
      console.log(`Starting session: ${this.name}`)
      console.log(`Log dir: ${this.logDir}`)
      if (options.profile) {
        console.log(`Profile: ${options.profile.name}`)
      }
      console.log()

      // Create session (OS-branched) + apply options/env. Linux emits escaped-argv new-session.
      await this.launchTmuxSession(argv, cliType, sessionId, options.profile, undefined, options.envVars, placement)

      // Apply display settings via @ist/terminal-display. The OSC-0 terminal title (session name,
      // e.g. `✽ <name>`) is CROSS-PLATFORM — VS Code's terminal list and Windows Terminal both read
      // it from the pty output stream — so it runs on EVERY OS (fixes the win32 "shows node" label).
      // Only the tmux-only surfaces (status line + window rename) are POSIX: pass tmuxSession
      // only when the backend supports set-option (tmux), else just the OSC title. Linux UNCHANGED
      // (tmuxSession still provided → same tmux rename + status + OSC as before).
      // Status bar identity: profile name + the profile's `sessionRole` (role SSOT), verbatim.
      await applySessionDisplay({
        sessionName: this.name,
        cliType,
        tmuxSession: (await getBackend()).supportsFeature('set-option') ? this.tmuxSessionName : undefined,
        profile: options.profile?.name,
        role: options.profile?.sessionRole
      })

      // Start background processor and get PID
      const processorPid = this.startBackgroundProcessor(txtFile)

      // Save active session info
      const activeSession: ActiveSession = {
        tmux_session: this.tmuxSessionName,
        log_dir: this.logDir,
        started_at: getISOTimestamp(),
        current_log_file: `${timestamp}.txt`,
        current_timestamp: timestamp,
        processor_pid: processorPid > 0 ? processorPid : undefined,
        processor_identity: processorPid > 0 ? captureIdentity(processorPid) : undefined,
        profile: options.profile?.name,
        cliType: cliType,
        launch_session_id: sessionId
      }
      this.registry.saveActiveSession(this.name, activeSession)

      this.recordSessionMetadata(timestamp, sessionId, options.profile?.name)

      // Handle startup prompts (e.g., Codex update/trust) via @ist/cli-startup 0.3 over the
      // terminal backend — every OS (tmux / ConPTY). Non-fatal: a failure only warns.
      await this.runStartupPromptsSafe(cliType)

      // Run onStart hooks
      await this.runStartHooks(txtFile, options.profile?.name)

      // Interactive attach — backend-delegated (SSOT; no OS-branch here). TmuxBackend spawns
      // `tmux attach` and resolves on exit; ConPtyBackend throws Unsupported('attach-interactive')
      // (win32 interactive attach is deferred to M4). The message surfaces clearly to the user.
      const backend = await getBackend()
      await backend.attachInteractive!({ session: this.tmuxSessionName }, { title: getProcessTitle(this.name, cliType) })

      // After the interactive session exits: if it terminated (not just detached), clean up.
      if (!(await tmuxSessionExists(this.tmuxSessionName))) {
        console.log('\n⚠️  Session terminated')
        await LoggableSession.releaseLaunchFiles(activeSession) // C8: the session has ended
        try {
          this.registry.removeActiveSession(this.name)
          console.log(`✅ Cleaned up session: ${this.name}`)
        } catch (error) {
          // Ignore cleanup errors
        }
      }
    }
  }

  /**
   * Append this run's log file to metadata.json (create it on first run).
   * The CLI session id is written under the CLI-neutral `cli_session_id` AND the legacy
   * `claude_session_id` alias (external readers — sync/turn/detector/token-stats — still read it).
   */
  private recordSessionMetadata(timestamp: string, sessionId: string, profileName?: string): void {
    const existingMetadata = this.registry.loadMetadata(this.logDir)
    const ids = { cli_session_id: sessionId, claude_session_id: sessionId }
    const newLogFile = { file: `${timestamp}.txt`, started_at: getISOTimestamp(), ...ids }

    const metadata: SessionMetadata = existingMetadata
      ? {
          ...existingMetadata,
          log_files: [...existingMetadata.log_files, newLogFile],
          ...ids, // latest
          profile_name: profileName ?? existingMetadata.profile_name
        }
      : {
          name: this.name,
          started_at: getISOTimestamp(),
          compacting_count: 0,
          log_files: [newLogFile],
          ...ids,
          profile_name: profileName
        }
    this.registry.saveMetadata(this.logDir, metadata)
  }

  /**
   * Setup chook environment variables for CLI hooks
   * Uses tmux set-environment so hooks only work within IST session
   * Errors are logged but don't fail session start (hooks are optional)
   */
  private async setupChookEnvironment(profile?: Profile): Promise<void> {
    try {
      const backend = await getBackend()
      const target = { session: this.tmuxSessionName }
      // One set-environment call per key, in the legacy order. Values are passed verbatim
      // (no shell): the legacy `"…"` shell quoting expanded `$VAR`/`$()`, the backend does not.
      const chookHome = path.join(process.env.HOME || '', '.chook')
      const chookBin = path.join(chookHome, 'bin')

      // Set CHOOK_HOME
      await backend.setEnvironment!(target, { CHOOK_HOME: chookHome })

      // Set CHOOK_SESSION to identify IST session
      await backend.setEnvironment!(target, { CHOOK_SESSION: this.name })

      // Set CHOOK_HOOKS from profile (comma-separated list)
      if (profile?.hooks && profile.hooks.length > 0) {
        const hooksStr = profile.hooks.join(',')
        await backend.setEnvironment!(target, { CHOOK_HOOKS: hooksStr })
      }

      // Prepend chook bin to PATH (for wrapper resolution)
      // Note: tmux set-environment with PATH requires special handling
      const currentPath = process.env.PATH || ''
      const newPath = `${chookBin}:${currentPath}`
      await backend.setEnvironment!(target, { PATH: newPath })
    } catch (error) {
      // Log warning but don't fail session start - hooks are optional
      console.warn(`⚠️  Failed to setup chook environment: ${error instanceof Error ? error.message : error}`)
    }
  }

  /** handleStartupPrompts, non-fatal: any failure is reported as a warning. */
  private async runStartupPromptsSafe(cliType: CliType): Promise<void> {
    try {
      await this.handleStartupPrompts(cliType)
    } catch (error) {
      console.warn(`[startup] Warning: ${error instanceof Error ? error.message : error}`)
    }
  }

  /**
   * Handle startup prompts for CLIs that have interactive startup
   * Uses DIP approach: gets handlers from adapter, processes via @ist/cli-startup
   */
  private async handleStartupPrompts(cliType: CliType): Promise<void> {
    // Get adapter and its startup handlers (DIP approach)
    const adapter = AdapterRegistry.tryGet(cliType)
    const handlers = adapter?.getStartupPromptHandlers?.() ?? []

    if (handlers.length === 0) {
      return
    }

    console.log(`[cli-startup] Found ${handlers.length} handlers for ${cliType}`)

    // @ist/cli-startup 0.3 runs no terminal command itself: screen reads and key input go through
    // terminal-backend v1 (tmux on Linux, ConPTY on Windows) via the injected io. Errors (e.g.
    // a ConPTY supervisor without input.keyNames) propagate to the caller, which warns (non-fatal).
    const backend = await getV1Backend()
    const result = await processStartupPrompts(this.tmuxSessionName, handlers, {
      io: startupIO(backend, this.tmuxSessionName),
      debug: true,
      maxAttempts: 10,
      checkInterval: 1500
    })

    if (result.handled) {
      console.log(`[cli-startup] Match: ${result.description}`)
    } else {
      console.log(`[cli-startup] No prompts detected after ${result.attempts} attempts`)
    }
  }

  /**
   * Run onStart hooks if configured
   */
  private async runStartHooks(logFile: string, profileName?: string): Promise<void> {
    if (!hooksModule || !hooksModule.hasHooksConfig()) {
      return
    }

    const context: HookContext = {
      sessionName: this.name,
      logDir: this.logDir,
      logFile,
      startTime: getISOTimestamp(),
      workingDir: process.cwd(),
      profile: profileName,
    }

    try {
      await hooksModule.runOnStart(context, { quiet: false })
    } catch (error) {
      console.error('⚠️  Hook error:', error instanceof Error ? error.message : error)
    }
  }

  /**
   * Run onStop hooks if configured
   */
  private async runStopHooks(activeSession: ActiveSession): Promise<void> {
    if (!hooksModule || !hooksModule.hasHooksConfig()) {
      return
    }

    const logFile = activeSession.current_log_file
      ? path.join(activeSession.log_dir, activeSession.current_log_file)
      : undefined

    const context: HookContext = {
      sessionName: this.name,
      logDir: activeSession.log_dir,
      logFile,
      startTime: activeSession.started_at,
      endTime: getISOTimestamp(),
      workingDir: process.cwd(),
      profile: activeSession.profile,
    }

    try {
      await hooksModule.runOnStop(context, { quiet: false })
    } catch (error) {
      console.error('⚠️  Hook error:', error instanceof Error ? error.message : error)
    }
  }

  /**
   * Start background processor using configured strategy
   * @returns The process ID of the spawned processor (or 0 if not applicable)
   */
  private startBackgroundProcessor(txtFile: string): number {
    // Get processor type from config
    const processorType = getProcessorType()

    // Create processor using factory
    this.processor = ProcessorFactory.create(processorType)

    // Start the processor and get PID
    const pid = this.processor.start(txtFile, this.tmuxSessionName)
    return pid
  }

  /**
   * C8: after a session has ENDED, let its adapter remove the launch files of that launch
   * (key = the buildArgs sessionId saved as `launch_session_id`). Best-effort, never throws.
   */
  private static async releaseLaunchFiles(activeSession: ActiveSession): Promise<void> {
    if (!activeSession.launch_session_id) return
    const adapter = AdapterRegistry.tryGet(activeSession.cliType ?? 'claude') as IAICliAdapter | undefined
    await releaseAdapterTempFiles(adapter, activeSession.launch_session_id)
  }

  /**
   * Stop a running session
   */
  async stop(): Promise<void> {
    const activeSession = this.registry.loadActiveSession(this.name)
    if (!activeSession) {
      throw new Error(`Session '${this.name}' not found`)
    }

    // Run all cleanup handlers
    this.cleanupHandlers.forEach(handler => {
      try {
        handler()
      } catch (err) {
        // Ignore cleanup errors
      }
    })
    this.cleanupHandlers = []

    // Stop processor if we have one
    if (this.processor) {
      this.processor.stop(activeSession.tmux_session)
    }

    // Kill session — backend-delegated. Linux TmuxBackend emits the byte-identical
    // `tmux kill-session -t <name>`; win32 ConPtyBackend kills the pty via taskkill tree.
    const exists = await tmuxSessionExists(activeSession.tmux_session)
    if (exists) {
      const backend = await getBackend()
      await backend.killSession({ session: activeSession.tmux_session })
    }

    // C8: the session has ended → the adapter may remove its launch files.
    await LoggableSession.releaseLaunchFiles(activeSession)

    // Remove active session metadata
    this.registry.removeActiveSession(this.name)

    // Run onStop hooks
    await this.runStopHooks(activeSession)

    console.log(`✅ Session stopped: ${this.name}`)
  }

  /**
   * Delete a session (remove log directory)
   */
  async delete(): Promise<void> {
    // Calculate log directory path
    const logDir = path.join(this.registry.getLogsDir(), this.name)

    // Remove log directory
    if (fs.existsSync(logDir)) {
      fs.rmSync(logDir, { recursive: true, force: true })
    }
  }

  /**
   * Attach to a running session
   */
  async attach(): Promise<void> {
    const activeSession = this.registry.loadActiveSession(this.name)
    if (!activeSession) {
      throw new Error(`Session '${this.name}' not active`)
    }

    const exists = await tmuxSessionExists(activeSession.tmux_session)
    if (!exists) {
      throw new Error(`Terminal session '${activeSession.tmux_session}' not found`)
    }

    console.log(`Attaching to ${this.name}...`)

    // Interactive attach — backend-delegated (SSOT; no OS-branch). TmuxBackend spawns
    // `tmux attach` and resolves on exit; ConPtyBackend throws Unsupported('attach-interactive').
    const backend = await getBackend()
    await backend.attachInteractive!(
      { session: activeSession.tmux_session },
      { title: getProcessTitle(this.name, activeSession.cliType ?? 'claude') },
    )

    // After the interactive session exits: if it terminated (not just detached), clean up.
    if (!(await tmuxSessionExists(activeSession.tmux_session))) {
      console.log('\n⚠️  Session terminated')
      await LoggableSession.releaseLaunchFiles(activeSession)
      try {
        this.registry.removeActiveSession(this.name)
        console.log(`✅ Cleaned up session: ${this.name}`)
      } catch (error) {
        // Ignore cleanup errors
      }
    }
  }

  /**
   * List all sessions
   */
  static async listSessions(registry?: ISessionRegistry): Promise<SessionListItem[]> {
    const reg = registry || new FileSystemRegistry()
    reg.initAppDir()

    const logsDir = reg.getLogsDir()
    const sessionsDir = reg.getSessionsDir()

    const items: SessionListItem[] = []

    // Get all session directories (session-name-based)
    const dirs = fs.readdirSync(logsDir)
      .filter(d => fs.statSync(path.join(logsDir, d)).isDirectory())
      .sort()

    for (const sessionName of dirs) {
      const sessionPath = path.join(logsDir, sessionName)

      // Get all .txt files (clean logs) in this session
      const txtFiles = fs.readdirSync(sessionPath)
        .filter(f => f.endsWith('.txt'))
        .sort()
        .reverse() // Most recent first

      if (txtFiles.length === 0) continue

      // Check if active and verify tmux session exists
      const activeSessionFile = path.join(sessionsDir, `${sessionName}.json`)
      let isActive = false
      let cliType: CliType | undefined

      if (fs.existsSync(activeSessionFile)) {
        // Load active session and verify tmux session actually exists
        const activeSession = reg.loadActiveSession(sessionName)
        if (activeSession) {
          cliType = activeSession.cliType
          const tmuxExists = await tmuxSessionExists(activeSession.tmux_session)
          if (tmuxExists) {
            isActive = true
          } else {
            // Stale session detected (it ended, e.g. the CLI exited) - clean it up automatically
            // (silent to avoid console spam). C8: release the adapter's launch files first.
            await LoggableSession.releaseLaunchFiles(activeSession)
            reg.removeActiveSession(sessionName, { silent: true })
          }
        }
      }

      // Get most recent timestamp from filenames
      const mostRecentLog = txtFiles[0]
      const timestamp = mostRecentLog.replace('.txt', '')

      // Load metadata to get profile
      const metadata = reg.loadMetadata(sessionPath)

      items.push({
        name: sessionName,
        timestamp,
        duration: undefined, // No longer tracking duration
        log_count: txtFiles.length,
        active: isActive,
        path: sessionPath,
        profile: metadata?.profile_name,
        cliType
      })
    }

    // Session-surface (optional, guarded): flag which sessions are visible in the IDE panel.
    // No-op without an injected channel (default) → return shape unchanged for Linux/non-VSCode.
    await annotateWithSurfaceLabels(items)

    return items
  }

  /**
   * Show session files (logs)
   */
  static showLogs(sessionName: string, registry?: ISessionRegistry): void {
    const reg = registry || new FileSystemRegistry()
    reg.initAppDir()

    const logsDir = reg.getLogsDir()
    const sessionPath = path.join(logsDir, sessionName)

    if (!fs.existsSync(sessionPath)) {
      throw new Error(`Session '${sessionName}' not found`)
    }

    // Get all .txt files in the session directory
    const txtFiles = fs.readdirSync(sessionPath)
      .filter(f => f.endsWith('.txt'))
      .sort()
      .reverse() // Most recent first

    if (txtFiles.length === 0) {
      console.log(`No files found in session '${sessionName}'`)
      return
    }

    console.log(`\nSession: ${sessionName}`)
    console.log('='.repeat(50))
    console.log()

    // Load metadata to get Claude session IDs
    const metadata = reg.loadMetadata(sessionPath)

    for (const file of txtFiles) {
      const timestamp = file.replace('.txt', '')
      const logPath = path.join(sessionPath, file)
      const size = (fs.statSync(logPath).size / 1024).toFixed(1)

      console.log(`📅 ${timestamp}`)
      console.log(`   📄 Log:     ${file} (${size}KB)`)
      console.log(`              ${logPath}`)

      // Show Claude session ID if available (per log file)
      const logInfo = metadata?.log_files?.find(lf => lf.file === file)
      // Per-log id first, then the session-level id (backwards compatibility); each reads the
      // CLI-neutral field with the legacy claude_session_id fallback.
      const cliSessionId = getCliSessionId(logInfo) ?? getCliSessionId(metadata)
      if (cliSessionId) {
        console.log(`   🔑 Session: ${cliSessionId}`)
      }

      console.log()
    }

    console.log('To view:')
    console.log(`  code ${sessionPath}/<filename>`)
    console.log(`  cat ${sessionPath}/<filename>`)
  }

  /**
   * Get app info
   */
  static getInfo(registry?: ISessionRegistry): void {
    const reg = registry || new FileSystemRegistry()
    reg.initAppDir()

    const logsDir = reg.getLogsDir()
    const sessionsDir = reg.getSessionsDir()

    const activeSessions = fs.readdirSync(sessionsDir)
      .filter(f => f.endsWith('.json'))

    console.log('Loggable Session Info')
    console.log('=====================\n')
    console.log(`App dir:   ${path.dirname(logsDir)}`)
    console.log(`Logs dir:  ${logsDir}`)
    console.log(`Active sessions: ${activeSessions.length}`)
  }

  /**
   * Rename a session
   */
  static async rename(oldName: string, newName: string, registry?: ISessionRegistry): Promise<void> {
    const reg = registry || new FileSystemRegistry()
    reg.initAppDir()

    const logsDir = reg.getLogsDir()
    const oldLogDir = path.join(logsDir, oldName)
    const newLogDir = path.join(logsDir, newName)

    // Check if old session exists
    if (!fs.existsSync(oldLogDir)) {
      throw new Error(`Session '${oldName}' not found`)
    }

    // Check if new name already exists
    if (fs.existsSync(newLogDir)) {
      throw new Error(`Session '${newName}' already exists`)
    }

    // Check if session is active
    const activeSession = reg.loadActiveSession(oldName)
    const isActive = activeSession !== null

    // If active, rename tmux session first
    if (isActive && activeSession) {
      const oldTmuxName = activeSession.tmux_session
      const newTmuxName = `${reg.getTmuxPrefix()}-${newName}`

      // Check if tmux session exists
      const tmuxExists = await tmuxSessionExists(oldTmuxName)
      if (tmuxExists) {
        // Rename the live session via the backend (tmux: `rename-session -t OLD NEW`, bare
        // targets; ConPTY: supervisor registry-key rename).
        const backend = await getBackend()
        // residual②: retarget the server-side log tee to the new log path (the log dir is renamed
        // below); else post-rename output would be lost to the old (gone) dir. tmux ignores it.
        const newLogFile = activeSession.current_log_file
          ? path.join(newLogDir, activeSession.current_log_file)
          : undefined
        // Title follows the NEW name (ConPTY retitles the tab; tmux ignores it).
        await backend.renameSession!({ session: oldTmuxName }, newTmuxName, newLogFile, {
          title: getProcessTitle(newName, activeSession.cliType ?? 'claude'),
        })
        // Session-surface: mirror the rename onto the IDE tab (guarded / fire-and-forget / no-op
        // without an injected channel → Linux/non-VSCode unaffected).
        void surfaceSetLabelSafe(newName)
      }

      // Update active session file
      const updatedSession: ActiveSession = {
        ...activeSession,
        tmux_session: newTmuxName,
        log_dir: newLogDir
      }

      // Save with new name and remove old
      reg.saveActiveSession(newName, updatedSession)
      reg.removeActiveSession(oldName)
    }

    // Rename log directory
    fs.renameSync(oldLogDir, newLogDir)

    // Update metadata.json
    const metadata = reg.loadMetadata(newLogDir)
    if (metadata) {
      metadata.name = newName
      reg.saveMetadata(newLogDir, metadata)
    }

    console.log(`✅ Session renamed: ${oldName} → ${newName}`)
    if (isActive) {
      console.log(`   Tmux session also renamed`)
    }
  }

}
