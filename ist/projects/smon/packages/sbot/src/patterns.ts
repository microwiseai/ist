/**
 * Permission request detection
 *
 * Uses @ist/adapter-claude for pattern detection when available,
 * with fallback patterns for standalone operation.
 */

import type { IStatusPatternProvider } from '@ist/core';
import { extractBashHeader, type BashHeaderResult } from './bashHeader.js';
import { detectDialogTitle } from './dialogTitle.js';

// ─────────────────────────────────────────────────────────────
// Types
// ─────────────────────────────────────────────────────────────

export interface PermissionRequest {
  type: 'bash' | 'edit' | 'write' | 'read' | 'mcp' | 'fetch' | 'unknown';
  action: string;
  target?: string;
  fullMatch: string;
  isQuestion: boolean;
  /**
   * Optional (bash only): true when the on-screen command is NOT provably
   * complete — elided with '…', scrolled off, or header/body disagree.
   * Consumers must treat a truncated target as unjudgeable. Absent = unknown
   * (legacy producers), which consumers treat as not truncated.
   */
  truncated?: boolean;
}

// ─────────────────────────────────────────────────────────────
// Prompt option structure (P1 — Claude Code multi-option prompts)
//
// Claude permission prompts are not just binary yes/no; they present a
// numbered single-select menu whose options carry distinct semantics, e.g.
//   ❯ 1. Yes
//     2. Yes, and don't ask again for git push commands in this project
//     3. No, and tell Claude what to do differently (esc)
// Parsing this structure lets the deterministic gate fire the semantically
// correct option key instead of a blind '1', and detect multi-select prompts
// (which must be escalated, never blind-toggled).
// ─────────────────────────────────────────────────────────────

export type PromptKind = 'binary' | 'ternary' | 'single-select-N' | 'multi-select';

export type OptionSemantics =
  | 'approve'
  | 'approve-and-remember'
  | 'deny'
  | 'amend'
  | 'unknown';

export interface PromptOption {
  /** 1-based on-screen index (the key you press to choose it). */
  index: number;
  /** Raw option label text. */
  label: string;
  /** Classified meaning of the option. */
  semantics: OptionSemantics;
  /** Whether the selection cursor (❯) currently sits on this option. */
  cursor: boolean;
}

export interface PromptStructure {
  kind: PromptKind;
  options: PromptOption[];
}

// ─────────────────────────────────────────────────────────────
// Pattern Provider Management
// ─────────────────────────────────────────────────────────────

// Default (global) provider — used when no per-cliType provider is registered
// for the session under inspection. Retained for backward compatibility.
let patternProvider: IStatusPatternProvider | null = null;

// Per-cliType provider registry (de-Claude provider wiring, milestone 1).
//
// smon watches a fleet of sessions that may be different CLIs (claude, codex,
// gemini, cursor). Detection therefore must dispatch by the session's cliType
// rather than a single global provider — otherwise a codex screen would be
// evaluated with claude patterns (or vice-versa). Consumers register one
// provider per cliType and pass the session's cliType into the detection
// functions below.
const providerRegistry = new Map<string, IStatusPatternProvider>();

/**
 * Set the DEFAULT status pattern provider (from an adapter's
 * getStatusPatternProvider(), bridged via toLegacyCompatProvider()).
 *
 * This is the fallback used when no per-cliType provider matches. Prefer
 * {@link registerPatternProvider} for CLI-agnostic, per-session dispatch.
 */
export function setPatternProvider(provider: IStatusPatternProvider): void {
  patternProvider = provider;
}

/**
 * Get the current DEFAULT pattern provider (null if unset).
 */
export function getPatternProvider(): IStatusPatternProvider | null {
  return patternProvider;
}

/**
 * Register a pattern provider for a specific cliType (e.g. 'codex', 'claude').
 * Detection functions dispatch to the matching provider when given a cliType.
 */
export function registerPatternProvider(
  cliType: string,
  provider: IStatusPatternProvider
): void {
  providerRegistry.set(cliType, provider);
}

