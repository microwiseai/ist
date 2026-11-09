# @ist/beta 0.3.0 — 소스 미러

`@ist/beta@0.3.0` 스냅샷을 이루는 패키지들의 소스를 한 트리로 모은 **읽기용 미러**입니다.
각 폴더는 원본 GitLab repo 하나이며, 스냅샷에 들어간 버전의 `v<버전>` 태그 시점 소스입니다. `.git`, `node_modules`, 각 repo의 `.gitignore` 대상, `dist/` 폴더는 빠져 있습니다. repo에 커밋된 파일은 그대로 둡니다.

## 설치

```bash
npm install -g @glpkg/cli @microwiseai/snapshot
snapshot install @ist/beta@0.3.0
```

## 구성

- repo 76개, 패키지 96개
- 태그 기준 68개, 기본 브랜치 기준 8개 (해당 버전 태그가 없는 repo)
- 빌드 산출물(`dist/`) 제외 — repo에 커밋돼 있어도 미러에는 넣지 않았습니다.
- 폴더 이름은 GitLab repo 이름의 `.`을 `/`로 바꾼 것입니다 (예: `ist.projects.sesh.packages.cli` → `ist/projects/sesh/packages/cli`). 한 repo 안에 다른 repo 폴더가 들어 있을 수 있습니다.
- 각 repo 폴더의 `ORIGIN.md`에 원본 URL·커밋·버전이 있고, 전체 목록은 `mirror.json`에 있습니다.

## 폴더 트리

