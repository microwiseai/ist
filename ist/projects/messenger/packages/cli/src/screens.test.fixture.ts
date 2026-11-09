/** Test screens shared by the unit tests (not shipped: the package excludes dist/**\/*.test.*). */

export const DASH = '╌'.repeat(60)
export const RULE = '─'.repeat(60)

/** The publish dialog of the 2026-10-31 escalation (smon-mgr-sbot) */
export const PUBLISH_DIALOG = [
  'some transcript',
  RULE,
  ' Bash command',
  ' Publish sbot 2.6.11 without pushing',
  DASH,
  ' glpkg publish --push false 2>&1 | tail -8',
  DASH,
  ' This command requires approval',
  '',
  ' Do you want to proceed?',
  ' ❯ 1. Yes',
  '   2. Yes, and don’t ask again for: glpkg publish *',
  '   3. No',
  '',
  ' Esc to cancel · Tab to amend',
  '',
].join('\n')

/** Another command dialog with the same options ("Yes") */
export const OTHER_DIALOG = PUBLISH_DIALOG
  .replace('glpkg publish --push false 2>&1 | tail -8', 'git push --force origin main')
  .replace('Publish sbot 2.6.11 without pushing', 'Force push')

/**
 * Windows claude folder-trust dialog, cursor '>' (win-dev Surface e2e 2026-11-04 17:53,
 * results/surface/20261104-175330/s3-messenger 08-first-state / 10-idle: messenger-status tail).
 */
export const WIN_TRUST_NO = " C:\\Users\\sisun\n\n Quick safety check: Is this a project you created or one you trust? (Like your\n own code, a well-known open source project, or work from your team). If not,\n take a moment to review what's in this folder first.\n\n Claude Code'll be able to read, edit, and execute files here.\n\n Security guide\n\n > No, exit\n   Yes, I trust this folder\n\n Enter to confirm · Esc to cancel"
/** The same dialog after Down: '>' on "Yes, I trust this folder" */
export const WIN_TRUST_YES = " C:\\Users\\sisun\n\n Quick safety check: Is this a project you created or one you trust? (Like your\n own code, a well-known open source project, or work from your team). If not,\n take a moment to review what's in this folder first.\n\n Claude Code'll be able to read, edit, and execute files here.\n\n Security guide\n\n   No, exit\n > Yes, I trust this folder\n\n Enter to confirm · Esc to cancel"
/** Windows numbered permission dialog with the '>' cursor */
export const WIN_NUMBERED = [
  '─'.repeat(60),
  ' Bash command',
  '   npm test',
  ' Do you want to proceed?',
  ' > 1. Yes',
  '   2. No',
  '',
  ' Esc to cancel',
].join('\n')
/** Transcript with a user prompt line '> 1. fix it' and an idle input box: NOT a dialog */
export const WIN_TRANSCRIPT_PROMPT = [
  '> 1. fix it',
  '● Done.',
  '─'.repeat(60),
  '> ',
  '─'.repeat(60),
  '  ? for shortcuts',
].join('\n')
