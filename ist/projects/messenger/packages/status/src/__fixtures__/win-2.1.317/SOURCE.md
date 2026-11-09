# Windows claude 2.1.317 screens (ConPTY backend)

Copied verbatim from win-dev `packages/win-messenger-poc/results/` (Surface, 2026-11-03/04,
isolated sessions; plain `capture()` text). Claude on Windows draws the prompt / option
cursor as `>` (idle box: `>` + U+00A0 before ghost text), not `❯`.

| fixture | source | state |
|---|---|---|
| dialog-folder-trust.txt | 03-m6-status-trustdialog | start-up trust dialog, focus `> No, exit` |
| idle-ghost.txt | 09-m6-status-idle | idle, `> Try "…"` |
| busy-tip-under-spinner.txt | 19-m6-status-working | busy, `⎿ Tip` lines under the spinner |
| dialog-write.txt | 39-w-perm-write | file-create permission, `> 1. Yes` (3 options) |
| dialog-bash.txt | 43-w-perm-bash1 | Bash permission, `> 1. Yes` (4 options) |
| dialog-bash-cursor-no.txt | 45-w-deny-cursor | Bash permission, cursor on `> 4. No` |
| idle-after-deny.txt | 47-w-after-deny1 | idle; transcript echo `> Use the Bash tool…` |
| busy-queued.txt | 93-m8-while-busy | busy; queued message + tip under the spinner |
| busy-spinner-last.txt | 135-m7b-busy-send | busy; spinner directly above the box |
| idle-typed-multiline.txt | 165-m7c-chk | idle; 6 typed lines in the box |