/**
 * Resolve the provider to use for a given cliType.
 *
 * - If a provider is registered for `cliType`, use it.
 * - Otherwise fall back to the default provider (may be null → built-in
 *   Claude-oriented fallback patterns are used by callers).
 *
 * This keeps the claude hard-coded fallback isolated to the "no adapter"
 * path (milestone 1, S3): unknown cliType / failed adapter load never
 * hijacks another CLI's detection.
 */
export function getPatternProviderFor(
  cliType?: string
): IStatusPatternProvider | null {
  if (cliType) {
    const registered = providerRegistry.get(cliType);
    if (registered) return registered;
  }
  return patternProvider;
}

/**
 * Clear all registered per-cliType providers (test/reset helper).
 */
export function clearPatternProviders(): void {
  providerRegistry.clear();
}

// ─────────────────────────────────────────────────────────────
// Extraction Patterns (for detailed permission info)
// ─────────────────────────────────────────────────────────────

const EXTRACTION_PATTERNS = {
  // Tool header: ● Write(/path) or ● Edit(/path)
  toolHeader: /●\s*(Write|Edit|Read)\(([^)]+)\)/i,
  bashHeader: /●?\s*Bash\(([^)]+)\)/i,

  // Block formats - Claude Code shows "Bash command" or just description text above indented command
  bashCommandBlock: /Bash command\s*\n\s*\n?\s{2,}(.+?)(?:\n\s{2,}|$)/,
  // Alternative: description line followed by indented command (v2.1.76+)
  bashDescriptionBlock: /(?:Bash|Shell)\s+(?:command|script)?\s*\n\s*\n?\s{2,}(.+?)(?:\n|$)/i,
  editFileBlock: /Edit file[:\s]+([^\n╌─]+)/i,
  writeFileBlock: /Write file[:\s]+([^\n╌─]+)/i,
  editConfirm: /Do you want to make this edit to ([^\s?]+)\??/i,

  // "Do you want to X?" patterns
  doYouWantCreate: /Do you want to (?:create|make|write)\s+(?:(?:a\s+)?(?:new\s+)?)?(?:file\s+)?['"]?([^\s'"?]+)['"]?/i,
  doYouWantEdit: /Do you want to (?:edit|modify|change|update)\s+(?:file\s+)?['"]?([^\s'"?]+)['"]?/i,
  doYouWantRun: /Do you want to (?:run|execute|allow)\s+(?:this\s+)?(?:command|bash)?/i,

  // New Claude Code v2.1.76 patterns
  braceExpansion: /[Bb]race\s+expansion|expansion\s+obfuscation|shell\s+expansion\s+syntax/i,
  compoundCommand: /compound\s+command|bare\s+repository\s+attack/i,
  externalPath: /outside\s+(?:the\s+)?(?:project|workspace)|external\s+(?:path|directory)/i,
  manualApproval: /requires?\s+manual\s+approval/i,
};

// ─────────────────────────────────────────────────────────────
// Fallback Patterns (when no provider is set)
// ─────────────────────────────────────────────────────────────

const FALLBACK_PERMISSION_PATTERNS = {
  menuYes: /❯\s*\d*\.?\s*Yes/,
  escCancel: /Esc to cancel/,
  yesNoPrompt: /\(y\/n\)|\[y\/N\]|\[Y\/n\]|yes\/no|Yes\/No/i,
  allowOptions: /Allow\s+once|Always\s+allow|Don't\s+allow/i,
};

// ─────────────────────────────────────────────────────────────
// Core Functions
// ─────────────────────────────────────────────────────────────

/**
 * Check if output has a permission prompt
 * Uses provider if available, otherwise falls back to built-in patterns
 */
