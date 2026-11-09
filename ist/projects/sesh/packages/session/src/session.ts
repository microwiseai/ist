/**
 * @ist/sesh-session - Session CRUD operations
 * Manages session configs stored in ~/.ist/sesh/configs/
 */

import * as fs from 'fs';
import * as path from 'path';
import { pickBackend } from '@ist/terminal-backend';
import {
  SessionConfig,
  SETTABLE_CONFIG_FIELDS,
  Result,
  IST_BASE,
  getLogsDir,
  getSessionConfigPath,
  getSessionPromptsDir,
  getSessionLogsDir,
  ok,
  err,
} from '@ist/sesh-core';

/** Ensure directory exists */
function ensureDir(dirPath: string): void {
  if (!fs.existsSync(dirPath)) {
    fs.mkdirSync(dirPath, { recursive: true });
  }
}

/** Check if session exists */
export function sessionExists(name: string): boolean {
  return fs.existsSync(getSessionConfigPath(name));
}

/** Get session configuration */
export function getSession(name: string): SessionConfig | null {
  try {
    const content = fs.readFileSync(getSessionConfigPath(name), 'utf-8');
    return JSON.parse(content) as SessionConfig;
  } catch {
    return null;
  }
}

/** Save session configuration */
export function saveSession(config: SessionConfig): Result<void> {
  try {
    const filePath = getSessionConfigPath(config.name);
    ensureDir(path.dirname(filePath));
    fs.writeFileSync(filePath, JSON.stringify(config, null, 2) + '\n');
    return ok(undefined);
  } catch (e) {
    return err(e instanceof Error ? e.message : 'Unknown error');
  }
}

/** List all sessions (from ~/.ist/logs/) */
export function listSessions(): string[] {
  const dir = getLogsDir();
  ensureDir(dir);

  try {
    return fs
      .readdirSync(dir, { withFileTypes: true })
      .filter((d) => d.isDirectory())
      .map((d) => d.name);
  } catch {
    return [];
  }
}

/** Delete session options */
export interface DeleteSessionOptions {
  /** Delete only config (legacy behavior) */
  configOnly?: boolean;
  /** Delete logs as well */
  all?: boolean;
}

/** Delete session result with details */
export interface DeleteSessionResult {
  config: boolean;
  prompts: boolean;
  logs: boolean;
  /** stale loggable active-session file `~/.ist/sessions/<n>.json` */
  activeFile: boolean;
}

/** Recursively delete directory */
function rmDir(dirPath: string): boolean {
  if (!fs.existsSync(dirPath)) return false;
  fs.rmSync(dirPath, { recursive: true, force: true });
  return true;
}

/** Delete session */
export function deleteSession(
  name: string,
  options: DeleteSessionOptions = {}
): Result<DeleteSessionResult> {
  const configPath = getSessionConfigPath(name);

  // Check if session exists (config file)
  if (!fs.existsSync(configPath)) {
    return err(`Session not found: ${name}`);
  }

  const result: DeleteSessionResult = {
    config: false,
    prompts: false,
    logs: false,
    activeFile: false,
  };

  try {
    // Always delete config
    fs.unlinkSync(configPath);
    result.config = true;

    // --config-only: stop here
    if (options.configOnly) {
      return ok(result);
    }

    // Default: also delete prompts and the stale active-session file
    // Stale active-session file (only meaningful while running; callers must refuse running
    // sessions — see handleDelete). Plain unlink: NOT loggable's removeActiveSession, which
    // SIGTERMs the recorded processor PID (possibly reused by an unrelated process by now).
    const activePath = getActiveSessionPath(name);
    if (fs.existsSync(activePath)) {
      fs.unlinkSync(activePath);
      result.activeFile = true;
    }

    const promptsDir = getSessionPromptsDir(name);
    if (rmDir(promptsDir)) {
      result.prompts = true;
    }

    // --all: also delete logs
    if (options.all) {
      const logsDir = getSessionLogsDir(name);
      if (rmDir(logsDir)) {
        result.logs = true;
      }
    }

    return ok(result);
  } catch (e) {
    return err(e instanceof Error ? e.message : 'Unknown error');
  }
}

/** Create session options */
export interface CreateSessionOptions {
  profile?: string;
  workspace?: string;
  cli?: string;
  from?: string;
}