| 폴더 | GitLab repo | 패키지@버전 | 기준 |
|---|---|---|---|
| <code>├─&nbsp;distkit/</code> | [microwiseai/distkit](https://gitlab.com/microwiseai/distkit) | `@microwiseai/distkit@0.6.2` | `v0.6.2` |
| <code>│&nbsp;&nbsp;└─&nbsp;schema/</code> | [microwiseai/distkit.schema](https://gitlab.com/microwiseai/distkit.schema) | `@microwiseai/distkit-schema@0.5.2` | `v0.5.2` |
| <code>├─&nbsp;ist/</code> | | | |
| <code>│&nbsp;&nbsp;├─&nbsp;experimental/</code> | | | |
| <code>│&nbsp;&nbsp;│&nbsp;&nbsp;├─&nbsp;conpty-attach/</code> | [microwiseai/ist.experimental.conpty-attach](https://gitlab.com/microwiseai/ist.experimental.conpty-attach) | `@ist/conpty-attach@0.2.2` (이 버전은 상위 버전 소스로 대체)<br>`@ist/conpty-attach@0.3.1` | `v0.3.1` |
| <code>│&nbsp;&nbsp;│&nbsp;&nbsp;├─&nbsp;conpty-supervisor/</code> | [microwiseai/ist.experimental.conpty-supervisor](https://gitlab.com/microwiseai/ist.experimental.conpty-supervisor) | `@ist/conpty-supervisor@0.5.4` (이 버전은 상위 버전 소스로 대체)<br>`@ist/conpty-supervisor@0.6.0` | `v0.6.0` |
| <code>│&nbsp;&nbsp;│&nbsp;&nbsp;└─&nbsp;room/</code> | | | |
| <code>│&nbsp;&nbsp;│&nbsp;&nbsp;&nbsp;&nbsp;&nbsp;├─&nbsp;room-token-agent/</code> | [microwiseai/ist.experimental.room.room-token-agent](https://gitlab.com/microwiseai/ist.experimental.room.room-token-agent) | `@ist/room-token-agent@0.1.3` | `v0.1.3` |
| <code>│&nbsp;&nbsp;│&nbsp;&nbsp;&nbsp;&nbsp;&nbsp;└─&nbsp;room-types/</code> | [microwiseai/ist.experimental.room.room-types](https://gitlab.com/microwiseai/ist.experimental.room.room-types) | `@ist/room-types@0.1.1` | `v0.1.1` |
| <code>│&nbsp;&nbsp;├─&nbsp;packages/</code> | | | |
| <code>│&nbsp;&nbsp;│&nbsp;&nbsp;├─&nbsp;adapter-claude/</code> | [microwiseai/ist.packages.adapter-claude](https://gitlab.com/microwiseai/ist.packages.adapter-claude) | `@ist/adapter-claude@0.2.2` | `v0.2.2` |
| <code>│&nbsp;&nbsp;│&nbsp;&nbsp;├─&nbsp;core/</code> | [microwiseai/ist.packages.core](https://gitlab.com/microwiseai/ist.packages.core) | `@ist/core@0.3.11` (이 버전은 상위 버전 소스로 대체)<br>`@ist/core@0.4.0` | `v0.4.0` |
| <code>│&nbsp;&nbsp;│&nbsp;&nbsp;├─&nbsp;session-surface/</code> | [microwiseai/ist.packages.session-surface](https://gitlab.com/microwiseai/ist.packages.session-surface) | `@ist/session-surface@0.1.0` | 기본 브랜치 기준 (`master`, v0.1.0 태그 없음) |
| <code>│&nbsp;&nbsp;│&nbsp;&nbsp;├─&nbsp;terminal-backend/</code> | [microwiseai/ist.packages.terminal-backend](https://gitlab.com/microwiseai/ist.packages.terminal-backend) | `@ist/terminal-backend@0.2.1` (이 버전은 상위 버전 소스로 대체)<br>`@ist/terminal-backend@0.3.0` (이 버전은 상위 버전 소스로 대체)<br>`@ist/terminal-backend@0.4.0` (이 버전은 상위 버전 소스로 대체)<br>`@ist/terminal-backend@0.5.5` (이 버전은 상위 버전 소스로 대체)<br>`@ist/terminal-backend@0.6.0` | `v0.6.0` |
| <code>│&nbsp;&nbsp;│&nbsp;&nbsp;├─&nbsp;terminal-display/</code> | [microwiseai/ist.packages.terminal-display](https://gitlab.com/microwiseai/ist.packages.terminal-display) | `@ist/terminal-display@0.5.2` (이 버전은 상위 버전 소스로 대체)<br>`@ist/terminal-display@0.7.0-beta.4` (이 버전은 상위 버전 소스로 대체)<br>`@ist/terminal-display@0.7.0-beta.5` | `v0.7.0-beta.5` |
| <code>│&nbsp;&nbsp;│&nbsp;&nbsp;└─&nbsp;vscode-config/</code> | [microwiseai/ist.packages.vscode-config](https://gitlab.com/microwiseai/ist.packages.vscode-config) | `@ist/vscode-config@0.1.1` | `v0.1.1` |
| <code>│&nbsp;&nbsp;├─&nbsp;projects/</code> | | | |
| <code>│&nbsp;&nbsp;│&nbsp;&nbsp;├─&nbsp;adapters/</code> | | | |
| <code>│&nbsp;&nbsp;│&nbsp;&nbsp;│&nbsp;&nbsp;└─&nbsp;packages/</code> | | | |
| <code>│&nbsp;&nbsp;│&nbsp;&nbsp;│&nbsp;&nbsp;&nbsp;&nbsp;&nbsp;├─&nbsp;agy/</code> | [microwiseai/ist.projects.adapters.packages.agy](https://gitlab.com/microwiseai/ist.projects.adapters.packages.agy) | `@ist/adapters-agy@0.1.3` | `v0.1.3` |
| <code>│&nbsp;&nbsp;│&nbsp;&nbsp;│&nbsp;&nbsp;&nbsp;&nbsp;&nbsp;├─&nbsp;claude/</code> | [microwiseai/ist.projects.adapters.packages.claude](https://gitlab.com/microwiseai/ist.projects.adapters.packages.claude) | `@ist/adapters-claude@0.2.6` | `v0.2.6` |
| <code>│&nbsp;&nbsp;│&nbsp;&nbsp;│&nbsp;&nbsp;&nbsp;&nbsp;&nbsp;├─&nbsp;codex/</code> | [microwiseai/ist.projects.adapters.packages.codex](https://gitlab.com/microwiseai/ist.projects.adapters.packages.codex) | `@ist/adapters-codex@0.6.5` | `v0.6.5` |
| <code>│&nbsp;&nbsp;│&nbsp;&nbsp;│&nbsp;&nbsp;&nbsp;&nbsp;&nbsp;├─&nbsp;copilot/</code> | [microwiseai/ist.projects.adapters.packages.copilot](https://gitlab.com/microwiseai/ist.projects.adapters.packages.copilot) | `@ist/adapters-copilot@0.1.4` | `v0.1.4` |
| <code>│&nbsp;&nbsp;│&nbsp;&nbsp;│&nbsp;&nbsp;&nbsp;&nbsp;&nbsp;├─&nbsp;core/</code> | [microwiseai/ist.projects.adapters.packages.core](https://gitlab.com/microwiseai/ist.projects.adapters.packages.core) | `@ist/adapters-core@0.4.3` (이 버전은 상위 버전 소스로 대체)<br>`@ist/adapters-core@0.4.4` (이 버전은 상위 버전 소스로 대체)<br>`@ist/adapters-core@0.4.5` | `v0.4.5` |
| <code>│&nbsp;&nbsp;│&nbsp;&nbsp;│&nbsp;&nbsp;&nbsp;&nbsp;&nbsp;├─&nbsp;cursor/</code> | [microwiseai/ist.projects.adapters.packages.cursor](https://gitlab.com/microwiseai/ist.projects.adapters.packages.cursor) | `@ist/adapters-cursor@0.3.0` | 기본 브랜치 기준 (`master`, v0.3.0 태그 없음) |
| <code>│&nbsp;&nbsp;│&nbsp;&nbsp;│&nbsp;&nbsp;&nbsp;&nbsp;&nbsp;└─&nbsp;gemini/</code> | [microwiseai/ist.projects.adapters.packages.gemini](https://gitlab.com/microwiseai/ist.projects.adapters.packages.gemini) | `@ist/adapters-gemini@0.3.2` | `v0.3.2` |
| <code>│&nbsp;&nbsp;│&nbsp;&nbsp;├─&nbsp;cli-host/</code> | | | |
| <code>│&nbsp;&nbsp;│&nbsp;&nbsp;│&nbsp;&nbsp;└─&nbsp;packages/</code> | | | |
| <code>│&nbsp;&nbsp;│&nbsp;&nbsp;│&nbsp;&nbsp;&nbsp;&nbsp;&nbsp;├─&nbsp;agy/</code> | [microwiseai/ist.projects.cli-host.packages.agy](https://gitlab.com/microwiseai/ist.projects.cli-host.packages.agy) | `@ist/cli-host-agy@0.1.1` | `v0.1.1` |
| <code>│&nbsp;&nbsp;│&nbsp;&nbsp;│&nbsp;&nbsp;&nbsp;&nbsp;&nbsp;├─&nbsp;claude/</code> | [microwiseai/ist.projects.cli-host.packages.claude](https://gitlab.com/microwiseai/ist.projects.cli-host.packages.claude) | `@ist/cli-host-claude@0.1.2` | `v0.1.2` |
| <code>│&nbsp;&nbsp;│&nbsp;&nbsp;│&nbsp;&nbsp;&nbsp;&nbsp;&nbsp;├─&nbsp;codex/</code> | [microwiseai/ist.projects.cli-host.packages.codex](https://gitlab.com/microwiseai/ist.projects.cli-host.packages.codex) | `@ist/cli-host-codex@0.1.1` | `v0.1.1` |
| <code>│&nbsp;&nbsp;│&nbsp;&nbsp;│&nbsp;&nbsp;&nbsp;&nbsp;&nbsp;├─&nbsp;copilot/</code> | [microwiseai/ist.projects.cli-host.packages.copilot](https://gitlab.com/microwiseai/ist.projects.cli-host.packages.copilot) | `@ist/cli-host-copilot@0.1.2` | `v0.1.2` |
| <code>│&nbsp;&nbsp;│&nbsp;&nbsp;│&nbsp;&nbsp;&nbsp;&nbsp;&nbsp;└─&nbsp;core/</code> | [microwiseai/ist.projects.cli-host.packages.core](https://gitlab.com/microwiseai/ist.projects.cli-host.packages.core) | `@ist/cli-host-core@0.1.0` (이 버전은 상위 버전 소스로 대체)<br>`@ist/cli-host-core@0.1.1` | `v0.1.1` |
| <code>│&nbsp;&nbsp;│&nbsp;&nbsp;├─&nbsp;cli-prompt-inject/</code> | [microwiseai/ist.projects.cli-prompt-inject](https://gitlab.com/microwiseai/ist.projects.cli-prompt-inject) | `@ist/cli-prompt-inject@0.1.2` | `v0.1.2` |
| <code>│&nbsp;&nbsp;│&nbsp;&nbsp;├─&nbsp;cli-startup/</code> | [microwiseai/ist.projects.cli-startup](https://gitlab.com/microwiseai/ist.projects.cli-startup) | `@ist/cli-startup@0.2.1` (이 버전은 상위 버전 소스로 대체)<br>`@ist/cli-startup@0.3.1` | `v0.3.1` |
| <code>│&nbsp;&nbsp;│&nbsp;&nbsp;├─&nbsp;detectors/</code> | | | |
| <code>│&nbsp;&nbsp;│&nbsp;&nbsp;│&nbsp;&nbsp;└─&nbsp;packages/</code> | | | |
| <code>│&nbsp;&nbsp;│&nbsp;&nbsp;│&nbsp;&nbsp;&nbsp;&nbsp;&nbsp;├─&nbsp;claude/</code> | [microwiseai/ist.projects.detectors.packages.claude](https://gitlab.com/microwiseai/ist.projects.detectors.packages.claude) | `@ist/patterns-claude@0.3.7` | `v0.3.7` |
| <code>│&nbsp;&nbsp;│&nbsp;&nbsp;│&nbsp;&nbsp;&nbsp;&nbsp;&nbsp;├─&nbsp;codex/</code> | [microwiseai/ist.projects.detectors.packages.codex](https://gitlab.com/microwiseai/ist.projects.detectors.packages.codex) | `@ist/patterns-codex@0.5.3` | `v0.5.3` |
| <code>│&nbsp;&nbsp;│&nbsp;&nbsp;│&nbsp;&nbsp;&nbsp;&nbsp;&nbsp;├─&nbsp;copilot/</code> | [microwiseai/ist.projects.detectors.packages.copilot](https://gitlab.com/microwiseai/ist.projects.detectors.packages.copilot) | `@ist/patterns-copilot@0.2.0` | `v0.2.0` |
| <code>│&nbsp;&nbsp;│&nbsp;&nbsp;│&nbsp;&nbsp;&nbsp;&nbsp;&nbsp;├─&nbsp;core/</code> | [microwiseai/ist.projects.detectors.packages.core](https://gitlab.com/microwiseai/ist.projects.detectors.packages.core) | `@ist/patterns-core@0.5.1` | 기본 브랜치 기준 (`master`, v0.5.1 태그 없음) |
| <code>│&nbsp;&nbsp;│&nbsp;&nbsp;│&nbsp;&nbsp;&nbsp;&nbsp;&nbsp;└─&nbsp;cursor/</code> | [microwiseai/ist.projects.detectors.packages.cursor](https://gitlab.com/microwiseai/ist.projects.detectors.packages.cursor) | `@ist/patterns-cursor@0.3.4` | 기본 브랜치 기준 (`master`, v0.3.4 태그 없음) |
| <code>│&nbsp;&nbsp;│&nbsp;&nbsp;├─&nbsp;ist-detector/</code> | | | |
| <code>│&nbsp;&nbsp;│&nbsp;&nbsp;│&nbsp;&nbsp;└─&nbsp;packages/</code> | | | |
| <code>│&nbsp;&nbsp;│&nbsp;&nbsp;│&nbsp;&nbsp;&nbsp;&nbsp;&nbsp;├─&nbsp;agent/</code> | [microwiseai/ist.projects.ist-detector.packages.agent](https://gitlab.com/microwiseai/ist.projects.ist-detector.packages.agent) | `@ist/detector-agent@0.11.1` | `v0.11.1` |
| <code>│&nbsp;&nbsp;│&nbsp;&nbsp;│&nbsp;&nbsp;&nbsp;&nbsp;&nbsp;├─&nbsp;client/</code> | [microwiseai/ist.projects.ist-detector.packages.client](https://gitlab.com/microwiseai/ist.projects.ist-detector.packages.client) | `@ist/detector-client@0.7.1` | `v0.7.1` |
| <code>│&nbsp;&nbsp;│&nbsp;&nbsp;│&nbsp;&nbsp;&nbsp;&nbsp;&nbsp;├─&nbsp;connection-config/</code> | [microwiseai/ist.projects.ist-detector.packages.connection-config](https://gitlab.com/microwiseai/ist.projects.ist-detector.packages.connection-config) | `@ist/connection-config@0.1.17` (이 버전은 상위 버전 소스로 대체)<br>`@ist/connection-config@0.2.4` | `v0.2.4` |
| <code>│&nbsp;&nbsp;│&nbsp;&nbsp;│&nbsp;&nbsp;&nbsp;&nbsp;&nbsp;├─&nbsp;detector-events/</code> | [microwiseai/ist.projects.ist-detector.packages.detector-events](https://gitlab.com/microwiseai/ist.projects.ist-detector.packages.detector-events) | `@ist/detector-events@0.1.0` | `v0.1.0` |
| <code>│&nbsp;&nbsp;│&nbsp;&nbsp;│&nbsp;&nbsp;&nbsp;&nbsp;&nbsp;├─&nbsp;interface/</code> | [microwiseai/ist.projects.ist-detector.packages.interface](https://gitlab.com/microwiseai/ist.projects.ist-detector.packages.interface) | `@ist/detector-interface@0.4.1` | 기본 브랜치 기준 (`main`, v0.4.1 태그 없음) |
| <code>│&nbsp;&nbsp;│&nbsp;&nbsp;│&nbsp;&nbsp;&nbsp;&nbsp;&nbsp;└─&nbsp;types/</code> | [microwiseai/ist.projects.ist-detector.packages.types](https://gitlab.com/microwiseai/ist.projects.ist-detector.packages.types) | `@ist/detection-types@0.4.2` | `v0.4.2` |
| <code>│&nbsp;&nbsp;│&nbsp;&nbsp;├─&nbsp;ist-identity/</code> | | | |
| <code>│&nbsp;&nbsp;│&nbsp;&nbsp;│&nbsp;&nbsp;└─&nbsp;packages/</code> | | | |
| <code>│&nbsp;&nbsp;│&nbsp;&nbsp;│&nbsp;&nbsp;&nbsp;&nbsp;&nbsp;├─&nbsp;cli-auth/</code> | [microwiseai/ist.projects.ist-identity.packages.cli-auth](https://gitlab.com/microwiseai/ist.projects.ist-identity.packages.cli-auth) | `@microwiseai/cli-auth@2.0.7` | 기본 브랜치 기준 (`master`, v2.0.7 태그 없음) |
| <code>│&nbsp;&nbsp;│&nbsp;&nbsp;│&nbsp;&nbsp;&nbsp;&nbsp;&nbsp;└─&nbsp;identity/</code> | [microwiseai/ist.projects.ist-identity.packages.identity](https://gitlab.com/microwiseai/ist.projects.ist-identity.packages.identity) | `@microwiseai/identity@0.1.2` | `v0.1.2` |
| <code>│&nbsp;&nbsp;│&nbsp;&nbsp;├─&nbsp;istate/</code> | | | |
| <code>│&nbsp;&nbsp;│&nbsp;&nbsp;│&nbsp;&nbsp;└─&nbsp;packages/</code> | | | |
| <code>│&nbsp;&nbsp;│&nbsp;&nbsp;│&nbsp;&nbsp;&nbsp;&nbsp;&nbsp;├─&nbsp;istate/</code> | [microwiseai/ist.projects.istate.packages.istate](https://gitlab.com/microwiseai/ist.projects.istate.packages.istate) | `@ist/istate@0.6.1`<br>`@ist/sesh-state@0.4.1` (이 버전은 상위 버전 소스로 대체) | `v0.6.1` |
| <code>│&nbsp;&nbsp;│&nbsp;&nbsp;│&nbsp;&nbsp;&nbsp;&nbsp;&nbsp;└─&nbsp;istate-events/</code> | [microwiseai/ist.projects.istate.packages.istate-events](https://gitlab.com/microwiseai/ist.projects.istate.packages.istate-events) | `@ist/istate-events@0.1.1` | `v0.1.1` |
| <code>│&nbsp;&nbsp;│&nbsp;&nbsp;├─&nbsp;loggable-session/</code> | | | |
| <code>│&nbsp;&nbsp;│&nbsp;&nbsp;│&nbsp;&nbsp;└─&nbsp;packages/</code> | | | |
| <code>│&nbsp;&nbsp;│&nbsp;&nbsp;│&nbsp;&nbsp;&nbsp;&nbsp;&nbsp;├─&nbsp;cli/</code> | [microwiseai/ist.projects.loggable-session.packages.cli](https://gitlab.com/microwiseai/ist.projects.loggable-session.packages.cli) | `@ist/loggable-cli@0.2.0` | `v0.2.0` |
| <code>│&nbsp;&nbsp;│&nbsp;&nbsp;│&nbsp;&nbsp;&nbsp;&nbsp;&nbsp;├─&nbsp;core/</code> | [microwiseai/ist.projects.loggable-session.packages.core](https://gitlab.com/microwiseai/ist.projects.loggable-session.packages.core) | `@ist/loggable-core@0.7.1` (이 버전은 상위 버전 소스로 대체)<br>`@ist/loggable-core@0.9.6` | `v0.9.6` |
| <code>│&nbsp;&nbsp;│&nbsp;&nbsp;│&nbsp;&nbsp;&nbsp;&nbsp;&nbsp;├─&nbsp;sync/</code> | [microwiseai/ist.projects.loggable-session.packages.sync](https://gitlab.com/microwiseai/ist.projects.loggable-session.packages.sync) | `@ist/loggable-sync@0.2.0` | `v0.2.0` |
| <code>│&nbsp;&nbsp;│&nbsp;&nbsp;│&nbsp;&nbsp;&nbsp;&nbsp;&nbsp;├─&nbsp;tail/</code> | [microwiseai/ist.projects.loggable-session.packages.tail](https://gitlab.com/microwiseai/ist.projects.loggable-session.packages.tail) | `@ist/loggable-tail@0.3.0` | `v0.3.0` |
| <code>│&nbsp;&nbsp;│&nbsp;&nbsp;│&nbsp;&nbsp;&nbsp;&nbsp;&nbsp;└─&nbsp;turn/</code> | [microwiseai/ist.projects.loggable-session.packages.turn](https://gitlab.com/microwiseai/ist.projects.loggable-session.packages.turn) | `@ist/loggable-turn@0.3.0` | `v0.3.0` |
| <code>│&nbsp;&nbsp;│&nbsp;&nbsp;├─&nbsp;messenger/</code> | | | |
| <code>│&nbsp;&nbsp;│&nbsp;&nbsp;│&nbsp;&nbsp;└─&nbsp;packages/</code> | | | |
| <code>│&nbsp;&nbsp;│&nbsp;&nbsp;│&nbsp;&nbsp;&nbsp;&nbsp;&nbsp;├─&nbsp;basic/</code> | [microwiseai/ist.projects.messenger.packages.basic](https://gitlab.com/microwiseai/ist.projects.messenger.packages.basic) | `@ist/basic-messenger@0.2.3` (이 버전은 상위 버전 소스로 대체)<br>`@ist/basic-messenger@0.3.1` (이 버전은 상위 버전 소스로 대체)<br>`@ist/basic-messenger@0.5.0` | `v0.5.0` |
| <code>│&nbsp;&nbsp;│&nbsp;&nbsp;│&nbsp;&nbsp;&nbsp;&nbsp;&nbsp;├─&nbsp;cli/</code> | [microwiseai/ist.projects.messenger.packages.cli](https://gitlab.com/microwiseai/ist.projects.messenger.packages.cli) | `@ist/messenger-cli@0.8.2` | `v0.8.2` |
| <code>│&nbsp;&nbsp;│&nbsp;&nbsp;│&nbsp;&nbsp;&nbsp;&nbsp;&nbsp;├─&nbsp;events/</code> | [microwiseai/ist.projects.messenger.packages.events](https://gitlab.com/microwiseai/ist.projects.messenger.packages.events) | `@ist/messenger-events@0.1.0` | `v0.1.0` |
| <code>│&nbsp;&nbsp;│&nbsp;&nbsp;│&nbsp;&nbsp;&nbsp;&nbsp;&nbsp;├─&nbsp;inbox/</code> | [microwiseai/ist.projects.messenger.packages.inbox](https://gitlab.com/microwiseai/ist.projects.messenger.packages.inbox) | `@ist/messenger-inbox@0.1.2` | `v0.1.2` |
| <code>│&nbsp;&nbsp;│&nbsp;&nbsp;│&nbsp;&nbsp;&nbsp;&nbsp;&nbsp;├─&nbsp;messenger-kit/</code> | [microwiseai/ist.projects.messenger.packages.messenger-kit](https://gitlab.com/microwiseai/ist.projects.messenger.packages.messenger-kit) | `@ist/messenger-kit@0.4.0` | 기본 브랜치 기준 (`master`, v0.4.0 태그 없음) |
| <code>│&nbsp;&nbsp;│&nbsp;&nbsp;│&nbsp;&nbsp;&nbsp;&nbsp;&nbsp;├─&nbsp;send-retry/</code> | [microwiseai/ist.projects.messenger.packages.send-retry](https://gitlab.com/microwiseai/ist.projects.messenger.packages.send-retry) | `@ist/send-retry@0.5.2` | `v0.5.2` |
| <code>│&nbsp;&nbsp;│&nbsp;&nbsp;│&nbsp;&nbsp;&nbsp;&nbsp;&nbsp;└─&nbsp;status/</code> | [microwiseai/ist.projects.messenger.packages.status](https://gitlab.com/microwiseai/ist.projects.messenger.packages.status) | `@ist/messenger-status@0.5.4` | `v0.5.4` |
| <code>│&nbsp;&nbsp;│&nbsp;&nbsp;├─&nbsp;sesh/</code> | | | |
| <code>│&nbsp;&nbsp;│&nbsp;&nbsp;│&nbsp;&nbsp;└─&nbsp;packages/</code> | | | |
| <code>│&nbsp;&nbsp;│&nbsp;&nbsp;│&nbsp;&nbsp;&nbsp;&nbsp;&nbsp;├─&nbsp;cli/</code> | [microwiseai/ist.projects.sesh.packages.cli](https://gitlab.com/microwiseai/ist.projects.sesh.packages.cli) | `@ist/sesh@0.12.0` | `v0.12.0` |
| <code>│&nbsp;&nbsp;│&nbsp;&nbsp;│&nbsp;&nbsp;&nbsp;&nbsp;&nbsp;├─&nbsp;core/</code> | [microwiseai/ist.projects.sesh.packages.core](https://gitlab.com/microwiseai/ist.projects.sesh.packages.core) | `@ist/sesh-core@0.2.6` (이 버전은 상위 버전 소스로 대체)<br>`@ist/sesh-core@0.6.0` | `v0.6.0` |
| <code>│&nbsp;&nbsp;│&nbsp;&nbsp;│&nbsp;&nbsp;&nbsp;&nbsp;&nbsp;├─&nbsp;prompt/</code> | [microwiseai/ist.projects.sesh.packages.prompt](https://gitlab.com/microwiseai/ist.projects.sesh.packages.prompt) | `@ist/sesh-prompt@0.6.0` | `v0.6.0` |
| <code>│&nbsp;&nbsp;│&nbsp;&nbsp;│&nbsp;&nbsp;&nbsp;&nbsp;&nbsp;└─&nbsp;session/</code> | [microwiseai/ist.projects.sesh.packages.session](https://gitlab.com/microwiseai/ist.projects.sesh.packages.session) | `@ist/sesh-session@0.4.3` (이 버전은 상위 버전 소스로 대체)<br>`@ist/sesh-session@0.7.3` | `v0.7.3` |
| <code>│&nbsp;&nbsp;│&nbsp;&nbsp;├─&nbsp;smon/</code> | | | |
| <code>│&nbsp;&nbsp;│&nbsp;&nbsp;│&nbsp;&nbsp;└─&nbsp;packages/</code> | | | |
| <code>│&nbsp;&nbsp;│&nbsp;&nbsp;│&nbsp;&nbsp;&nbsp;&nbsp;&nbsp;├─&nbsp;sbot/</code> | [microwiseai/ist.projects.smon.packages.sbot](https://gitlab.com/microwiseai/ist.projects.smon.packages.sbot) | `@ist/sbot@2.7.2` | `v2.7.2` |
| <code>│&nbsp;&nbsp;│&nbsp;&nbsp;│&nbsp;&nbsp;&nbsp;&nbsp;&nbsp;├─&nbsp;smon-approval/</code> | [microwiseai/ist.projects.smon.packages.smon-approval](https://gitlab.com/microwiseai/ist.projects.smon.packages.smon-approval) | `@ist/smon-approval@0.7.1` | `v0.7.1` |
| <code>│&nbsp;&nbsp;│&nbsp;&nbsp;│&nbsp;&nbsp;&nbsp;&nbsp;&nbsp;├─&nbsp;smon-audit/</code> | [microwiseai/ist.projects.smon.packages.smon-audit](https://gitlab.com/microwiseai/ist.projects.smon.packages.smon-audit) | `@ist/smon-audit@0.2.0` | `v0.2.0` |
| <code>│&nbsp;&nbsp;│&nbsp;&nbsp;│&nbsp;&nbsp;&nbsp;&nbsp;&nbsp;├─&nbsp;smon-cli/</code> | [microwiseai/ist.projects.smon.packages.smon-cli](https://gitlab.com/microwiseai/ist.projects.smon.packages.smon-cli) | `@ist/smon-cli@0.10.6` | `v0.10.6` |
| <code>│&nbsp;&nbsp;│&nbsp;&nbsp;│&nbsp;&nbsp;&nbsp;&nbsp;&nbsp;├─&nbsp;smon-core/</code> | [microwiseai/ist.projects.smon.packages.smon-core](https://gitlab.com/microwiseai/ist.projects.smon.packages.smon-core) | `@ist/smon-core@0.4.4` | `v0.4.4` |
| <code>│&nbsp;&nbsp;│&nbsp;&nbsp;│&nbsp;&nbsp;&nbsp;&nbsp;&nbsp;├─&nbsp;smon-debugger/</code> | [microwiseai/ist.projects.smon.packages.smon-debugger](https://gitlab.com/microwiseai/ist.projects.smon.packages.smon-debugger) | `@ist/smon-debugger@0.1.4` | `v0.1.4` |
| <code>│&nbsp;&nbsp;│&nbsp;&nbsp;│&nbsp;&nbsp;&nbsp;&nbsp;&nbsp;├─&nbsp;smon-events/</code> | [microwiseai/ist.projects.smon.packages.smon-events](https://gitlab.com/microwiseai/ist.projects.smon.packages.smon-events) | `@ist/smon-events@0.2.0` | `v0.2.0` |
| <code>│&nbsp;&nbsp;│&nbsp;&nbsp;│&nbsp;&nbsp;&nbsp;&nbsp;&nbsp;└─&nbsp;smon-kit/</code> | [microwiseai/ist.projects.smon.packages.smon-kit](https://gitlab.com/microwiseai/ist.projects.smon.packages.smon-kit) | `@ist/smon-kit@0.7.0` | `v0.7.0` |
| <code>│&nbsp;&nbsp;│&nbsp;&nbsp;├─&nbsp;tda/</code> | | | |
| <code>│&nbsp;&nbsp;│&nbsp;&nbsp;│&nbsp;&nbsp;└─&nbsp;packages/</code> | | | |
| <code>│&nbsp;&nbsp;│&nbsp;&nbsp;│&nbsp;&nbsp;&nbsp;&nbsp;&nbsp;├─&nbsp;cli/</code> | [microwiseai/ist.projects.tda.packages.cli](https://gitlab.com/microwiseai/ist.projects.tda.packages.cli) | `@ist/tda@0.1.11` | `v0.1.11` |
| <code>│&nbsp;&nbsp;│&nbsp;&nbsp;│&nbsp;&nbsp;&nbsp;&nbsp;&nbsp;└─&nbsp;tda-kit/</code> | [microwiseai/ist.projects.tda.packages.tda-kit](https://gitlab.com/microwiseai/ist.projects.tda.packages.tda-kit) | `@ist/tda-kit@0.13.1` | `v0.13.1` |
| <code>│&nbsp;&nbsp;│&nbsp;&nbsp;└─&nbsp;token-tracking/</code> | | | |
| <code>│&nbsp;&nbsp;│&nbsp;&nbsp;&nbsp;&nbsp;&nbsp;├─&nbsp;experimental/</code> | | | |
| <code>│&nbsp;&nbsp;│&nbsp;&nbsp;&nbsp;&nbsp;&nbsp;│&nbsp;&nbsp;└─&nbsp;cursor-token-reader/</code> | [microwiseai/ist.projects.token-tracking.experimental.cursor-token-reader](https://gitlab.com/microwiseai/ist.projects.token-tracking.experimental.cursor-token-reader) | `@ist/cursor-token-reader@0.1.0` | `v0.1.0` |
| <code>│&nbsp;&nbsp;│&nbsp;&nbsp;&nbsp;&nbsp;&nbsp;└─&nbsp;packages/</code> | | | |
| <code>│&nbsp;&nbsp;│&nbsp;&nbsp;&nbsp;&nbsp;&nbsp;&nbsp;&nbsp;&nbsp;├─&nbsp;claude-token-reader/</code> | [microwiseai/ist.projects.token-tracking.packages.claude-token-reader](https://gitlab.com/microwiseai/ist.projects.token-tracking.packages.claude-token-reader) | `@ist/claude-token-reader@0.2.2` | `v0.2.2` |
| <code>│&nbsp;&nbsp;│&nbsp;&nbsp;&nbsp;&nbsp;&nbsp;&nbsp;&nbsp;&nbsp;├─&nbsp;codex-token-reader/</code> | [microwiseai/ist.projects.token-tracking.packages.codex-token-reader](https://gitlab.com/microwiseai/ist.projects.token-tracking.packages.codex-token-reader) | `@ist/codex-token-reader@0.1.1` | `v0.1.1` |
| <code>│&nbsp;&nbsp;│&nbsp;&nbsp;&nbsp;&nbsp;&nbsp;&nbsp;&nbsp;&nbsp;├─&nbsp;gemini-token-reader/</code> | [microwiseai/ist.projects.token-tracking.packages.gemini-token-reader](https://gitlab.com/microwiseai/ist.projects.token-tracking.packages.gemini-token-reader) | `@ist/gemini-token-reader@0.1.1` | `v0.1.1` |
| <code>│&nbsp;&nbsp;│&nbsp;&nbsp;&nbsp;&nbsp;&nbsp;&nbsp;&nbsp;&nbsp;├─&nbsp;token-estimator/</code> | [microwiseai/ist.projects.token-tracking.packages.token-estimator](https://gitlab.com/microwiseai/ist.projects.token-tracking.packages.token-estimator) | `@ist/token-estimator@0.1.0` | `v0.1.0` |
| <code>│&nbsp;&nbsp;│&nbsp;&nbsp;&nbsp;&nbsp;&nbsp;&nbsp;&nbsp;&nbsp;├─&nbsp;token-reader-types/</code> | [microwiseai/ist.projects.token-tracking.packages.token-reader-types](https://gitlab.com/microwiseai/ist.projects.token-tracking.packages.token-reader-types) | `@ist/token-reader-types@0.1.1` | `v0.1.1` |
| <code>│&nbsp;&nbsp;│&nbsp;&nbsp;&nbsp;&nbsp;&nbsp;&nbsp;&nbsp;&nbsp;└─&nbsp;token-stats-core/</code> | [microwiseai/ist.projects.token-tracking.packages.token-stats-core](https://gitlab.com/microwiseai/ist.projects.token-tracking.packages.token-stats-core) | `@ist/token-stats-core@0.1.5` | `v0.1.5` |
| <code>│&nbsp;&nbsp;└─&nbsp;task-force/</code> | | | |
| <code>│&nbsp;&nbsp;&nbsp;&nbsp;&nbsp;└─&nbsp;multi-env-ui/</code> | | | |
| <code>│&nbsp;&nbsp;&nbsp;&nbsp;&nbsp;&nbsp;&nbsp;&nbsp;└─&nbsp;packages/</code> | | | |
| <code>│&nbsp;&nbsp;&nbsp;&nbsp;&nbsp;&nbsp;&nbsp;&nbsp;&nbsp;&nbsp;&nbsp;└─&nbsp;session-classifier/</code> | [microwiseai/ist.task-force.multi-env-ui.packages.session-classifier](https://gitlab.com/microwiseai/ist.task-force.multi-env-ui.packages.session-classifier) | `@ist/session-classifier@0.2.0-dev.1790425449431` | 기본 브랜치 기준 (`master`, 개발 버전, 태그 없음) |
| <code>└─&nbsp;mwd/</code> | | | |
| <code>&nbsp;&nbsp;&nbsp;└─&nbsp;projects/</code> | | | |
| <code>&nbsp;&nbsp;&nbsp;&nbsp;&nbsp;&nbsp;└─&nbsp;pkg-suite/</code> | | | |
| <code>&nbsp;&nbsp;&nbsp;&nbsp;&nbsp;&nbsp;&nbsp;&nbsp;&nbsp;└─&nbsp;projects/</code> | | | |
| <code>&nbsp;&nbsp;&nbsp;&nbsp;&nbsp;&nbsp;&nbsp;&nbsp;&nbsp;&nbsp;&nbsp;&nbsp;└─&nbsp;skit/</code> | | | |
| <code>&nbsp;&nbsp;&nbsp;&nbsp;&nbsp;&nbsp;&nbsp;&nbsp;&nbsp;&nbsp;&nbsp;&nbsp;&nbsp;&nbsp;&nbsp;└─&nbsp;packages/</code> | | | |
| <code>&nbsp;&nbsp;&nbsp;&nbsp;&nbsp;&nbsp;&nbsp;&nbsp;&nbsp;&nbsp;&nbsp;&nbsp;&nbsp;&nbsp;&nbsp;&nbsp;&nbsp;&nbsp;└─&nbsp;skit-cli/</code> | [microwiseai/mwd.projects.pkg-suite.projects.skit.packages.skit-cli](https://gitlab.com/microwiseai/mwd.projects.pkg-suite.projects.skit.packages.skit-cli) | `@microwiseai/skit@0.1.44` | `v0.1.44` |
