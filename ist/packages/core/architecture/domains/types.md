# Types 도메인

## 개요

AI CLI 세션 관리에 필요한 공통 타입을 정의하는 도메인입니다. 상태, 프로필, 빌드 옵션 등 시스템 전반에서 사용되는 타입들을 제공합니다.

## 핵심 타입

### 상태 관련 타입

#### PrimaryStatus (주요 상태)

CLI 세션의 주요 상태를 나타냅니다.

```typescript
type PrimaryStatus = 'idle' | 'active' | 'waiting' | 'stuck' | 'dead'
```

| 값 | 설명 | 사용자 액션 필요 |
|----|------|-----------------|
| `idle` | 유휴 상태, 입력 대기 | ✅ 입력 가능 |
| `active` | 작업 수행 중 | ❌ 대기 |
| `waiting` | 사용자 응답 대기 | ✅ 응답 필요 |
| `stuck` | 멈춤 상태 | ⚠️ 개입 필요 |
| `dead` | 종료됨 | ✅ 재시작 필요 |

#### StatusDetail (상세 상태)

주요 상태의 세부 정보를 나타냅니다.

```typescript
type StatusDetail = ActivityDetail | WaitingDetail | IdleDetail
```

**ActivityDetail** (active 상태일 때):
```typescript
type ActivityDetail =
  | 'thinking'      // 사고 중
  | 'using_tools'   // 도구 사용 중
  | 'compacting'    // 대화 압축 중
  | 'generating'    // 응답 생성 중
  | 'responding'    // 응답 중
  | null
```

**WaitingDetail** (waiting 상태일 때):
```typescript
type WaitingDetail =
  | 'permission'    // 권한 요청 (y/n)
  | 'question'      // 질문 응답
  | null
```

**IdleDetail** (idle 상태일 때):
```typescript
type IdleDetail =
  | 'ready'         // 입력 준비 완료
  | 'waiting_input' // 입력 대기 중
  | null
```

#### HealthState (건강 상태)

세션의 건강 상태를 나타냅니다.

```typescript
type HealthState = 'ALIVE' | 'STUCK' | 'RECOVERED' | 'DEAD'
```

| 값 | 설명 |
|----|------|
| `ALIVE` | 정상 동작 중 |
| `STUCK` | 멈춤 감지됨 |
| `RECOVERED` | 멈춤에서 복구됨 |
| `DEAD` | 종료됨 |

### CliStatus (전체 상태)

상태 감지 결과를 담는 종합 인터페이스입니다.

```typescript
interface CliStatus {
  // 기본 정보
  cliType: string           // CLI 타입 ('claude', 'cursor' 등)
  primary: PrimaryStatus    // 주요 상태
  detail: StatusDetail      // 상세 상태
  health: HealthState       // 건강 상태

  // 메타데이터
  timestamp: string         // ISO 타임스탬프
  unchangedCount: number    // 연속 미변경 폴링 횟수

  // 디버깅 정보
  reason?: DetectionReason  // 감지 사유
  tailContent?: string      // 분석된 내용 일부

  // 사용자 입력 감지
  userInputDetected?: boolean
  userInputTimestamp?: string

  // 편의 플래그
  isReady: boolean          // primary === 'idle' && detail === 'ready'
  isProcessing: boolean     // primary === 'active'
  isIdle: boolean           // primary === 'idle'
}
```

### 설정 관련 타입

#### Profile (프로필)

세션 설정을 위한 프로필입니다.

```typescript
interface Profile {
  name: string           // 프로필 이름
  systemPrompt?: string  // 시스템 프롬프트 (지원하는 CLI만)
}
```

#### BuildCommandOptions (커맨드 빌드 옵션)

CLI 명령어 생성 시 사용되는 옵션입니다.

```typescript
interface BuildCommandOptions {
  sessionId?: string      // 세션 연속성을 위한 ID
  profile?: Profile       // 프로필 (시스템 프롬프트 등)
  sessionName?: string    // 세션 이름 (플레이스홀더 치환용)
  workspacePath?: string  // 작업 디렉토리
}
```

#### CliFeature (CLI 기능)

CLI가 지원할 수 있는 기능들입니다.

```typescript
type CliFeature =
  | 'session-id'       // 세션 ID로 연속성 지원
  | 'system-prompt'    // 커스텀 시스템 프롬프트
  | 'model-selection'  // 모델 선택 (--model)
  | 'workspace'        // 워크스페이스 지정
  | 'hooks'            // Pre/Post 훅
```

### 디버깅 관련 타입

#### DetectionReason (감지 사유)

상태 감지 이유를 설명합니다.

```typescript
interface DetectionReason {
  primary?: string   // 주요 상태 결정 이유
  detail?: string    // 상세 상태 결정 이유
  health?: string    // 건강 상태 결정 이유
}
```

**예시:**
```typescript
{
  primary: 'active indicator in last 10 lines',
  detail: 'thinking indicator detected',
  health: 'unchanged=5'
}
```

#### StatusPattern (상태 패턴)

상태 감지에 사용되는 패턴 정의입니다.

```typescript
interface StatusPattern {
  name: string        // 패턴 이름 (예: 'thinking')
  pattern: RegExp     // 정규식
  description: string // 설명 (예: 'Thinking indicator (✽ Working…)')
}
```

## 타입 간 관계

```
CliStatus
├── cliType: string
├── primary: PrimaryStatus ─────┐
├── detail: StatusDetail ───────┼─── 상태 계층
├── health: HealthState ────────┘
├── reason?: DetectionReason
└── [편의 플래그]

BuildCommandOptions
├── sessionId?: string
├── profile?: Profile
│   ├── name: string
│   └── systemPrompt?: string
├── sessionName?: string
└── workspacePath?: string

DisplayConfig
├── tag: string
├── statusBarColor: string
├── titleIcon: string
├── statusBarLabel: string
└── primaryColor?: string
```

## 상태 전이 다이어그램

```
         ┌──────────────┐
         │              │
         ▼              │
┌─────────────┐    ┌────┴────┐
│    idle     │───>│  active │
│(ready/input)│<───│(thinking│
└─────────────┘    │/tools)  │
      │            └────┬────┘
      │                 │
      ▼                 ▼
┌─────────────┐    ┌─────────┐
│   waiting   │    │  stuck  │
│(permission) │    │         │
└─────────────┘    └─────────┘
      │
      ▼
┌─────────────┐
│    dead     │
└─────────────┘
```

## 타입 가드 예시

```typescript
function isActive(status: CliStatus): status is CliStatus & { primary: 'active' } {
  return status.primary === 'active'
}

function needsUserAction(status: CliStatus): boolean {
  return status.primary === 'waiting' || status.primary === 'idle'
}

function isHealthy(status: CliStatus): boolean {
  return status.health === 'ALIVE' || status.health === 'RECOVERED'
}
```

## Export 구조

```typescript
// types/index.ts에서 re-export
export {
  DisplayConfig,
  Profile,
  BuildCommandOptions,
  CliFeature,
  PrimaryStatus,
  ActivityDetail,
  StatusPattern
} from './DisplayConfig'

// index.ts에서 전체 export
export {
  // 위 타입들 +
  WaitingDetail,
  IdleDetail,
  StatusDetail,
  HealthState,
  DetectionReason,
  CliStatus
} from './types/DisplayConfig'
```

## 관련 도메인

- **Status Detection**: CliStatus, StatusDetail 사용
- **Adapter Interface**: BuildCommandOptions, CliFeature 사용
- **Display**: DisplayConfig 사용
