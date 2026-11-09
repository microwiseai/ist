# Real permission dialogs, `capture-pane -e` (ANSI) — Claude Code 2.1.156

Copied verbatim (byte-identical, read-only) from
`ist-detector/experimental/claude-vision-detector/src/__fixtures__/`
(repo `ist.detector.claude-vision-detector`, fixtures added in fc92031, 2026-06-04;
identical copies in `experimental/detector-compare/src/__fixtures__/`).

| file | dialog |
| --- | --- |
| waiting-permission.ansi.txt | Bash, 2 options, "changes directory before running git" warning |
| waiting-permission-bash.ansi.txt | Bash, 2 options |
| waiting-permission-multiopt.ansi.txt | Bash, 3 options ("Yes, and don't ask again") |
| idle-done-summary.ansi.txt | Bash, 2 options, "Contains expansion"; name is a misnomer (see the upstream README footnote) — the screen is an open permission dialog with a dim diff gutter above it |

Used by `src/screen.ansi.test.ts` (raw → stripDim → detectDialog / isSessionWaiting).
