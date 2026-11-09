#!/usr/bin/env node

/**
 * @ist/messenger-cli - imessenger command
 *
 * Session-to-session messaging CLI.
 * Uses modular packages: basic, status
 */

import { basename, join, dirname } from 'path'
import { readFileSync } from 'fs'
import { readFile, stat } from 'fs/promises'
import { SessionResolver, tmux, eventLog, type EventScopeContext } from '@ist/basic-messenger'
import { sendWithRetry, submitIfBox, detectDialog, claudeBox } from '@ist/send-retry'
import { acquireInputLock } from './inputLock.js'
import { isSessionWaiting, capturePaneText, parseDialog } from '@ist/messenger-status'
import { cancelOnly, linuxCancelIo, type CancelIo } from './cancel.js'
import { tmuxKeyDeps, backendKeyDeps, EXIT_EXPECT_MISMATCH, type KeyDeps } from './keyCommand.js'
import { parseArgs } from './args.js'
import { runCommand, isInputCommand, EXIT_NOT_DELIVERED, EXIT_BOX_MISMATCH, SEND_FILE_MAX_BYTES, type CommandDeps } from './commands.js'
import { guessCallerFromAncestors, linuxProc } from './callerGuess.js'
import { readLive, resolveIdentity, EXIT_GATE_DENIED } from './escalationGate.js'
import { realLiveIo, realIdentityIo, readApprovalConfig, consumeStableAllow } from './gateIo.js'
import { runSig } from './sigCommand.js'
import { runPending } from './pendingCommand.js'
import { sessionCli } from './sessionMeta.js'

const pkg = JSON.parse(readFileSync(join(dirname(__dirname), 'package.json'), 'utf-8'))
const VERSION: string = pkg.version

/** Get CLI name from argv */
function getBinName(): string {
  return basename(process.argv[1] || 'imessenger').replace(/\.js$/, '')
}

// Exit codes
const EXIT = {
  SUCCESS: 0,
  ERROR: 1,
  NOT_DELIVERED: EXIT_NOT_DELIVERED, // 3
  BOX_MISMATCH: EXIT_BOX_MISMATCH, // 9
  REJECTED_WAITING: 5,
  BUSY: 6,
  NO_DIALOG: 7,
  EXPECT_MISMATCH: EXIT_EXPECT_MISMATCH, // 8
  GATE_DENIED: EXIT_GATE_DENIED, // 10
}

/** Whole stdin as UTF-8; '' when stdin is a terminal (nothing piped). */
async function readStdin(): Promise<string> {
  if (process.stdin.isTTY) return ''
  const chunks: Buffer[] = []
  for await (const c of process.stdin) chunks.push(typeof c === 'string' ? Buffer.from(c) : c)
  return Buffer.concat(chunks).toString('utf-8')
}

/**
 * Key / capture binding: Linux = direct tmux argv (unchanged); win32 = basic-messenger primitives
 * (terminal-backend ConPTY: `m1` ↔ `ist--m1`, never boots a supervisor, unreachable = no session).
 */
function keyDepsFor(s: string): KeyDeps {
  return process.platform === 'win32'
    ? backendKeyDeps(s, { sendKey: tmux.sendKey, sendLiteral: tmux.sendLiteral, capturePane: tmux.capturePane })
    : tmuxKeyDeps(s)
}

/** cancel: Linux = v0.7.3 argv (exact-match =X / =X:, unchanged); win32 = basic primitives (self-accounting). */
function cancelIo(): CancelIo {
  if (process.platform !== 'win32') return linuxCancelIo((k) => eventLog.current()?.addKeys(k))
  return {
    hasSession: tmux.hasSession,
    sendEscape: tmux.sendEscape,
    capture: tmux.capturePane,
    sleep: (ms) => new Promise((r) => setTimeout(r, ms)),
  }
}

