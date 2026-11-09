/**
 * Built-in protection: commands that change smon's own approval rules always go
 * to a human (owner decision 2026-10-10, after `smon pass add` passed through the
 * legacy fleet pattern `^smon `).
 *
 * They are HOLD entries at fleet scope that the provider puts in front of every
 * passbook view. Passbook conflict rule: block > hold > pass no matter how narrow the
 * pass, and a passbook hold outranks legacy rules / SAFE / built-in messaging in the
 * gate (smon-approval deterministicGate). So no pass entry can approve them:
 * not legacy_*, not a fleet entry, not a session entry.
 *
 * `cmd:` matching uses program words (wrappers like env/timeout and options are
 * dropped), so `timeout 5 smon pass add --scope fleet cmd:x` is caught as well.
 * Accepting a request is `smon pass add --from-request <id>` and is covered by `pass add`.
 *
 * Covered: smon pass add|hold|block|remove|migrate; the deprecated aliases
 * smon allow add|deny|remove; and the old `smon rules` write subcommands
 * (older installs).
 * Not covered: read-only commands (pass list|explain|report, rules list|explain) and
 * `smon pass request` (workers ask their manager; it grants nothing).
 */
import type { PassEntry as ApprovalEntry } from '@ist/smon-approval'

export const PROTECTED_COMMANDS: readonly string[] = [
  'smon pass add',
  'smon pass hold',
  'smon pass block',
  'smon pass remove',
  'smon pass migrate',
  'smon allow add',
  'smon allow deny',
  'smon allow remove',
  'smon rules add',
  'smon rules deny',
  'smon rules remove',
]

/**
 * The same commands started through a launcher, which `cmd:` program words do not
 * strip: `npx smon …`, `npx @ist/smon-cli …`, `node …/smon-cli/dist/index.js …`
 * (legacy patterns such as `^(pnpm|npm|npx|yarn) ` and `^node /home/…/` would pass them).
 * Anchored at the start of a segment, so a message that merely mentions the command
 * (`imessenger send x "smon pass add …"`) is not held.
 */
export const PROTECTED_LAUNCHER_RE =
  '^\\s*([A-Za-z_][A-Za-z0-9_]*=\\S*\\s+)*((npx|pnpm\\s+exec|pnpm\\s+dlx|yarn)\\s+(-\\S+\\s+)*|node\\s+(-\\S+\\s+)*)?' +
  '\\S*(smon|smon-cli|smon-cli/dist/index\\.js)\\s+(-\\S+\\s+)*' +
  '(pass\\s+(add|hold|block|remove|migrate)|allow\\s+(add|deny|remove)|rules\\s+(add|deny|remove))\\b'

export const PROTECT_ID_PREFIX = 'builtin_protect_'

/** The built-in hold entries (fresh objects each call). */
export function protectedEntries(): ApprovalEntry[] {
  const base = {
    scope: { kind: 'fleet' as const },
    effect: 'hold' as const,
    by: 'smon',
    at: new Date(0).toISOString(),
    note: 'built-in: changes approval rules — a human decides',
    from: 'builtin:protect',
  }
  return [
    ...PROTECTED_COMMANDS.map((cmd, i) => ({ ...base, id: `${PROTECT_ID_PREFIX}${i}`, match: { cmd } })),
    { ...base, id: `${PROTECT_ID_PREFIX}launcher`, match: { re: PROTECTED_LAUNCHER_RE } },
  ]
}

export function isProtectedEntry(e: { id: string }): boolean {
  return e.id.startsWith(PROTECT_ID_PREFIX)
}

export function isLegacyEntry(e: { id: string; from?: string | null }): boolean {
  return e.from === 'legacy:allow-patterns' || /^legacy_\d+$/.test(e.id)
}