export function hasPermissionPrompt(output: string, cliType?: string): boolean {
  // Use the cliType-matched provider (or default) if available
  const provider = getPatternProviderFor(cliType);
  if (provider) {
    return provider.hasPermissionPrompt(output);
  }

  // Fallback detection
  const lastLines = getLastLines(output, 20);
  return (
    FALLBACK_PERMISSION_PATTERNS.menuYes.test(lastLines) ||
    FALLBACK_PERMISSION_PATTERNS.escCancel.test(lastLines) ||
    FALLBACK_PERMISSION_PATTERNS.yesNoPrompt.test(lastLines)
  );
}

/**
 * Detect permission request details from terminal output
 */
export function detectPermissionRequest(
  output: string,
  cliType?: string
): PermissionRequest | null {
  // First check if there's a permission prompt (cliType-aware)
  if (!hasPermissionPrompt(output, cliType)) {
    return null;
  }

  const lastLines = getLastLines(output, 30);

  // -1. Dialog title is authoritative for the request TYPE. Tool-call headers
  //     above the dialog may be stale (a completed `● Bash(…)`), and Claude Code
  //     v2.1.286 renders a pending Read as `Reading 1 file…` and a pending Edit
  //     as `● Update(…)` — neither matches the tool-header regex, so without
  //     this a Read/Edit dialog was reported as bash:execute with the PREVIOUS
  //     command as target.
  const dialog = detectDialogTitle(output);
  if (dialog && dialog.kind !== 'bash') {
    if (dialog.kind === 'read' || dialog.kind === 'edit' || dialog.kind === 'write') {
      const type = dialog.kind;
      return {
        type,
        action: type === 'write' ? 'create' : type,
        target: dialog.target,
        fullMatch: `dialog:${dialog.title}`,
        isQuestion: true,
      };
    }
    if (dialog.kind === 'fetch') {
      // WebFetch (v2.1.296). No URL found → still typed, without a target
      // (consumers must not approve a target-less request).
      return {
        type: 'fetch',
        action: 'fetch',
        ...(dialog.target ? { target: dialog.target } : {}),
        fullMatch: `dialog:${dialog.title}`,
        isQuestion: true,
      };
    }
    // Recognised dialog of another tool (MCP, …): never reuse a bash
    // header from above it. Escalate as unknown.
    return {
      type: 'unknown',
      action: 'permission',
      fullMatch: `dialog:${dialog.title}`,
      isQuestion: true,
    };
  }

  // 0. Pending Bash dialog (scanner over the WHOLE screen — a tall dialog can
  //    push the header beyond the 30-line tail). Only a STRONG identification
  //    (dialog body, or a `⎿ Waiting…` header) pre-empts the tool-header step,
  //    so a stale `● Read(...)` header above a Bash dialog can't hijack it.
  const bash = extractBashHeader(output);
  if (bash && bash.strong) {
    return bashRequest(bash);
  }
  if (dialog && dialog.kind === 'bash') {
    // A Bash dialog whose command could not be read (no closing ╌, odd layout):
    // unjudgeable. No target — any header left on screen may be stale.
    return {
      type: 'bash',
      action: 'execute',
      fullMatch: `dialog:${dialog.title}`,
      isQuestion: true,
      truncated: true,
    };
  }

  // 1. Tool header (● Write/Edit/Read)
  const toolHeader = lastLines.match(EXTRACTION_PATTERNS.toolHeader);
  if (toolHeader) {
    const toolType = toolHeader[1].toLowerCase() as 'write' | 'edit' | 'read';
    return {
      type: toolType,
      action: toolType === 'write' ? 'create' : toolType,
      target: toolHeader[2],
      fullMatch: toolHeader[0],
      isQuestion: true,
    };
  }

  // 2. Bash header (weak: no pending marker / no dialog body) — use the
  //    scanner's LAST header within the tail, not the regex's first match.
  //    A FINISHED header (`● Bash(…)` followed by `⎿ <output>`) is history, not
  //    a request — e.g. a manager whose tool output quotes another pane's
  //    "Do you want to proceed?" (2.6.3). Neither the scanner's header nor the
  //    legacy regex may turn it into a bash request.
  const finishedHeader = !!bash && bash.source === 'header' && !!bash.headerCompleted;
  // No dialog title, no dialog body, and the latest Bash call already finished:
  // the "prompt" lines are quoted tool output, not a live permission request.
  if (finishedHeader && !dialog) return null;
  if (bash && !finishedHeader && lastLines.includes(bash.fullMatch.split('\n')[0])) {
    return bashRequest(bash);
  }
  const bashHeader = finishedHeader ? null : lastLines.match(EXTRACTION_PATTERNS.bashHeader);
  if (bashHeader) {
    return {
      type: 'bash',
      action: 'execute',
      target: bashHeader[1].trim(),
      fullMatch: bashHeader[0],
      isQuestion: true,
    };
  }

  const bashBlock = lastLines.match(EXTRACTION_PATTERNS.bashCommandBlock);
  if (bashBlock) {
    return {
      type: 'bash',
      action: 'execute',
      target: bashBlock[1].trim(),
      fullMatch: bashBlock[0],
      isQuestion: true,
    };
  }

  // 3. Edit confirmation or block
  const editConfirm = lastLines.match(EXTRACTION_PATTERNS.editConfirm);
  if (editConfirm) {
    return {
      type: 'edit',
      action: 'edit',
      target: editConfirm[1].trim(),
      fullMatch: editConfirm[0],
      isQuestion: true,
    };
  }

  const editBlock = lastLines.match(EXTRACTION_PATTERNS.editFileBlock);
  if (editBlock) {
    return {
      type: 'edit',
      action: 'edit',
      target: editBlock[1].trim(),
      fullMatch: editBlock[0],
      isQuestion: true,
    };
  }

  // 4. Write block
  const writeBlock = lastLines.match(EXTRACTION_PATTERNS.writeFileBlock);
  if (writeBlock) {
    return {
      type: 'write',
      action: 'create',
      target: writeBlock[1].trim(),
      fullMatch: writeBlock[0],
      isQuestion: true,
    };
  }

  // 5. "Do you want to" patterns
  if (EXTRACTION_PATTERNS.doYouWantRun.test(lastLines)) {
    const command = extractBashCommand(lastLines);
    return {
      type: 'bash',
      action: 'execute',
      target: command || undefined,
      fullMatch: 'Do you want to run',
      isQuestion: true,
    };
  }

  const createMatch = lastLines.match(EXTRACTION_PATTERNS.doYouWantCreate);
  if (createMatch) {
    return {
      type: 'write',
      action: 'create',
      target: createMatch[1],
      fullMatch: createMatch[0],
      isQuestion: true,
    };
  }

  const editMatch = lastLines.match(EXTRACTION_PATTERNS.doYouWantEdit);
  if (editMatch) {
    return {
      type: 'edit',
      action: 'edit',
      target: editMatch[1],
      fullMatch: editMatch[0],
      isQuestion: true,
    };
  }

  // 5.5. New Claude Code v2.1.76 permission types
  if (EXTRACTION_PATTERNS.braceExpansion.test(lastLines) ||
      EXTRACTION_PATTERNS.compoundCommand.test(lastLines) ||
      EXTRACTION_PATTERNS.manualApproval.test(lastLines)) {
    // Try to extract the actual command
    const command = extractBashCommand(lastLines);
    return {
      type: 'bash',
      action: 'execute',
      target: command || undefined,
      fullMatch: 'new-format permission prompt',
      isQuestion: true,
    };
  }

  if (EXTRACTION_PATTERNS.externalPath.test(lastLines)) {
    // Extract path from the message
    const pathMatch = lastLines.match(/(?:from|to|access)\s+([\/~][^\s,]+)/i);
    return {
      type: 'read',
      action: 'read',
      target: pathMatch ? pathMatch[1] : undefined,
      fullMatch: 'external path permission',
      isQuestion: true,
    };
  }

  // 5.9. (P1.5 hardening) A real, actionable numbered menu is on screen but the
  // earlier tool/command patterns missed the command. Try once more to recover
  // the command so the deterministic gate (allowedTools/SAFE) can evaluate it
  // instead of escalating to a human. CONSERVATIVE: if no command can be
  // extracted, fall through to 'unknown' (escalate) — never approve blindly.
  if (parseClaudePromptOptions(lastLines)) {
    const recovered = extractBashCommand(lastLines);
    if (recovered) {
      return {
        type: 'bash',
        action: 'execute',
        target: recovered,
        fullMatch: 'recovered-menu-command',
        isQuestion: true,
      };
    }
  }

  // 6. Generic permission
  return {
    type: 'unknown',
    action: 'permission',
    fullMatch: 'permission prompt',
    isQuestion: true,
  };
}