/** Real dependencies of the input commands (see commands.ts). */
export function realDeps(): CommandDeps {
  const resolver = new SessionResolver()
  return {
    resolve: (target) => resolver.resolve(target),
    submitIfBox: (s, text, opts) => submitIfBox(s, text, opts),
    sessionCli: (name) => sessionCli(name),
    readStdin,
    readFile: async (p) => {
      // Size first (QA L5): never read a huge file into memory just to refuse it
      const st = await stat(p)
      if (st.size > SEND_FILE_MAX_BYTES) throw new Error(`file is ${st.size} bytes (max ${SEND_FILE_MAX_BYTES})`)
      return readFile(p, 'utf-8')
    },
    isSessionWaiting,
    sendWithRetry: (s, text, opts) => sendWithRetry(s, text, opts),
    cancelOnly: (s, opts) => cancelOnly(cancelIo(), s, opts),
    tmux,
    keyDeps: keyDepsFor,
    capture: (s) => keyDepsFor(s).capture(),
    detectDialog,
    boxText: (pane) => claudeBox(pane)?.text ?? null,
    sleep: (ms) => new Promise((r) => setTimeout(r, ms)),
    lock: (s, opts) => acquireInputLock(s, opts),
    gate: {
      live: () => readLive(realLiveIo()),
      identity: async () => resolveIdentity(process.ppid, await realIdentityIo()),
      config: () => readApprovalConfig(),
      consume: (entry, now) => consumeStableAllow(entry, now),
      now: () => Date.now(),
    },
    callerSources: { env: process.env, parentGuess: () => guessCallerFromAncestors(process.ppid, linuxProc, eventLog.guessIstCaller) },
    cliVer: VERSION ?? null,
    scope: (ctx, fn) => eventLog.scope(ctx as unknown as EventScopeContext, fn),
    out: (line) => console.log(line),
    err: (line) => console.error(line),
  }
}

export async function main() {
  const args = process.argv.slice(2)

  if (args.length === 0 || args[0] === 'help' || args[0] === '--help' || args[0] === '-h') {
    printUsage()
    process.exit(EXIT.SUCCESS)
  }

  if (args[0] === 'version' || args[0] === '--version' || args[0] === '-v') {
    console.log(`${getBinName()} v${VERSION}`)
    process.exit(EXIT.SUCCESS)
  }

  const command = args[0]

  // Commands that type into a session: one event-log line each. The line is
  // written when runCommand resolves, so exiting right after is safe. The
  // explicit exit is needed: the detector connection keeps the loop alive.
  if (isInputCommand(command)) {
    let code: number
    try {
      code = await runCommand(command, args.slice(1), realDeps())
    } catch (error) {
      console.error('Error:', error instanceof Error ? error.message : error)
      code = EXIT.ERROR
    }
    process.exit(code)
  }

  try {
    switch (command) {
      case 'list':
      case 'discover': {
        // No options: reject stray --xxx instead of ignoring it
        const parsed = parseArgs(args.slice(1))
        if ('error' in parsed) {
          console.error(parsed.error)
          console.error(`Usage: imessenger ${command}`)
          process.exit(EXIT.ERROR)
        }
        await (command === 'list' ? handleList() : handleDiscover())
        break
      }

      case 'pending': {
        const r = await runPending(args.slice(1), { listSessions: tmux.listSessions, capture: (s) => capturePaneText(s), parseDialog })
        for (const l of r.out) console.log(l)
        for (const l of r.err) console.error(l)
        process.exit(r.code)
      }

      case 'sig': {
        const r = runSig(args.slice(1))
        if (r.code === 0) console.log(r.out)
        else for (const l of r.err) console.error(l)
        process.exit(r.code)
      }

      default:
        console.error(`Unknown command: ${command}`)
        printUsage()
        process.exit(EXIT.ERROR)
    }
  } catch (error) {
    console.error('Error:', error instanceof Error ? error.message : error)
    process.exit(EXIT.ERROR)
  }
  // Explicit exit: a terminal-backend / detector connection opened by a dependency (e.g. a TLS
  // socket) must not keep the process alive after the output is written.
  process.exit(EXIT.SUCCESS)
}

/**
 * Handle list command
 */
async function handleList() {
  const resolver = new SessionResolver()
  await resolver.discover()
  const sessions = resolver.list()

  if (sessions.length === 0) {
    console.log('No sessions found.')
    return
  }

  console.log('Available sessions:')
  for (const s of sessions) {
    console.log(`  ${s.name}`)
    console.log(`    tmux: ${s.tmuxSession}`)
    console.log()
  }
}

/**
 * Handle discover command
 */