/** Create new session */
export function createSession(
  name: string,
  options: CreateSessionOptions
): Result<SessionConfig> {
  if (sessionExists(name)) {
    return err(`Session already exists: ${name}`);
  }

  const config: SessionConfig = { name };

  if (options.profile) config.profile = options.profile;
  if (options.workspace) config.workspace = options.workspace;
  if (options.cli) config.cli = options.cli as SessionConfig['cli'];

  // Handle --from option: inherit from archived session
  if (options.from) {
    const sourceSession = getSession(options.from);
    if (!sourceSession) {
      return err(`Source session not found: ${options.from}`);
    }
    if (!sourceSession.archived) {
      return err(
        `Source session is not archived: ${options.from}. Archive it first with: isesh archive ${options.from}`
      );
    }

    // Inherit profile, workspace, and cli if not specified
    if (!options.profile && sourceSession.profile) {
      config.profile = sourceSession.profile;
    }
    if (!options.workspace && sourceSession.workspace) {
      config.workspace = sourceSession.workspace;
    }
    if (!options.cli && sourceSession.cli) {
      config.cli = sourceSession.cli;
    }
    if (sourceSession.variables) {
      config.variables = { ...sourceSession.variables };
    }
  }

  const result = saveSession(config);
  if (!result.success) {
    return err(result.error);
  }

  return ok(config);
}

/** Archive session */
export function archiveSession(name: string): Result<SessionConfig> {
  const session = getSession(name);
  if (!session) {
    return err(`Session not found: ${name}`);
  }
  if (session.archived) {
    return err(`Session is already archived: ${name}`);
  }

  session.archived = true;
  session.archivedAt = new Date().toISOString();

  const result = saveSession(session);
  if (!result.success) {
    return err(result.error);
  }

  return ok(session);
}

/** Update session field */
export function setSessionField(
  name: string,
  key: string,
  value: string
): Result<SessionConfig> {
  const session = getSession(name);
  if (!session) {
    return err(`Session not found: ${name}`);
  }

  // SSOT: settable top-level fields come from @ist/sesh-core; everything else → variables
  if ((SETTABLE_CONFIG_FIELDS as readonly string[]).includes(key)) {
    (session as any)[key] = value;
  } else {
    // Store in variables
    if (!session.variables) session.variables = {};
    session.variables[key] = value;
  }

  const result = saveSession(session);
  if (!result.success) {
    return err(result.error);
  }

  return ok(session);
}

/** Rename session result with details */
export interface RenameSessionResult {
  config: boolean;
  prompts: boolean;
  logs: boolean;
  activeSession: boolean;
  metadata: boolean;
  tmux: boolean;
}

/**
 * Get active session file path (~/.ist/sessions/{name}.json) — loggable's
 * FileSystemRegistry.getSessionsDir() under sesh's appDir (IST_BASE).
 */
export function getActiveSessionPath(name: string): string {
  return path.join(IST_BASE, 'sessions', `${name}.json`);
}

/** Get metadata file path for a session (~/.ist/logs/{name}/metadata.json) */
function getMetadataPath(name: string): string {
  return path.join(getSessionLogsDir(name), 'metadata.json');
}

/** Rename tmux session from ist--{oldName} to ist--{newName} */
async function renameTmuxSession(
  oldName: string,
  newName: string,
  newLogFile?: string
): Promise<boolean> {
  const oldTmuxName = `ist--${oldName}`;
  const newTmuxName = `ist--${newName}`;

  // One backend path for every platform (tmux-dip: tmux/ConPTY are known only to
  // @ist/terminal-backend). Names are already fully qualified → prefix ''.
  //  - tmux: quoteTarget:false + exactMatch/lifecycleAnchor (defaults) reproduce the legacy argv
  //    byte-for-byte: `has-session -t =OLD` / `rename-session -t =OLD NEW`. "=" anchors an EXACT
  //    match; without it tmux prefix-matches, so a dead parent (ist--foo) with a live child
  //    (ist--foo-w1) would falsely match and the rename would clobber the CHILD session.
  //  - conpty: autoStartDaemon:false so a rename never spawns a daemon; newLogFile retargets the
  //    supervisor's server-side log tee to the renamed log path (residual②; tmux ignores it).
  // No live session (or any failure) → false; config/logs rename still proceeds.
  try {
    const backend = pickBackend({
      tmux: { prefix: '', quoteTarget: false },
      conpty: { prefix: '', autoStartDaemon: false },
    });
    if (!(await backend.hasSession({ session: oldTmuxName }))) return false;
    await backend.renameSession?.({ session: oldTmuxName }, newTmuxName, newLogFile);
    return true;
  } catch {
    return false;
  }
}

