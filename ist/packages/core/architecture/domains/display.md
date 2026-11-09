# Display 도메인

## 개요

AI CLI 세션의 시각적 표현을 위한 설정과 유틸리티를 제공하는 도메인입니다. tmux 상태바, 프로세스 타이틀, 터미널 탭 이름 등을 일관되게 관리합니다. **Single Source of Truth** 원칙을 적용하여 모든 표시 로직을 한 곳에서 관리합니다.

## 핵심 엔티티

### DisplayConfig

CLI 시각화 설정을 정의하는 인터페이스입니다.

```typescript
interface DisplayConfig {
  tag: string           // 리스트 표시용 태그 (예: '✽', '⬢')
  statusBarColor: string // tmux 상태바 배경색 (예: 'blue', 'green')
  titleIcon: string     // 프로세스 타이틀 아이콘 (예: '✽', '⬢')
  statusBarLabel: string // 상태바 라벨 (예: 'Claude Code')
  primaryColor?: string // UI 주 색상 (hex, 예: '#6366f1')
}
```

### CLI별 기본 설정

| CLI | tag | statusBarColor | titleIcon | statusBarLabel | primaryColor |
|-----|-----|----------------|-----------|----------------|--------------|
| Claude | ✽ | blue | 🤖 | Claude Code | #6366f1 (Indigo) |
| Cursor | ⬢ | green | 🖱️ | Cursor Agent | #10b981 (Emerald) |

## 주요 동작

### 1. 디스플레이 설정 조회

```typescript
function getDisplayConfig(cliType: string): DisplayConfig
```

CLI 타입에 맞는 디스플레이 설정을 반환합니다.

```typescript
const config = getDisplayConfig('claude')
// { tag: '✽', statusBarColor: 'blue', titleIcon: '🤖', statusBarLabel: 'Claude Code' }
```

**우선순위:**
1. AdapterRegistry에 등록된 어댑터의 설정
2. 기본 설정 (DEFAULT_DISPLAY_CONFIGS)
3. Claude 기본값 (폴백)

### 2. 프로세스 타이틀 설정

```typescript
function setProcessTitle(sessionName: string, cliType?: string): void
```

Node.js 프로세스 타이틀과 터미널 탭 이름을 설정합니다.

```typescript
setProcessTitle('my-project', 'claude')
// process.title = '🤖my-project'
// 터미널 탭 = '🤖my-project'
```

**동작:**
- `process.title` 설정
- TTY인 경우 OSC 0 이스케이프 시퀀스로 터미널 탭 이름 설정
- 형식: `{titleIcon}{sessionName}`

### 3. tmux 상태바 설정

```typescript
function getTmuxStatusLeft(sessionName: string, cliType?: string): string
function getTmuxStatusRight(cliType?: string): string
function getTmuxWindowName(sessionName: string, cliType?: string): string
```

tmux 상태바 및 윈도우 이름 문자열을 생성합니다.

```typescript
const left = getTmuxStatusLeft('my-project', 'claude')
// '#[bg=blue,fg=white,bold] ✽ my-project #[default] '

const right = getTmuxStatusRight('claude')
// '#[fg=yellow]Claude Code Session#[default] | %H:%M %d-%b'

const windowName = getTmuxWindowName('my-project', 'claude')
// '✽ my-project'
```

## 사용 패턴

### 세션 시작 시

```typescript
import { setProcessTitle, getTmuxStatusLeft } from '@ist/core'

// 프로세스 타이틀 설정
setProcessTitle(sessionName, cliType)

// tmux 상태바 설정
const statusLeft = getTmuxStatusLeft(sessionName, cliType)
exec(`tmux set-option status-left "${statusLeft}"`)
```

### 세션 목록 표시

```typescript
import { getDisplayConfig } from '@ist/core'

const sessions = [
  { name: 'project-a', cli: 'claude' },
  { name: 'project-b', cli: 'cursor' }
]

sessions.forEach(session => {
  const config = getDisplayConfig(session.cli)
  console.log(`${config.tag} ${session.name}`)
})
// ✽ project-a
// ⬢ project-b
```

### 어댑터 없이 사용

어댑터가 설치되지 않은 환경에서도 기본 설정으로 동작합니다:

```typescript
// @ist/adapter-claude가 설치되지 않아도
const config = getDisplayConfig('claude')
// DEFAULT_DISPLAY_CONFIGS['claude'] 반환
```

## tmux 스타일링 문법

tmux 상태바에 사용되는 스타일 문법:

| 문법 | 설명 | 예시 |
|------|------|------|
| `#[bg=color]` | 배경색 | `#[bg=blue]` |
| `#[fg=color]` | 전경색 | `#[fg=white]` |
| `#[bold]` | 굵게 | `#[bold]` |
| `#[default]` | 기본값 복원 | `#[default]` |
| `%H:%M` | 시간 | `14:30` |
| `%d-%b` | 날짜 | `01-Jan` |

## 터미널 이스케이프 시퀀스

### OSC 0 (타이틀 설정)

```typescript
process.stdout.write(`\x1b]0;${title}\x07`)
```

- `\x1b]0;` : OSC (Operating System Command) 시작, 파라미터 0 (타이틀)
- `${title}` : 타이틀 문자열
- `\x07` : BEL (명령 종료)

**지원 터미널:**
- VSCode 터미널
- iTerm2
- GNOME Terminal
- Windows Terminal
- 대부분의 현대 터미널

## 의존 관계

```
Display Functions
    │
    ├── uses → DisplayConfig (타입)
    │
    ├── uses → AdapterRegistry (어댑터 조회)
    │
    └── fallback → DEFAULT_DISPLAY_CONFIGS (기본값)
```

## Single Source of Truth 원칙

모든 CLI 도구가 일관된 표시를 위해 이 모듈을 사용해야 합니다:

```
권장:
┌─────────────┐     ┌─────────────┐     ┌─────────────┐
│ ilogsession │────>│             │<────│    isesh    │
└─────────────┘     │   display   │     └─────────────┘
                    │  functions  │
┌─────────────┐     │             │     ┌─────────────┐
│  logsession │────>│             │<────│   monitor   │
└─────────────┘     └─────────────┘     └─────────────┘

비권장:
┌─────────────┐
│ ilogsession │──── process.title = '🤖' + name  ❌
└─────────────┘     (직접 설정)
```

## 관련 도메인

- **Adapter Interface**: 어댑터가 DisplayConfig 제공
- **Registry**: 어댑터 조회를 통한 설정 획득
