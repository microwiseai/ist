# Status Detection 도메인

## 개요

AI CLI 도구의 상태를 감지하기 위한 인터페이스를 정의하는 도메인입니다. 터미널 출력 패턴을 분석하여 CLI가 "생각 중", "도구 사용 중", "대기 중" 등 어떤 상태인지 판단하는 계약을 정의합니다.

## 핵심 엔티티

### IStatusDetector

상태 감지기의 핵심 인터페이스입니다.

```
IStatusDetector
├── cliType: string    # 담당하는 CLI 타입
└── methods
    ├── detect(tmuxContent, tmuxAnsi?, rawLogTail?): CliStatus
    ├── needsAnsiAnalysis(tmuxContent): boolean
    └── reset(): void
```

### IStatusPatternProvider

상태 패턴 매칭기의 인터페이스입니다.

```
IStatusPatternProvider
├── cliType: string    # 담당하는 CLI 타입
└── methods
    ├── isThinking(content): boolean
    ├── isToolRunning(content): boolean
    ├── isHookRunning(content): boolean
    ├── isStopped(content): boolean
    ├── hasPermissionPrompt(content): boolean
    ├── hasQuestionPrompt(content): boolean
    ├── detectActivityDetail(content): ActivityDetail
    └── getPatterns(): StatusPattern[]
```

## IStatusDetector 상세

### detect(tmuxContent, tmuxAnsi?, rawLogTail?): CliStatus

터미널 출력에서 상태를 감지합니다.

**입력:**
| 파라미터 | 타입 | 설명 |
|---------|------|------|
| `tmuxContent` | `string` | ANSI 코드 제거된 터미널 출력 |
| `tmuxAnsi` | `string?` | ANSI 코드 포함 출력 (고급 감지용) |
| `rawLogTail` | `string?` | 원시 로그 파일 내용 (스테일 감지용) |

**출력 (CliStatus):**
```typescript
interface CliStatus {
  cliType: string           // CLI 타입
  primary: PrimaryStatus    // 주요 상태
  detail: StatusDetail      // 상세 상태
  health: HealthState       // 건강 상태
  timestamp: string         // ISO 타임스탬프
  unchangedCount: number    // 연속 미변경 횟수
  reason?: DetectionReason  // 감지 사유 (디버깅)
  tailContent?: string      // 분석된 내용 일부
  userInputDetected?: boolean
  userInputTimestamp?: string

  // 편의 플래그
  isReady: boolean
  isProcessing: boolean
  isIdle: boolean
}
```

### needsAnsiAnalysis(tmuxContent): boolean

ANSI 분석이 필요한지 판단합니다.

- **true**: 활성 인디케이터와 권한 텍스트가 동시에 있어 모호한 경우
- **false**: 단순한 경우, ANSI 분석 불필요

### reset(): void

내부 상태를 초기화합니다. 세션 재시작 시 호출합니다.

## IStatusPatternProvider 상세

각 CLI의 시각적 인디케이터 패턴을 정의합니다.

### 상태 확인 메서드

| 메서드 | 설명 | Claude 예시 | Cursor 예시 |
|--------|------|------------|------------|
| `isThinking()` | 사고 중 | ✽ Working… | ⬢ Generating |
| `isToolRunning()` | 도구 실행 | ⎿ Read… | $ command |
| `isHookRunning()` | 훅 실행 | Running Hooks… | (미지원) |
| `isStopped()` | 중단됨 | Interrupted | (미지원) |
| `hasPermissionPrompt()` | 권한 요청 | (y/n) | Continue? |
| `hasQuestionPrompt()` | 질문 | Would you like | Which |

### detectActivityDetail(content): ActivityDetail

활성 상태의 세부 유형을 반환합니다:

```typescript
type ActivityDetail =
  | 'thinking'      // 사고 중
  | 'using_tools'   // 도구 사용 중
  | 'compacting'    // 대화 압축 중
  | 'generating'    // 응답 생성 중
  | 'responding'    // 응답 중
  | null
```

### getPatterns(): StatusPattern[]

디버깅용 패턴 목록을 반환합니다:

```typescript
interface StatusPattern {
  name: string        // 패턴 이름
  pattern: RegExp     // 정규식
  description: string // 설명
}
```

## 상태 타입 정의

### PrimaryStatus (주요 상태)

```typescript
type PrimaryStatus = 'idle' | 'active' | 'waiting' | 'stuck' | 'dead'
```

| 상태 | 설명 |
|------|------|
| `idle` | 유휴 - 입력 대기 |
| `active` | 활성 - 작업 수행 중 |
| `waiting` | 대기 - 사용자 응답 대기 |
| `stuck` | 멈춤 - 장시간 미응답 |
| `dead` | 종료 - 프로세스 종료됨 |

### StatusDetail (상세 상태)

```typescript
type StatusDetail = ActivityDetail | WaitingDetail | IdleDetail

type ActivityDetail = 'thinking' | 'using_tools' | 'compacting' | 'generating' | 'responding' | null
type WaitingDetail = 'permission' | 'question' | null
type IdleDetail = 'ready' | 'waiting_input' | null
```

### HealthState (건강 상태)

```typescript
type HealthState = 'ALIVE' | 'STUCK' | 'RECOVERED' | 'DEAD'
```

### DetectionReason (감지 사유)

```typescript
interface DetectionReason {
  primary?: string   // 주요 상태 감지 사유
  detail?: string    // 상세 상태 감지 사유
  health?: string    // 건강 상태 감지 사유
}
```

## 이벤트 시스템

### StatusChangeEvent

상태 변경 시 발생하는 이벤트입니다.

```typescript
interface StatusChangeEvent {
  sessionName: string
  cliType: string
  previousStatus: CliStatus | null
  currentStatus: CliStatus
  timestamp: number
}
```

### StatusChangeListener

상태 변경 리스너 타입입니다.

```typescript
type StatusChangeListener = (event: StatusChangeEvent) => void
```

## 구현 가이드

새로운 CLI에 대한 상태 감지기를 구현할 때:

```typescript
// 1. 패턴 제공자 구현
class MyCliStatusPatterns implements IStatusPatternProvider {
  readonly cliType = 'my-cli'

  isThinking(content: string): boolean {
    // CLI 고유 패턴으로 판단
    return /MyIndicator/.test(content)
  }

  // ... 나머지 메서드
}

// 2. 감지기 구현
class MyCliStatusDetector implements IStatusDetector {
  readonly cliType = 'my-cli'
  private patterns = new MyCliStatusPatterns()

  detect(tmuxContent: string): CliStatus {
    // patterns를 사용하여 상태 판단
    if (this.patterns.isThinking(tmuxContent)) {
      return { primary: 'active', detail: 'thinking', ... }
    }
    // ...
  }

  // ... 나머지 메서드
}
```

## 관련 도메인

- **Adapter Interface**: 어댑터가 상태 감지기를 제공
- **Registry**: 등록된 어댑터에서 패턴 제공자 일괄 조회