/** Rename session */
export async function renameSession(
  oldName: string,
  newName: string
): Promise<Result<RenameSessionResult>> {
  // Validate new name doesn't already exist
  if (sessionExists(newName)) {
    return err(`Session already exists: ${newName}`);
  }

  // Check if old session exists (config file)
  const oldConfigPath = getSessionConfigPath(oldName);
  if (!fs.existsSync(oldConfigPath)) {
    return err(`Session not found: ${oldName}`);
  }

  const result: RenameSessionResult = {
    config: false,
    prompts: false,
    logs: false,
    activeSession: false,
    metadata: false,
    tmux: false,
  };

  try {
    // 1. Rename sesh config: ~/.ist/sesh/configs/{name}.json
    const newConfigPath = getSessionConfigPath(newName);
    ensureDir(path.dirname(newConfigPath));
    const config = getSession(oldName);
    if (config) {
      config.name = newName;
      fs.writeFileSync(newConfigPath, JSON.stringify(config, null, 2) + '\n');
      fs.unlinkSync(oldConfigPath);
      result.config = true;
    }

    // 2. Rename sesh prompts: ~/.ist/prompts/sessions/{name}/
    const oldPromptsDir = getSessionPromptsDir(oldName);
    const newPromptsDir = getSessionPromptsDir(newName);
    if (fs.existsSync(oldPromptsDir)) {
      ensureDir(path.dirname(newPromptsDir));
      fs.renameSync(oldPromptsDir, newPromptsDir);
      result.prompts = true;
    }

    // 3. Rename loggable logs: ~/.ist/logs/{name}/
    const oldLogsDir = getSessionLogsDir(oldName);
    const newLogsDir = getSessionLogsDir(newName);
    if (fs.existsSync(oldLogsDir)) {
      ensureDir(path.dirname(newLogsDir));
      fs.renameSync(oldLogsDir, newLogsDir);
      result.logs = true;
    }

    // 4. Rename loggable active session: ~/.ist/sessions/{name}.json
    const oldActiveSessionPath = getActiveSessionPath(oldName);
    const newActiveSessionPath = getActiveSessionPath(newName);
    // residual②: the new absolute log path, so renameTmuxSession can retarget the win32 supervisor
    // server-side log tee (derived from the active session's current_log_file under the new dir).
    let newLogFile: string | undefined;
    if (fs.existsSync(oldActiveSessionPath)) {
      ensureDir(path.dirname(newActiveSessionPath));
      // Update content (tmux_session and log_dir paths)
      const activeSession = JSON.parse(
        fs.readFileSync(oldActiveSessionPath, 'utf-8')
      );
      activeSession.tmux_session = `ist--${newName}`;
      activeSession.log_dir = newLogsDir;
      if (activeSession.current_log_file) {
        newLogFile = path.join(newLogsDir, activeSession.current_log_file);
      }
      fs.writeFileSync(
        newActiveSessionPath,
        JSON.stringify(activeSession, null, 2) + '\n'
      );
      fs.unlinkSync(oldActiveSessionPath);
      result.activeSession = true;
    }

    // 5. Update logs metadata.json (update name field)
    const metadataPath = getMetadataPath(newName);
    if (fs.existsSync(metadataPath)) {
      const metadata = JSON.parse(fs.readFileSync(metadataPath, 'utf-8'));
      metadata.name = newName;
      fs.writeFileSync(metadataPath, JSON.stringify(metadata, null, 2) + '\n');
      result.metadata = true;
    }

    // 6. Rename tmux session: ist--{name}
    result.tmux = await renameTmuxSession(oldName, newName, newLogFile);

    return ok(result);
  } catch (e) {
    return err(e instanceof Error ? e.message : 'Unknown error');
  }
}
