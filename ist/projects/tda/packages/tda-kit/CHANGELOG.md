# Changelog

## 0.13.1

- deps: `@ist/sesh` `^0.9.0` → `^0.12.0`, `@ist/loggable-cli` `^0.1.18` → `^0.2.0`. On 0.x, `^` does not reach the next minor, so the old ranges pulled installs back to sesh 0.9.0 / loggable-cli 0.1.18 under the `@ist/beta` pins (sesh 0.12.0, loggable-cli 0.2.0).
- tda-manager/tda-worker startup: the fallback condition is now "No `architecture/README.md`", covering a folder that exists without a README.

## 0.13.0

- Context management moves from state to architecture (owner decision): tda-manager/tda-worker now start by reading `architecture/README.md` + the `decisions/` list and record structure/decisions there (committed; rules deferred to `architecture-docs`). Past conversation and progress come from `ilogsession` and `git log`, so saving for a restart or end of day is unnecessary by default; other sessions are told via `imessenger`.
- State reduced to short-lived runtime values not recoverable elsewhere, `--ttl` required; the existing-state check is a secondary startup step and values are treated as claims as of writing. Removed "personal notes / WIP → `istate set`" and the `handoff-<topic>` example (profiles, worker-management "State Scope Discipline"). Unchanged: `manager` key via `itda start`, owner-approved `global --durable`.
- `imessenger send` no longer described as waiting for a response (tda-manager, worker-management); tda-manager: completion comes from smon's [IDLE]/waiting notification, confirmed with `ilogsession tail`.

## 0.12.1

- deps: `@ist/messenger-cli` `^0.7.0` → `^0.8.2`. `^0.7.0` kept installs on 0.7.x; 0.8.2 (send-retry 0.5.2,
  owner decision 2026-11-04) pastes onto an input box that already holds other text (a human draft) and submits
  both with one Enter, instead of refusing; a dialog still refuses, a stuck message of our own is still Entered
  once without a second paste.

## 0.12.0

Stable release of 0.12.0-dev.0 (content unchanged; dependency moved to the stable @ist/tda).

- deps: `@ist/tda` `^0.1.10` → `^0.1.11` (ships `itda start`). `^0.1.10` was satisfied by the old
  0.1.10 without it, so `skit install` kept that; `^0.1.11` makes the default install upgrade it.
  (0.12.0-dev.0 used `^0.1.11-dev.1792992299655`.)

- Worker/manager creation is now one line: `itda start <name> --worker-of <mgr> [-w <repo>]` / `itda start <name> -w <path>` (launches detached + records `istate manager`) — profiles/tda-manager.md, prompts/worker-management.md (examples, Full Example), README. The `isesh start … -d` + `istate set manager …` two-step remains as a documented fallback.
- tda-manager allowedTools: add `Bash(itda:*)`.
- `--manager -w <path>` documented (one line) for the rare case of creating a manager from inside a manager.
- CLI type selection (worker-management.md) now uses `itda start … --cli <type>`; notes that `--cli` on a restart permanently changes the stored CLI.

### Changed (behavior, from the `@ist/tda` release this depends on)
- `itda tree` / `itda stop` match workers by istate `manager` first (name prefix = fallback): `itda stop <prefix>` no longer also stops workers that merely share the name prefix.
- Inside a tda-manager session, `itda start <name> -w <repo>` creates a **worker** of that manager (examples still pass `--worker-of` explicitly); creating a manager from there needs `--manager`.

## 0.11.0

Stable release of the 0.11.0-dev.0–dev.8 line (content = dev.8 + istate range fix).

- State CLI: `isesh state` → standalone `istate` everywhere (dev.0, dev.6); worker creation is `isesh start ... -d` + `istate set manager <mgr> --session <worker>`.
- Manager self-watch via `smon watch -n {{SESSION_NAME}} -d`, toggled by smon `selfWatch` (dev.1).
- Workspace rules: 1 repo = 1 package, only concurrent edits of one repo forbidden; no worktree/tmp clones/links; cross-package needs reported to Manager (dev.2, dev.3, dev.8).
- Decoupled from other kits: only `skit prompt show conventions` (if available) by name; `quality-check` → `complete-gate`; allowedTools/hook cleanup (`npm-guard`, `glpkg`, `mwd-lint`, `git-nested` removed; `istate` added) (dev.8).
- Messenger details moved out to messenger-kit (dev.5).
- deps: `@ist/istate` `^0.6.0` (stable) (replaces retired `@ist/sesh-state`); `@ist/sesh` `^0.9.0`, `@ist/tda` `^0.1.10`, `@ist/messenger-cli` `^0.7.0`, `@ist/loggable-cli` `^0.1.18`.
- `imessenger send --kind` guidance from dev.9 reverted (log-only field, no functional effect).

## 0.11.0-dev.9

- Docs: `imessenger send` now always carries `--kind request|notify|report|answer` (tda-manager "Send task", tda-worker manager contact, worker-management examples + kind table).

## 0.11.0-dev.8

