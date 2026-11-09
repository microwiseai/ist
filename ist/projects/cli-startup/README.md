# @ist/cli-startup

Answers CLI startup prompts (folder trust, update, …) by polling the screen and sending a
response when a handler's pattern matches. Handlers come from the adapters
(`adapter.getStartupPromptHandlers()`); this package only runs the loop.

Since **0.3.0** it runs no terminal command itself (no tmux). The caller injects terminal
access as `options.io`, so it works the same on Linux (tmux) and Windows (ConPTY).

## io contract (caller → this package)

```ts
interface StartupIO {
  capture(): Promise<string>                 // PLAIN screen text + recent scrollback
  typeText(text: string): Promise<void>      // type literally, no Enter
  pressKeys(keys: string[]): Promise<void>   // named keys, in order
}
```

With `@ist/terminal-backend/v1` (`b`, logical session `name`) — 1:1, no adaptation needed:

```ts
import { processStartupPrompts } from '@ist/cli-startup'

const result = await processStartupPrompts(name, adapter.getStartupPromptHandlers?.() ?? [], {
  io: {
    capture: async () => (await b.capture(name, { history: 50, onError: 'empty' })).text,
    typeText: (t) => b.typeText(name, t),
    pressKeys: (k) => b.pressKeys(name, k),
  },
})
```

- `capture` must return **plain text** (`.text`, not `.ansi`). A failure should resolve to `''`;
  a throw is tolerated and counted as an empty screen (loop continues).
- `typeText` / `pressKeys` errors propagate to the caller.
- Missing or incomplete `io` (with ≥1 handler) → `TypeError`. The 0.3.0-beta.0 shape
  `{ capture, respond }` is **not** accepted.
- Requires `input.keyNames` on ConPTY (supervisor with `hello`); without it the backend
  refuses `pressKeys` with `CapabilityUnsupportedError`.

## Handler contract (adapters → this package)

```ts
interface StartupPromptHandler {
  pattern: RegExp            // tested against the normalized plain-text screen
  response: string | { text?: string; keys?: string[] }
  description: string
  delayAfter?: number        // ms after responding, default 500
  requireSelection?: boolean // also require a numbered selection line (see below)
  confirmIfStillShown?: string[] // 0.3.1: keys pressed only if the prompt is still the live one
}
```

| `response` | io calls |
|---|---|
| `'1'` (string, legacy) | `typeText('1')`, `pressKeys(['Enter'])` |
| `''` | `pressKeys(['Enter'])` |
| `{ keys: ['Down', 'Enter'] }` | `pressKeys(['Down', 'Enter'])` — **no implicit Enter** |
| `{ text: 'y', keys: ['Enter'] }` | `typeText('y')`, `pressKeys(['Enter'])` |
| `{}` / empty | `TypeError` before the first capture |

Key names are terminal-backend v1's (`Enter`, `Escape`, `Up`, `Down`, `Left`, `Right`, `Tab`,
`BTab`, `Space`, `BSpace`, `C-c`, `F1`…). Aliases mapped here: `Esc`→`Escape`,
`ArrowUp/Down/Left/Right`→`Up/Down/Left/Right`, `Return`→`Enter`. Unknown names are rejected by
the backend (`InvalidOptionError`). Examples: agy trust box (unnumbered) → `{ keys: ['Enter'] }`;
pick the 2nd option → `{ keys: ['Down', 'Enter'] }`.

Handlers are tried in order; the first match wins and the loop ends
(`maxAttempts` 10 × `checkInterval` 1500 ms by default).

**0.3.1 — stale prompts.** A matching handler is skipped when another handler's prompt starts
after its match ends (the screen moved on; the older prompt is scrollback). Overlapping matches
of the same prompt region still go by list order.

**0.3.1 — `confirmIfStillShown`.** For menus where a digit commits in new CLI versions but only
moves the cursor in old ones: send the digit alone (`{ text: '1' }`), and set
`confirmIfStillShown: ['Enter']`. After `delayAfter` the screen is captured again and the keys are
pressed only if the prompt is still live: its last match is within the last
`CONFIRM_TAIL_LINES` (12) non-empty lines, no other handler's prompt appears after it, and the
bottom-most cursor line (`❯`/`›`/`>`) is still a numbered choice. So the Enter never lands on the
next screen.

**Built-in codex handlers (0.3.1, codex 0.166):** daemon window
`Background server has incompatible feature settings` → `1` (Run without daemon; `2` changes the
shared daemon and is never chosen); update → `2` (Skip; the default `1. Update now` must never get
an Enter); trust → `1` for both `Trust this folder? … 1. Trust and continue` (0.166) and
`Do you trust the contents … 1. Yes` (older). All digit-only + `confirmIfStillShown: ['Enter']`.

## Screen rules

- Matching is on **plain text, tmux-style**: before testing, the captured text is normalized
  (`normalizeScreen`): ANSI removed with `ESC[nC` turned into n spaces, NBSP → space, CRLF → LF.
- `SELECTION_LINE = /^\s*[❯›>]\s*\d+[.)]\s/m` — a cursor marker (`❯`, `›`, or Windows claude's
  `>`+NBSP) **only** directly before a numbered choice (`1.` / `1)`). An echoed user line
  `> …` or the claude survey `1: Bad 2: Fine …` does not count. Exported with
  `hasNumberedSelection(screen)`; a handler opts in with `requireSelection: true`.

## Deprecated

`handleStartup(session, cliType, options)` / `hasHandlers` / `registerHandlers` use a built-in
registry (codex, cursor). Prefer adapter handlers with `processStartupPrompts`.
