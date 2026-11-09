/**
 * Safety rules for auto-approve/reject decisions
 */

import { readFileSync, existsSync } from 'fs';
import { join } from 'path';
import { homedir } from 'os';
import { PermissionRequest } from './patterns.js';
import { findSensitivePath, sensitivePathReason } from './sensitivePath.js';
import { findDangerousCommand, isUndeterminable } from './bashDanger.js';

export type Decision = 'approve' | 'reject' | 'escalate';

// Config file location
const CONFIG_PATH = join(homedir(), '.ist', 'sbot', 'config.json');

interface SafetyConfig {
  safePatterns?: string[];      // 추가할 safe 패턴 (정규식 문자열)
  dangerousPatterns?: string[]; // 추가할 dangerous 패턴
}

// Load user config
function loadConfig(): SafetyConfig {
  try {
    if (existsSync(CONFIG_PATH)) {
      const content = readFileSync(CONFIG_PATH, 'utf-8');
      return JSON.parse(content);
    }
  } catch (e) {
    // ignore
  }
  return {};
}

export interface SafetyResult {
  decision: Decision;
  reason: string;
  riskLevel: 'safe' | 'moderate' | 'dangerous';
}

// Legacy whole-string denylist. Since D10 it is NOT used for bash commands
// (see bashDanger.ts: structured, operand-level checks); it still guards
// Read/Write/Edit file paths, labels unparseable text (legacyDangerText) and is
// exported for introspection (getBuiltinRules).
export const DANGEROUS_PATTERNS = [
  // Destructive file operations
  /rm\s+(-rf?|--recursive)\s+[\/~]/i,  // rm -rf with root or home
  /rm\s+-rf?\s+\*/i,                     // rm -rf *
  /rm\s+-rf?\s+\.\.\//i,                 // rm -rf ../
  />\s*\/dev\/sd[a-z]/i,                 // Writing to disk devices
  /mkfs/i,                               // Format filesystem
  /dd\s+if=/i,                           // dd command

  // System modification
  /sudo\s+/i,                            // sudo commands
  /su\s+-/i,                             // su to root
  /chmod\s+777/i,                        // World writable
  /chown\s+root/i,                       // Change owner to root

  // Network danger
  /curl.*\|\s*(ba)?sh/i,                 // Pipe curl to shell
  /wget.*\|\s*(ba)?sh/i,                 // Pipe wget to shell

  // Git danger
  /git\s+push\s+(-f|--force)/i,          // Force push
  /git\s+reset\s+--hard\s+origin/i,      // Hard reset to origin

  // Secrets/credentials
  /\.env/i,                              // .env files
  /credentials/i,
  /password/i,
  /secret/i,
  /api[_-]?key/i,

  // System paths
  /\/etc\//i,
  /\/usr\/bin/i,
  /\/var\/log/i,
];

// Safe command patterns that can be auto-approved
export const SAFE_PATTERNS = [
  // NPM/Node operations
  // (D9) `^node\s+` and `^npx\s+` were REMOVED: both run arbitrary code (node -e,
  // npx <any package>), i.e. they approved practically everything. Grant them per
  // scope with an allow rule instead (`smon allow add '^npx vitest run\b'`).
  /^npm\s+(install|i|ci|test|run|start|build)/i,
  /^yarn\s+(install|add|test|run|start|build)/i,
  /^pnpm\s+(install|add|test|run|start|build)/i,
  /^ts-node\s+/i,

  // Build tools
  /^tsc(\s|$)/i,
  /^webpack(\s|$)/i,
  /^vite(\s|$)/i,
  /^esbuild(\s|$)/i,

  // Git read operations
  /^git\s+(status|log|diff|branch|show|fetch)/i,
  /^git\s+checkout\s+[^-]/i,
  /^git\s+pull(\s|$)/i,

  // File listing/reading
  /^ls(\s|$)/i,
  /^cat\s+/i,
  /^head\s+/i,
  /^tail\s+/i,
  /^less\s+/i,
  /^more\s+/i,
  /^find\s+/i,
  /^grep\s+/i,
  /^rg\s+/i,
  /^ag\s+/i,

  // Directory operations
  /^mkdir\s+/i,
  /^cd\s+/i,
  /^pwd(\s|$)/i,

  // Testing
  /^jest(\s|$)/i,
  /^vitest(\s|$)/i,
  /^pytest(\s|$)/i,
  /^cargo\s+test/i,
  /^go\s+test/i,

  // ── P1 balance: read-only introspection / IST tooling (widen Tier D SAFE) ──
  // These are the commands most frequently escalating with "Command not in
  // whitelist" in captured logs. All are read-only or pure introspection.
  // (Dangerous patterns are checked first, so `sudo which` etc. still reject.)
  /^git\s+(remote|rev-parse|describe|blame|ls-files|ls-remote|show-ref|for-each-ref|tag|config\s+--get|symbolic-ref|merge-base|cat-file|reflog)/i,
  /^isesh\s+(state\s+(get|list)|list|status|ls)\b/i,   // read-only isesh (NOT start/stop)
  /^skit\s+(prompt\s+(show|list)|list|ls)\b/i,          // read-only skit
  /^pkgfind(\s|$)/i,                                     // package location lookup
  /^ilogsession(\s|$)/i,                                // read-only session log viewer
  /^which(\s|$)/i,
  /^type\s+/i,
  /^echo(\s|$)/i,
  /^printf\s+/i,
  /^(env|printenv)\s*$/i,   // 2.6.11: only bare env/printenv (env X runs X)
  /^(whoami|id|hostname|uname|date|uptime|groups)(\s|$)/i,
  /^(df|du|free|nproc)(\s|$)/i,
  /^(wc|sort|uniq|cut|tr|column|nl|rev|comm|paste)\s+/i,
  /^(jq|yq)\s+/i,
  /^(file|stat|tree|basename|dirname|realpath|readlink)\s+/i,
  /^(dig|nslookup|getent|host)\s+/i,
  /^(ps|pgrep|lsof)(\s|$)/i,
  // Pure introspection: any command invoked only to print help/version.
  /^[\w.\/-]+\s+(--help|--version|-h|--usage)\s*$/i,
];

