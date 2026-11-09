# @ist/detection-types

AI CLI 세션 탐지 시스템을 위한 TypeScript 타입 정의 패키지.

## 설치

```bash
npm install @ist/detection-types
```

## 기본 사용법

```typescript
import type {
  PrimaryStatus,
  StatusDetail,
  DetectionResult,
  IStatusPatternProvider
} from '@ist/detection-types'

// 상태 값 사용
const status: PrimaryStatus = 'active'
const detail: StatusDetail = 'thinking'

// 탐지 결과 타입
const result: DetectionResult = {
  cliType: 'claude',
  primary: 'active',
  detail: 'using_tools',
  health: 'ALIVE',
  timestamp: new Date().toISOString(),
  unchangedCount: 0,
  isReady: false,
  isProcessing: true,
  isIdle: false
}
```

## API 문서

### Status Types

| Type | Values | Description |
|------|--------|-------------|
| `PrimaryStatus` | `'idle' \| 'active' \| 'waiting' \| 'stuck' \| 'dead'` | 세션 주요 상태 |
| `ActivityDetail` | `'thinking' \| 'using_tools' \| 'compacting' \| 'generating' \| 'responding'` | 활동 중 상세 상태 |
| `WaitingDetail` | `'permission' \| 'question'` | 대기 중 상세 상태 |
| `IdleDetail` | `'ready' \| 'waiting_input'` | 유휴 상태 상세 |
| `HealthState` | `'ALIVE' \| 'STUCK' \| 'RECOVERED' \| 'DEAD'` | 세션 건강 상태 |
| `CliType` | `'claude' \| 'cursor' \| 'unknown'` | 지원 CLI 유형 |

### Interfaces

#### `DetectionResult`

탐지 결과 전체 정보.

```typescript
interface DetectionResult {
  cliType: string
  primary: PrimaryStatus
  detail: StatusDetail
  health: HealthState
  timestamp: string
  unchangedCount: number
  reason?: DetectionReason
  tailContent?: string
  userInputDetected?: boolean
  userInputTimestamp?: string
  isReady: boolean
  isProcessing: boolean
  isIdle: boolean
}
```

#### `TokenUsage`

토큰 사용량 정보.

```typescript
interface TokenUsage {
  sessionId?: string
  inputTokens: number
  outputTokens: number
  cacheCreationTokens: number
  cacheReadTokens: number
  totalTokens: number
  estimatedCostUSD: number
  model?: string
  messageCount?: number
  lastUpdated?: string | Date
}
```

#### `IStatusPatternProvider`

CLI별 패턴 제공자 인터페이스 (DIP).

```typescript
interface IStatusPatternProvider {
  readonly cliType: string
  isThinking(content: string): boolean
  isToolRunning(content: string): boolean
  isHookRunning(content: string): boolean
  isStopped(content: string): boolean
  hasPermissionPrompt(content: string): boolean
  hasQuestionPrompt(content: string): boolean
  detectActivityDetail(content: string): ActivityDetail
  getPatterns(): StatusPattern[]
}
```

#### `ServerSession`

WebSocket 서버 세션 형식.

```typescript
interface ServerSession {
  name: string
  claudeStatus: {
    primary: PrimaryStatus
    detail: StatusDetail
    health: HealthState
  } | null
  cliType?: CliType
  tokenUsage?: TokenUsage
  claudeSessionId?: string
  profile?: string
  lastStatusChange?: number
  userId?: string
}
```

### Event Types

#### `StatusChangeEvent`

상태 변경 이벤트.

```typescript
interface StatusChangeEvent {
  sessionName: string
  previousStatus: DetectionResult | null
  currentStatus: DetectionResult
  timestamp: number
}

type StatusChangeListener = (event: StatusChangeEvent) => void
```

## 의존성

이 패키지는 외부 의존성이 없습니다 (타입 전용).

## 라이센스

MIT