function bashRequest(bash: BashHeaderResult): PermissionRequest {
  return {
    type: 'bash',
    action: 'execute',
    target: bash.target || undefined,
    fullMatch: bash.fullMatch,
    isQuestion: true,
    ...(bash.truncated ? { truncated: true } : {}),
  };
}

/**
 * Extract bash command from output
 */
export function extractBashCommand(output: string): string | null {
  // Indented command line (skip menu options like "Yes, allow...", "No", etc.)
  const indentedCmd = output.match(/^\s{2,}(\S.+?)$/m);
  if (indentedCmd) {
    const cmd = indentedCmd[1].trim();
    // Skip known non-command patterns
    if (!cmd.startsWith('Do you') &&
        !cmd.includes('❯') &&
        !cmd.startsWith('Yes') &&
        !cmd.startsWith('No') &&
        !cmd.startsWith('Allow') &&
        !cmd.startsWith('Don\'t') &&
        !cmd.startsWith('Esc to') &&
        !cmd.startsWith('Enter to') &&
        !/^\d+\.\s/.test(cmd)) {  // Skip numbered options like "1. Yes"
      return cmd;
    }
  }

  // Code block
  const codeBlock = output.match(/```(?:bash|sh)?\n(.+?)\n```/s);
  if (codeBlock) return codeBlock[1].trim();

  // Backticks
  const backticks = output.match(/`([^`]+)`/);
  if (backticks) return backticks[1].trim();

  return null;
}

/**
 * Classify a single option label into its permission semantics.
 * Order matters: "Yes, and don't ask again" is a remember option, not a plain
 * approve, so remember/deny checks run before the bare-approve check.
 */
export function classifyOptionLabel(label: string): OptionSemantics {
  // Normalize curly apostrophes (’ U+2019) → straight ('), so labels like
  // "Yes, and don’t ask again" match the straight-apostrophe patterns below.
  // Claude renders don’t / won’t with U+2019; without this, the remember option
  // leaked to 'approve' (a policy risk — remember must never be auto-selected).
  const l = label.toLowerCase().trim().replace(/[’‘]/g, "'");

  // approve-and-remember: broadens future auto-approval — NEVER auto-selected.
  if (/don't ask again|do not ask again|allow all|allow access to|and similar|during this session|remember/.test(l)) {
    return 'approve-and-remember';
  }
  // deny / cancel / "tell Claude what to do differently"
  if (/^no\b|^no,|tell claude|don't allow|do not allow|cancel|\(esc\)|reject/.test(l)) {
    return 'deny';
  }
  // amend / explain / edit-the-request variants (not an approval)
  if (/^edit\b|amend|explain|change (the )?prompt|give feedback/.test(l)) {
    return 'amend';
  }
  // plain approve (must be checked last so remember/deny win)
  if (/^yes\b|^yes,|^\s*yes$|^allow once|^proceed\b/.test(l)) {
    return 'approve';
  }
  return 'unknown';
}

/**
 * Parse a Claude Code permission prompt's option structure from terminal output.
 *
 * Returns null when no numbered menu is detectable (caller falls back to legacy
 * behaviour). Detects multi-select prompts (checkbox / "space to toggle") so the
 * caller can escalate rather than blind-toggle.
 */
export function parseClaudePromptOptions(output: string): PromptStructure | null {
  const tail = getLastLines(output, 20);

  // Numbered option lines: optional cursor (❯) and/or checkbox, then "N. label".
  //   "❯ 1. Yes"  /  "  2. Yes, and don't ask again ..."  /  "[x] 1. src/a.ts"
  //   "❯ 1. [ ] Option A" (checkbox after the number, AskUserQuestion multiSelect)
  // Groups: 1=cursor, 2=leading checkbox, 3=index, 4=trailing checkbox, 5=label.
  const optionRe =
    /^[ \t]*(❯)?[ \t]*(\[[ xX]\][ \t]*)?(\d+)\.[ \t]+(\[[ xX]\][ \t]+)?(.+?)[ \t]*$/gm;
  const options: PromptOption[] = [];
  const seen = new Set<number>();
  let optionHasCheckbox = false;
  let m: RegExpExecArray | null;
  while ((m = optionRe.exec(tail)) !== null) {
    const index = parseInt(m[3], 10);
    if (seen.has(index)) continue; // de-dupe wrapped/echoed lines
    seen.add(index);
    if (m[2] || m[4]) optionHasCheckbox = true;
    options.push({
      index,
      label: m[5].trim(),
      semantics: classifyOptionLabel(m[5]),
      cursor: !!m[1],
    });
  }

  // Multi-select detection: checkbox markers or explicit toggle affordance ONLY.
  // NOTE: `⎿` (U+23BF) was removed here — it is NOT a multi-select indicator but
  // Claude's generic tool-call result-tree branch glyph (e.g. "⎿  Waiting…"),
  // present above almost every tool-invocation prompt. Its presence in the 20-line
  // scan window falsely tagged clean ternary permission prompts as multi-select,
  // which made resolveApprovalOption escalate instead of firing the approve key.
  //
  // Checkbox markers count ONLY on the numbered option lines themselves (captured
  // by optionRe). Scanning the whole tail falsely matched `[ ]` / `[x]` inside the
  // echoed command body (e.g. a grep regex `'^[ ]*[a-z]+'` or a markdown checklist
  // `- [x] done`), turning a plain "1. Yes / 2. No" into multi-select → escalation.
  // The toggle-affordance hint is likewise ignored inside the `│` command box.
  const outsideBox = tail
    .split('\n')
    .filter((line) => !/^[ \t]*│/.test(line))
    .join('\n');
  const isMultiSelect =
    optionHasCheckbox || /space to (?:toggle|select)/i.test(outsideBox);

  if (options.length === 0) {
    // No numbered options — not a structured menu we can reason about.
    return null;
  }

  let kind: PromptKind;
  if (isMultiSelect) {
    kind = 'multi-select';
  } else if (options.length === 2) {
    kind = 'binary';
  } else if (options.length === 3) {
    kind = 'ternary';
  } else {
    kind = 'single-select-N';
  }

  return { kind, options };
}

/**
 * Check if output indicates waiting for input
 */
export function isWaitingForInput(output: string, cliType?: string): boolean {
  // Use the cliType-matched provider (or default) if available
  const provider = getPatternProviderFor(cliType);
  if (provider) {
    return provider.hasPermissionPrompt(output) || provider.hasQuestionPrompt(output);
  }

  // Fallback
  const lastLines = getLastLines(output, 15);
  const waitingPatterns = [
    /\(y\/n\)\s*$/,
    /\[y\/N\]\s*$/,
    /\[Y\/n\]\s*$/,
    /Esc to cancel/,
    /❯\s*\d*\.?\s*Yes/,
    /Do you want to/,
  ];

  return waitingPatterns.some(p => p.test(lastLines));
}

// ─────────────────────────────────────────────────────────────
// Helpers
// ─────────────────────────────────────────────────────────────

function getLastLines(output: string, count: number): string {
  return output.split('\n').slice(-count).join('\n');
}