// Path patterns considered safe (project-relative)
export const SAFE_PATH_PATTERNS = [
  /^\.\//,                               // Relative paths
  /^src\//i,                             // src directory
  /^lib\//i,                             // lib directory
  /^test\/?/i,                           // test directory
  /^tests\/?/i,                          // tests directory
  /^__tests__\//i,                       // jest tests
  /^dist\//i,                            // dist directory
  /^build\//i,                           // build directory
  /^node_modules\//i,                    // node_modules (read)
  /^package\.json$/i,
  /^tsconfig\.json$/i,
  /^\.gitignore$/i,
  /^\/tmp\//i,                           // /tmp directory (temporary files)
  /\/experimental\//i,                   // experimental directories
];

/**
 * Evaluate safety of a permission request
 */
export function evaluateSafety(
  request: PermissionRequest,
  projectPath?: string
): SafetyResult {
  const target = request.target || '';

  // Check bash commands
  if (request.type === 'bash' && target) {
    return evaluateBashCommand(target);
  }

  // Check file operations
  if (['read', 'write', 'edit'].includes(request.type) && target) {
    return evaluateFileOperation(request.type, target, projectPath);
  }

  // Unknown requests should be escalated
  return {
    decision: 'escalate',
    reason: 'Unknown request type, requires manual review',
    riskLevel: 'moderate',
  };
}

/**
 * Evaluate bash command safety
 */
function evaluateBashCommand(command: string): SafetyResult {
  const config = loadConfig();

  // Check user-defined dangerous patterns first
  if (config.dangerousPatterns) {
    for (const patternStr of config.dangerousPatterns) {
      try {
        const pattern = new RegExp(patternStr, 'i');
        if (pattern.test(command)) {
          return {
            decision: 'reject',
            reason: `User-defined dangerous pattern: ${patternStr}`,
            riskLevel: 'dangerous',
          };
        }
      } catch (e) { /* invalid regex */ }
    }
  }

  // Built-in danger (D10): judged on the program that runs and its operands
  // (bashDanger.ts), not on the raw text — search terms, sed replacements,
  // string literals / heredoc data and `#!/usr/bin/env` no longer DENY.
  const danger = findDangerousCommand(command);
  if (isUndeterminable(danger)) {
    // QA 1002 LOW: could not be judged → a human looks (never approve, not DENY).
    return {
      decision: 'escalate',
      reason: `Undeterminable command: ${danger}`,
      riskLevel: 'moderate',
    };
  }
  if (danger) {
    return {
      decision: 'reject',
      reason: `Dangerous command: ${danger}`,
      riskLevel: 'dangerous',
    };
  }

  // (D9) A SAFE / user-safe match must not open credentials: a sensitive path
  // operand (~/.npmrc, ~/.ssh/**, .env, *.pem, ~/.ist/**/credentials|token|auth …)
  // → human review (escalate), not approve.
  const sensitive = findSensitivePath(command);
  if (sensitive) {
    return {
      decision: 'escalate',
      reason: `Sensitive path operand: ${sensitive}`,
      riskLevel: 'moderate',
    };
  }

  // Check user-defined safe patterns (higher priority than built-in)
  if (config.safePatterns) {
    for (const patternStr of config.safePatterns) {
      try {
        const pattern = new RegExp(patternStr, 'i');
        if (pattern.test(command)) {
          return {
            decision: 'approve',
            reason: `User-defined safe pattern: ${patternStr}`,
            riskLevel: 'safe',
          };
        }
      } catch (e) { /* invalid regex */ }
    }
  }

  // Check built-in safe patterns
  for (const pattern of SAFE_PATTERNS) {
    if (pattern.test(command) && !safeVeto(command)) {
      return {
        decision: 'approve',
        reason: `Safe command pattern: ${pattern.source}`,
        riskLevel: 'safe',
      };
    }
  }

  // Default: escalate unknown commands
  return {
    decision: 'escalate',
    reason: 'Command not in whitelist, requires review',
    riskLevel: 'moderate',
  };
}

