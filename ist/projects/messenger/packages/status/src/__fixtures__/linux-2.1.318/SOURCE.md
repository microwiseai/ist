# Linux claude 2.1.318 screens (tmux)

Captured 2026-11-04 by msg-mgr-cli on an isolated tmux server (`tmux -L msgfix1104`, 80×40),
plain `capture-pane -p`; the scratch path in the banner is shortened.

| fixture | state |
|---|---|
| dialog-write.txt | Write tool, new file: heading `Create file`, `❯ 1. Yes` (3 options) |
| dialog-edit.txt | Edit tool: heading `Edit file`, diff in the dashed frame |
| dialog-overwrite.txt | Write tool, existing file: heading `Overwrite file` |

## Queue counter (parallel Read calls)

Captured 2026-11-06 by msg-mgr-status on an isolated tmux server (`tmux -L msgfix1106`, 165×50),
`claude --model haiku --permission-mode default`, plain `capture-pane -p` polled every ~40ms. Trailing blank
lines removed. `/etc/hostname`, `/etc/hosts` and `/etc/os-release` were read in one message.

| fixture | state |
|---|---|
| dialog-read-no-counter.txt | first frame: heading `Read file`, no counter yet |
| dialog-read-1of3.txt | same dialog 46ms-425ms later (measured in two runs): `1 of 3` on the heading |
| dialog-read-2of3.txt | next dialog after Enter: `2 of 3`, `Read(/etc/hosts)` |
| dialog-read-numbered-prompt-1of3.txt | as `1of3`, the user prompt in the transcript starts with `1. ` |
| dialog-read-numbered-prompt-2of3.txt | as `2of3`, same numbered prompt |
| session-read-1of2.txt | real session (smon-mgr-cli, 2026-11-04, `~/.ist/logs/regpoc/snap/…_3083.txt`): last 14 lines of the snapshot |

Two parallel Write calls did not show a counter: their dialogs opened one at a time with the input box between them.

## QA captures (`qa-1106/`)

Captured 2026-11-06 by the messenger QA session on an isolated tmux server, Claude 2.1.318. Copied unchanged, file names kept.

| fixture | state |
|---|---|
| 40-q1.txt, 41-q2.txt | two parallel Read calls on one file: `1 of 2`, `2 of 2` |
| 50-ask-f1.txt, 53-ask-f4.txt | AskUserQuestion, focus on option 1 and on option 4 (below the rule between options) |
| 60-rule-a.txt, 61-rule-b.txt | Bash with a `│ ────` line in the command, first line differs |
| 70-long-a.txt, 71-long-b.txt | 30-line Bash command, first line differs |
| 80-dup-1.txt, 81-dup-2.txt | two parallel Bash calls of one command: no counter, one after the other |
