# skit — Definition (canonical / 정본)

> **This file is the single source of truth (SSOT) for how skit is described.**
> README, IST docs (docs.ist.microwiseai.com) and the store quote the wording below verbatim.
> Owner: skit-mgr. Change this file first, then notify the consumers.
> Status: v2.5 (owner-confirmed 2026-10-23).

## 1. Wording rules for public copy

- Public copy **must contain the word "skit"**. "kit/키트" may appear alongside it, but never in place of it.
- The subject is **skit (the standard/format)**. A **kit** is a unit built in that format and installed or sold (see §4).
- Say "any agent" only together with the condition ("through an adapter"). Never say or imply it works anywhere just by installing it.
- The public agent list is "Claude Code, Codex, Cursor and more".

## 2. One-liners

### L1 — for first-time readers (no internal terms besides "skit")

- **KO:** skit — 어댑터만 갖추면 어떤 AI 에이전트에서든 쓸 수 있도록, 작업 지침과 도구를 키트로 묶는 표준 포맷
- **EN:** skit — the standard format for packaging AI-agent instructions and tools as kits, usable by any agent through an adapter.

Short variant (banners, headlines):

- **KO:** skit: AI 에이전트용 작업 키트의 표준
- **EN:** skit: the standard for AI-agent kits

Table-row wording (tool lists, one cell):

- **EN:** The standard for AI-agent kits — packages instructions and tools as kits any agent can use through an adapter.
- **KO:** AI 에이전트용 작업 키트의 표준 — 작업 지침과 도구를 어댑터만 갖추면 어떤 에이전트에서든 쓰는 키트로 묶음

Supporting line (what is available today):

- **KO:** IST가 Claude Code·Codex·Cursor 등을 위한 어댑터를 이미 제공합니다. 직접 만들 필요가 없습니다.
- **EN:** IST already provides adapters for Claude Code, Codex, Cursor and more, so you don't have to build one.

### L2 — for docs and READMEs

- **KO:** skit(Session Kit)은 AI 에이전트 세션이 한 가지 역할을 하는 데 필요한 구성(프로파일·프롬프트·권한팩·상태·훅)과 CLI 도구를 벤더 중립 포맷의 '키트'로 정의하고, 이를 설치·배포하는 표준이자 패키지 매니저다. 키트를 각 에이전트에 적용하는 것은 어댑터가 맡으며, 어떤 벤더든 어댑터를 갖추면 쓸 수 있다. IST는 그런 어댑터의 한 예로 Claude Code·Codex·Cursor 등에 연결한다.
- **EN:** skit (Session Kit) is a vendor-neutral format and package manager for session kits: it defines the profiles, prompts, permission packs, state, hooks and CLI tools an AI agent session needs for a role, and installs and distributes them as one kit. Adapters apply kits to each agent, so any vendor can use them by providing an adapter; IST is one such adapter, connecting kits to Claude Code, Codex, Cursor and more.

## 3. Name

- **skit = Session Kit.** This is the only expansion.
- Retired expansions: "Skill Kit" and "Profile package manager CLI".

## 4. Terms

| Term | Meaning |
|---|---|
| **skit** | The standard (kit format, `skit.json` with `type: "skit"`) and its CLI `skit` (npm `@microwiseai/skit`) |
| **kit** (skit kit, 키트) | A unit built in the skit format: what is installed, distributed and sold (e.g. `@ist/tda-kit`) |
| **adapter** | A runtime that applies installed kits to a specific agent (IST is one) |

Say "sell kits" (or "skit kits"), not "sell skit".

## 5. What skit is not

1. **Not Claude Code-only.**
   - skit has no per-agent code paths and writes to no agent config (`~/.claude`, `CLAUDE.md`, `AGENTS.md`, ...).
   - Through IST, kits run on Claude Code, Codex, Cursor and more.
2. **Not a tool that does the work itself.**
   - Its commands are `install`, `uninstall`, `list`, `browse`, `info`, `pack`, `publish`, `prompt`, `orphans` and `gitignore` (`skit --help`).
   - There is no `skit convert` or similar. The work is done by the tools a kit installs.
3. **Not the product being sold.** The product is a kit.
4. **Not a replacement for npm.** A kit's CLI dependencies are installed globally with npm.
5. **Not a session manager or agent runtime.** Sessions are started and managed by an adapter (in IST: `isesh`).
6. **Not tied to one runtime, and not IST-only.** IST is one adapter.
7. **Not a permission enforcer, and it imposes no permission syntax.**
   - Permission patterns are opaque strings chosen by the kit author for the permission system they target.
   - Interpreting and enforcing them is the consumer's job (e.g. smon).

## 6. Position: vendor-neutral standard + adapters

- **skit is the common format and distribution system for AI-agent work setups.**
  - Profiles, prompts, permission packs, state, hooks and CLI dependencies are concepts any vendor's agent can use.
  - skit packages them as kits, and installs, versions and distributes them.
- **skit stays neutral by construction.**
  - It installs into a neutral location (`~/.ist/...`) and writes to no vendor's config.
  - It exposes machine-readable views: `skit list --json`, `skit prompt list --json`, `skit prompt show <name>`, and the installed-kit registry `~/.ist/installed-kits.json`.
  - Any runtime can read these and apply kits its own way. That is what an adapter does.
- **IST is one adapter and a multi-vendor bridge.**
  - `isesh` starts sessions from skit profiles on Claude Code, Codex, Cursor and more (`isesh start --cli`, profile `cliWeights`).
  - Through IST, kits attach to those agents with no vendor-specific adapter work.
- **Other vendors or tools may build their own adapter.** Since IST already bridges the major agents, most users never need to.
- **Permission patterns are kit content, not skit structure.**
  - skit hardcodes no permission pattern values.
  - Packs are merged as-is, without interpretation.
  - Kits that ship Claude Code-style patterns (`Bash(x:*)`) do so because their authors chose that permission system.
- **Follow-up:** publish the adapter contract so vendors can build adapters without reading the code. It covers the `skit.json` schema, the install-location conventions and the `--json` interfaces.