/**
 * Evaluate file operation safety
 */
function evaluateFileOperation(
  operation: string,
  filePath: string,
  projectPath?: string
): SafetyResult {
  // Check dangerous paths
  for (const pattern of DANGEROUS_PATTERNS) {
    if (pattern.test(filePath)) {
      return {
        decision: 'reject',
        reason: `Dangerous file path: ${filePath}`,
        riskLevel: 'dangerous',
      };
    }
  }

  // (D9) Credentials are never auto-approved (read included) → human review.
  const sensitive = sensitivePathReason(filePath);
  if (sensitive) {
    return {
      decision: 'escalate',
      reason: `Sensitive path: ${sensitive}`,
      riskLevel: 'moderate',
    };
  }

  // Check if path is within project
  if (projectPath && filePath.startsWith(projectPath)) {
    return {
      decision: 'approve',
      reason: 'File is within project directory',
      riskLevel: 'safe',
    };
  }

  // Check safe path patterns
  for (const pattern of SAFE_PATH_PATTERNS) {
    if (pattern.test(filePath)) {
      return {
        decision: 'approve',
        reason: `Safe path pattern: ${filePath}`,
        riskLevel: 'safe',
      };
    }
  }

  // Read operations are generally safer
  if (operation === 'read') {
    return {
      decision: 'approve',
      reason: 'Read-only operation',
      riskLevel: 'safe',
    };
  }

  // Default: escalate
  return {
    decision: 'escalate',
    reason: 'File path requires review',
    riskLevel: 'moderate',
  };
}

/**
 * Check if a command contains dangerous patterns
 */
export function isDangerous(command: string): boolean {
  return findDangerousCommand(command) !== null;
}

/**
 * Legacy whole-string denylist hit (for "dangerous-looking text" labels on
 * commands that cannot be parsed). NOT a DENY decision. Returns the pattern
 * source or null.
 */
export function legacyDangerText(command: string): string | null {
  return DANGEROUS_PATTERNS.find((p) => p.test(command))?.source ?? null;
}

/**
 * Check if a command is in the safe whitelist
 */
export function isSafe(command: string): boolean {
  if (isDangerous(command)) return false;
  if (findSensitivePath(command)) return false;
  return !safeVeto(command) && SAFE_PATTERNS.some(p => p.test(command));
}

/**
 * 2.6.11 hotfix: a SAFE prefix whose arguments delete/write files or run a
 * program (find -delete/-fprint, rg --pre, sort --compress-program,
 * git fetch/pull/ls-remote --upload-pack) is not auto-approved → review.
 */
const SAFE_VETO: RegExp[] = [
  /^find\s(.*\s)?-(delete|fprint0?|fprintf|fls)(\s|$)/i,
  /^rg\s(.*\s)?--pre(=|\s)/i,
  /^sort\s(.*\s)?--compress-program(=|\s)/i,
  /^git\s+(fetch|pull|ls-remote)\s(.*\s)?(--upload-pack|-u)(=|\s)/i,
];
function safeVeto(command: string): boolean {
  return SAFE_VETO.some((p) => p.test(command));
}

/**
 * Return the built-in rule sets as raw regex source strings.
 *
 * Introspection helper (additive) — lets consumers (e.g. the Tier D gate in
 * @ist/smon-approval, docs, or debugging tools) enumerate the built-in rules
 * without importing the RegExp objects directly. Each array holds the `.source`
 * of the corresponding pattern list, in declaration order.
 */
export function getBuiltinRules(): {
  dangerous: string[];
  safe: string[];
  safePath: string[];
} {
  return {
    dangerous: DANGEROUS_PATTERNS.map((p) => p.source),
    safe: SAFE_PATTERNS.map((p) => p.source),
    safePath: SAFE_PATH_PATTERNS.map((p) => p.source),
  };
}