async function handleDiscover() {
  const resolver = new SessionResolver()
  const discovered = await resolver.discover()

  if (discovered.length === 0) {
    console.log('No new sessions found.')
  } else {
    console.log(`Discovered ${discovered.length} session(s):`)
    for (const s of discovered) {
      console.log(`  - ${s.name} (${s.tmuxSession})`)
    }
  }
}

function printUsage() {
  const cmd = getBinName()
  console.log(`
${cmd} v${VERSION} - Session-to-session messaging

USAGE:
  ${cmd} send <session> <message>         Send message to session
  ${cmd} submit <session> --text-stdin   Press Enter only if the input box holds
                                          exactly the stdin text (see SUBMIT)
  ${cmd} cancel <session>                Interrupt session (Escape)
  ${cmd} key <session> <key...>          Press keys in an open dialog (see KEY below)
  ${cmd} sig "<command>"                  smon target signature (see SIG)
  ${cmd} pending [session|pattern ...]   Show open dialogs, read-only (see PENDING)
  ${cmd} list                             List sessions
  ${cmd} discover                         Auto-discover sessions

OPTIONS for send:
  --file <path>         Read the message from a file ('-' = stdin) instead of
                        the command line (long texts; Windows limits a command
                        line to about 8KB). Trailing line breaks are dropped.
  --skip-verify         Skip delivery verification (verify is on by default)
  --kind <kind>         Message classification for the event log
  --                    End of options: everything after it is message text,
                        even words starting with '--'

  send does not wait for a reply (fail-fast, about 5s at most). It pastes,
  presses Enter ONCE, then watches the input box for 3s. If the message stays
  in the box (use submit to finish it), never appears, or the box already holds
  other text, send prints "Not delivered" and exits 3.
  For CLIs whose input box cannot be read, delivery is not confirmed (exit 0).
  --skip-verify skips the check after Enter.

SUBMIT:
  printf '%s' "<message>" | ${cmd} submit <session> --text-stdin [--sha12 <12hex>] [--json]

  For a message that send left in the input box (send exit 3). Checks the screen
  once: if no dialog is open and the input box holds exactly this text, presses
  Enter once and watches whether it was accepted. No retries, no waiting.
  --text-stdin          Required. The original message is read from stdin
                        (never stored; the log keeps only len/sha12)
  --sha12 <12hex>       Refuse (exit 1) unless the stdin text has this sha12
  --json                Print one JSON line on stdout:
                        {"outcome","boxState","stage","exit","reason"}
  Exit: 0 submitted, 3 still in the box after Enter, 5 dialog open,
        9 box holds something else (empty / other text / extra text),
        1 no session, bad args, or the input box cannot be read.

EVENT LOG (send, submit, cancel, key, approve, approve-key):
  Each command writes one line to ~/.ist/logs/messenger-events/<UTC date>.jsonl
  --from <session>      Sending session (default: $IST_MESSENGER_FROM, then
                        the current tmux session)
  --caller <name>       Calling program (default: $IST_MESSENGER_CALLER, then
                        a guess from the parent process)
  IST_MESSENGER_EVENTLOG=0 disables the log.

UNKNOWN OPTIONS:
  Every command accepts only the options listed here. Any other --xxx token
  (e.g. --no-wait) is a usage error (exit 1) and nothing is sent. To send text
  that starts with '--', put it after '--'.

KEY:
  ${cmd} key <session> <key...> [--expect "<option text>"]
                [--expect-command "<command text>"] [--force]

  Read the dialog text first (escalation / screen), then choose the keys
  yourself. Option numbers and meanings differ per dialog; some menus have no
  numbers and move only with Up/Down. For anything that is not a simple pick,
  cancel the dialog and answer in words: ${cmd} cancel <s>; ${cmd} send <s> "...".

  Keys are sent in order. No Enter is added.
    tmux key names        Up Down Left Right Enter Escape Tab BTab BSpace Space
                          Home End PageUp PageDown Delete F1..F12, C-x, M-x, S-x
                          (case-insensitive: enter = Enter)
    anything else         typed as literal text (e.g. 2, y)

  --expect "<text>"     Check the screen before the confirming key and stop if
                        the text is not there (case-insensitive substring):
                          - before the first Enter: the focused line (❯/›)
                          - no Enter, last key is a number N: option line "N."
                          - otherwise, before the last key: the focused line
                        On mismatch the confirming key is not sent (exit 8) and
                        the focused line and choices are printed on stderr.
                        Keys before it (e.g. Down) have already been sent.
  --expect-command "<text>"
                        The dialog's command block (the framed command, not the
                        description above it) must contain <text>. Whitespace
                        and '│' are ignored (screen wrapping does not matter);
                        case-sensitive. Checked on the start screen (mismatch:
                        exit 8, nothing sent) and again before the confirming
                        key, together with --expect (both must match).
  --force               Skip ONLY the open-dialog detection (default: refuse
                        with exit 7, nothing sent). --expect, --expect-command,
                        the dialog pin and the escalation gate still apply.

  Before the confirming key the dialog must still be the one on the start
  screen (same fingerprint); if it closed or changed, the confirming key and
  later keys are not sent (exit 7).

  ESCALATION GATE: when smon escalated the dialog (~/.ist/smon/live, verdict
  deny / uncertain), only smon and the approvers in istate global
  'approval-approvers' may press keys there; everyone else gets exit 10.
    uncertain   approvers, with --expect-command, if the on-screen command
                is the escalated one (same sig)
    deny        a human; an approver only with a matching, unexpired, unused
                stableAllow entry (session + sig), which is then marked used
    smon down   (no fresh live file) a command dialog: smon / approvers only
  Escape alone (reject) is never gated. The caller is identified from the
  process tree (tmux pane / smon daemon), not from --from / --caller / env.
  This prevents mistakes; it is not a security boundary.

SIG:
  ${cmd} sig "<command>" [--json]
  Print the smon target signature of a command (ts1:<16 hex>; whitespace and
  '│' ignored), e.g. for a stableAllow entry. --json: {"sig","normalized"}.

PENDING:
  ${cmd} pending [session|pattern ...] [--json] [--full] [--exit-code]
  Read-only: lists the dialogs open in the sessions (default: every ist--
  session; '*' matches any run of characters). Screen only, no lock, no log.
  --json       {"pending":[{session,tmuxSession,dialog}],"scanned","unreadable"}
  --full       whole command block (default: first 2 lines)
  --exit-code  exit 3 when at least one dialog is pending (2: nothing pending
               but some sessions unreadable)
  Exit: 0 done, 1 usage error, 2 every scanned session unreadable, 3 pending
  (--exit-code only).

DEPRECATED (still work, print a warning on stderr; use key):
  ${cmd} approve <session> [option] [--force]       option + Enter
  ${cmd} approve-key <session> <keys> [--named] [--enter] [--force]
  Both are always refused (exit 10) on a dialog smon escalated.

EXIT CODES:
  0    Success
  1    Error
  3    Not delivered (send: the message stayed in the input box after every
       Enter, never appeared there, or a dialog opened; submit: still in the
       box after Enter; see stderr)
  5    Rejected (target waiting on a permission/selection dialog; nothing typed)
  6    Busy (another imessenger command holds the target's input lock;
       waited 3s, send/submit 45s, or $IST_MESSENGER_LOCK_WAIT_MS; nothing sent)
  7    No dialog (key/approve/approve-key: no open permission/selection
       dialog detected, or state undeterminable, or the dialog closed or
       changed before the keys (re-checked right before); nothing sent)
  8    Expect mismatch (key --expect: the expected text is not on the
       focused/option line; --expect-command: the command block does not
       contain the text; the confirming key and later keys not sent)
  9    Box mismatch (submit: the input box is empty or holds other/extra text;
       Enter not pressed)
  10   Gate denied (the dialog was escalated by smon, or smon is down and it
       is a command dialog: only smon / approvers may answer; nothing sent)

EXAMPLES:
  ${cmd} send worker "Do the task"
  ${cmd} send worker -- "--dry-run is the flag to use"   # text starting with --
  ${cmd} cancel worker                       # Interrupt current task
  ${cmd} key worker 2 --expect "Yes"         # Claude Code: digit picks option 2
  ${cmd} key worker Down Enter --expect "Yes, I trust"  # menu without numbers
  ${cmd} key codex-worker y                  # codex: 'y', no Enter
  ${cmd} key worker Escape                   # close the dialog
  ${cmd} key worker 1 --expect "Yes" --expect-command "glpkg publish beta"
  ${cmd} sig "glpkg publish beta"            # ts1:… for a stableAllow entry
`)
}

main()
