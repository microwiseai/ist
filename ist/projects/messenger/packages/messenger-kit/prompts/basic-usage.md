# imessenger Basic Usage

`imessenger` sends messages and keys between sessions. This guide matches imessenger CLI 0.9.0.

## What Each Command Types

| Command | Types |
|---------|-------|
| `imessenger send <session> "text"` | The text and Enter |
| `imessenger send <session> "text" --no-enter` | The text only |
| `imessenger key <session> <key...>` | Special keys only (`Up`, `Down`, `Enter`, `Escape`, ...). A digit, letter or text is a usage error (exit 1) |
| `imessenger cancel <session>` | Escape, to interrupt the current task |

An Enter submits everything in the input box, including text that was already there.

## Sending a Message

```bash
imessenger send worker-1 "Find all TypeScript files in src/"
imessenger send worker-1 --file note.md   # long text; '-' reads stdin
```

`send` **does not wait for a reply**. It confirms delivery (about 5s at most) and returns.

- `Sent to <session>`: delivered (exit 0).
- `Queued at <session> (target busy)`: in the target's queue, not run yet (exit 0).
- `Not delivered ...`: exit 3. If the message is stuck in the input box, finish it with `submit`, which presses Enter only if the box holds exactly that text:

  ```bash
  printf '%s' "message" | imessenger submit <session> --text-stdin
  ```

### Text already in the input box

`send` adds to any text already in the box and submits both together. For a session where a person often receives messages, keep the message to one short line: write the content to a file and send the path.

```bash
imessenger send owner-session "Report: /path/to/report.md"
```

## Answering a Dialog

Read the dialog first, then choose from what the screen shows:

```bash
imessenger pending <session> --full
```

| To | Use |
|----|-----|
| Select with one key the screen shows | `imessenger send <session> <key> --no-enter` |
| Move, then confirm | `imessenger key <session> Down Enter` |
| Close the dialog | `imessenger key <session> Escape` |
| Answer in words (anything that is not a simple pick) | `imessenger cancel <session>`, then `imessenger send <session> "..."` |

`pending` recognizes only some dialog layouts. If it shows nothing but the session looks blocked, read the screen with `ilogsession tail <session> -n 40`. It also reports `0 pending` for a session name that does not exist.

### Keys by CLI

Tested on 2026-11-07 on real permission dialogs, for these versions only. Other versions may differ, so always decide the key from the screen.

| CLI | Key that selects | Enter after it |
|-----|------------------|----------------|
| Claude 2.1.319 | Digit | No |
| agy 1.5.0 | Digit | No |
| Copilot 1.0.105 | Digit | No. `2` opens a reason field: type the reason and Enter, or Escape |
| Codex 0.166.0 | Digit, or the letter shown | No |
| Cursor 2026.10.22 | Letter shown; digits are ignored | No. `n` opens a reason box: Enter |
| Gemini | Not tested | |

Option numbers have no fixed meaning. Check what each number means on the screen every time.

### Cautions

- **A paste is not an answer.** `--no-enter` pastes several lines and menus ignore a paste, so several lines never answer a dialog. An Enter after it confirms the focused option, whatever the text said.
- **`--no-enter` checks nothing.** With no dialog open, the key goes into the input box and still exits 0. A key the screen does not show is typed all the same. Text left in the box is submitted with the next Enter.
- **Folder trust dialogs focus `No, exit`.** Pressing Enter there ends the session. `pending` marks this `ENTER ENDS THE SESSION`. Read the menu, then move first: `imessenger key <session> Down Enter`.
- **Do not use `key --expect`.** It is accepted only for temporary compatibility and checks nothing.

## When the Target Is Waiting on a Dialog

`send` types nothing and fails with exit 5 at once. It does not wait for the dialog to close, and nothing redelivers the message later. From imessenger 0.10.0 there is no `--retry`: passing it is a usage error (exit 1).

1. Read the dialog with `pending <session> --full`.
2. If the decision is yours, answer it, then send the message again yourself.
3. If it is not, report to your upper manager.

Send again only after exit 5 (or 6), when nothing was typed. After exit 3 (`stuck` or `lost`) do not send again: the message may already be in the box or submitted. Finish a stuck message with `submit`.

## Exit Codes

| Code | Meaning |
|------|---------|
| 0 | Success. For `send --no-enter`, only that the input call worked |
| 1 | Error (usage, session not found, a non-special token given to `key`) |
| 2 | `pending`: every scanned session was unreadable |
| 3 | `send` not delivered (stuck in the input box, lost, or a dialog opened); `submit`: still in the box after Enter |
| 5 | Target waiting on a dialog; nothing typed |
| 6 | Busy: another imessenger command holds the target's input lock; nothing sent |
| 7 | `key`: no dialog open, or it closed or changed before the keys |
| 9 | `submit`: the input box does not hold exactly that text; Enter not pressed |

After exit 7, read the screen again before retrying: `key` may already have sent its earlier keys, such as `Down`.

## Tips

- Use `cancel` to interrupt, then `send` to redirect a worker.
- `key --force` skips only the open-dialog check. Use it only when you can see a dialog that detection misses.
