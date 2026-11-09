# @ist/cli-host-agy

Google Antigravity (agy) CLI host (launch + display) for `@ist/cli-host-core`.

```ts
import '@ist/cli-host-agy'                    // registerDefault(new AgyCliHost())
import { CliHostRegistry } from '@ist/cli-host-core'
CliHostRegistry.get('agy').buildCommand({ sessionId })
```

- Launch/display half of `@ist/adapters-agy` ≤0.1.1, moved verbatim.
- No detection (status patterns) or response (approval keys, startup prompts) knowledge —
  enforced by `src/__tests__/invariant.no-detection-response.test.ts`.
- Self-registers with `registerDefault`, so the legacy `@ist/adapters-agy` superset
  (registered with `register`) always wins regardless of import order.

## Launch defaults (0.1.1)

- `--settings '{"altScreenMode":"never"}'` — session-only (agy does not persist it). Keeps the
  conversation inline so scrollback/logs keep the full transcript even if the user's
  `settings.json` says `"always"`. `clearScrollbackOnResize` is **not** passed: agy's default
  `true` re-prints the conversation on resize with no loss and no duplicates (win-agy-poc §5).
  Skipped when the caller passes `--settings` in `extraArgs`; `new AgyCliHost({ sessionSettings: null })` disables it.
- win32: if `agy` is not on PATH (installer PATH reaches only new terminals), argv[0] falls back
  to `%LOCALAPPDATA%\agy\bin\agy.exe` when it exists.

## Known limitation: `--conversation <new uuid>`

agy ignores an unknown id (`Conversation <id> not found, ignoring --conversation flag`) and
creates its own conversation id. A freshly generated `sessionId` is therefore **not** resumable.
`findAgyConversationsSince(startMs)` lists conversation ids created after launch
(`~/.gemini/antigravity-cli/conversations/<id>.db`, newest first) so the session launcher can
record the real id and pass `--conversation <real id>` only on resume. (Launcher wiring is outside
this package.)
