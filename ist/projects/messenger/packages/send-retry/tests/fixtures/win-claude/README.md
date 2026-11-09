Real Windows claude 2.1.317 screens (ConPTY supervisor `capture`, plain text, 80×24 + scrollback),
copied verbatim from experimental/win-dev/packages/win-messenger-poc/results (2026-11-03/04, Surface):

| file | source | what |
|---|---|---|
| idle-suggestion.txt | 09-m6-status-idle | idle box `>` + NBSP + suggestion (dim in ansi capture) |
| turn-done.txt | 114-m7b-fast-p100-1 | answered, `✻ Sautéed for 1s · done`, empty box `>` |
| busy-spinner-last.txt | 135-m7b-busy-send | spinner = last line above the box + footer `esc to interrupt` |
| busy-spinner-tip.txt | 144-m8b-reuse | spinner with a `⎿ Tip` drawn under it (spinner NOT last) |
| dialog-pointer-4.txt | 45-w-deny-cursor | Bash permission dialog, pointer on `> 4. No` |
| dialog-pointer-1.txt | 39-w-perm-write | file-write permission dialog, pointer on `> 1. Yes` |
| folded-paste-done.txt | 129-m7b-2k-p100-1 | 41-line paste answered (16 earlier turn lines in scrollback) |
| queued-busy.txt | 93-m8-while-busy | our message queued (`ctrl+x ctrl+s to send now`) behind a running turn |