- Decouple from other kits (tda-kit stands alone): profiles/prompts point only to `skit prompt show conventions` (if available) by name; removed @ist/mwd-kit / mwd-kit `core` / `glpkg publish dev` / `smon-usage` / mwd-lint references. Principles kept (one repo = one session at a time, no worktree/tmp clones/links, report unpublished cross-package needs to Manager); release mechanics deferred to conventions.
- Rename prompt `quality-check` → `complete-gate` (name clash with @ist/qa-kit); tda-worker: "Before reporting [COMPLETE], run `skit prompt show complete-gate`".
- allowedTools: tda-manager + `Bash(istate:*)`, − `Bash(git-nested:*)`; tda-worker/reviewer − `Bash(glpkg:*)`, `Bash(mwd-lint:*)`, `Bash(git-nested:*)`.
- Removed `npm-guard` hook from tda-manager/tda-worker/reviewer.

## 0.11.0-dev.7

- deps: `@ist/sesh-state` (retired) → `@ist/istate` `^0.6.0-dev.1792821165725` — fixes skit install EEXIST on `bin/istate`. worker-management.md source note updated.

## 0.11.0-dev.6

- isesh state graduation (@ist/sesh 0.10.0-dev removes `isesh state` and `isesh start --state`): worker creation is now `isesh start ... -d` then `istate set manager <mgr> --session <worker>` (tda-manager.md, worker-management.md incl. examples/Full Example). Dropped `isesh state` fallback wording (tda-manager.md, tda-worker.md, worker-management.md) — `istate` only.
- deps: `@ist/sesh` → `^0.9.0` (stable).

## 0.11.0-dev.5

- Docs: drop messenger details from tda-kit (messenger usage is owned by messenger-kit). Removed `imessenger approve` examples/sections and the "Messenger Usage" section from `profiles/tda-manager.md` and `prompts/worker-management.md` (cancel/approve sections, approve step in Full Example). Kept only the `imessenger send` task-assignment line in the TDA flow; `Bash(imessenger:*)` allowlist unchanged.

## 0.11.0-dev.4

- deps: align to registry latest — 낡은 범위(^0.5.0 등)가 skit install 시 전역 CLI를 다운그레이드한 문제 수정 (@ist/tda ^0.1.10, @ist/sesh ^0.9.0-dev.1792656115600, @ist/sesh-state ^0.6.0-dev.1791697217404, @ist/messenger-cli ^0.7.0, @ist/loggable-cli ^0.1.18).

## 0.11.0-dev.3

- Docs: revert dev.2's `file:`/tarball allowance — cross-package changes only via commit → dev publish → install (see mwd-kit `core`); manual link/symlink ban kept.
- Docs: drop the local conventions slot (3-step `--profile` → shared → standalone resolution) in tda-manager/tda-worker; just `skit prompt show conventions` (provided by the installed kit, currently @ist/mwd-kit). quality-check aligned.

## 0.11.0-dev.2

- Docs: "1 repo = 1 package" (not 1 worker); worker scope is free, `-w` = default working repo; only concurrent edits of one repo are forbidden (sequence instead).
- Docs: cross-package changes default to commit → dev publish → install, not "only"; declared `file:`/`npm pack` tarball deps allowed for source co-development (revert before publish); manual `npm link`/symlink hacks still banned.

## 0.11.0-dev.1

### Added — manager self-watch via smon
- `profiles/tda-manager.md` startup list: `smon watch -n {{SESSION_NAME}} -d`
  (no session arg) so smon handles the manager's own approval prompts. On/off
  is decided by smon config `selfWatch` (no hardcoded flag); skip if
  `smon status` already shows a self-watch daemon.
- Session Monitoring / `prompts/worker-management.md`: one daemon per manager
  (lock, re-run safe); prompts rules/bot can't decide stay on screen for the
  user; default via `smon config set selfWatch true|false`.
- Requires an smon-cli release with `selfWatch` support.

## 0.11.0-dev.0

### Changed — state CLI moves from `isesh state` to `istate`
- All state usage in `profiles/tda-manager.md`, `profiles/tda-worker.md` and
  `prompts/worker-management.md` now uses the standalone `istate` CLI
  (`@ist/sesh-state` ≥ 0.6). Subcommands and options are unchanged
  (`get/set/list/delete/path/gc`, `--scope session|namespace|global`,
  `--session`, `--namespace`, `--ttl`, `--durable`, `--allow-global`,
  `--reason`, `--mine`). Data is shared (`~/.ist/state`).
- Added a short transition note: `istate` is canonical, `isesh state` will be
  retired. If `istate` is missing, fall back to `isesh state` and report it to
  the Manager. `profile` scope is a deprecated alias of `namespace`.
- Noted the one behavior difference: outside a session with no target,
  `istate` errors instead of silently using the default session.
- Added `@ist/sesh-state ^0.6.0-dev.1` to npm dependencies so the `istate` bin
  is installed with the kit. Move to `^0.6.0` before a stable release.
