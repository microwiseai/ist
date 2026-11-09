# Adapter Interface 도메인

## 개요

AI CLI 도구들을 위한 핵심 추상화 인터페이스를 정의하는 도메인입니다. **의존성 역전 원칙(DIP)**을 적용하여, 고수준 모듈(loggable-session, logsession-monitor 등)이 저수준 모듈(어댑터들)에 직접 의존하지 않고 이 추상화에 의존하도록 합니다.

## 핵심 엔티티

### IAICliAdapter

AI CLI 도구 어댑터의 핵심 인터페이스입니다.

```
IAICliAdapter
├── 식별 속성
│   ├── type: string           # 고유 식별자 (예: 'claude', 'cursor')
│   ├── displayName: string    # 표시 이름 (예: 'Claude Code')
│   ├── command: string        # 실행 커맨드 (예: 'claude')
│   └── defaultArgs: string[]  # 기본 인자
├── 핵심 메서드
│   ├── buildCommand(options): string
│   ├── getSessionIdArg(): string | undefined
│   ├── supportsFeature(feature): boolean
│   └── getDisplayConfig(): DisplayConfig
└── 상태 감지 메서드
    ├── getStatusPatternProvider(): IStatusPatternProvider
    └── getStatusDetector?(): IStatusDetector
```

## 인터페이스 상세

### 속성

| 속성 | 타입 | 설명 | 예시 |
|------|------|------|------|
| `type` | `string` | AdapterRegistry 키로 사용되는 고유 식별자 | `'claude'`, `'cursor'` |
| `displayName` | `string` | UI에 표시되는 사람 친화적 이름 | `'Claude Code'`, `'Cursor Agent'` |
| `command` | `string` | 실행할 CLI 명령어 | `'claude'`, `'cursor-agent'` |
| `defaultArgs` | `string[]` | 항상 포함되는 기본 인자 | `[]`, `['--verbose']` |

### 메서드

#### buildCommand(options: BuildCommandOptions): string

실행 가능한 CLI 명령어 문자열을 생성합니다.

```typescript
// 입력
interface BuildCommandOptions {
  sessionId?: string      // 세션 연속성을 위한 ID
  profile?: Profile       // 시스템 프롬프트 등 설정
  sessionName?: string    // 플레이스홀더 치환용 세션 이름
  workspacePath?: string  // 작업 디렉토리
}

// 출력 예시
"claude --session-id abc123 --system-prompt 'You are helpful.'"
```

#### getSessionIdArg(): string | undefined

세션 ID 인자 이름을 반환합니다.

```typescript
// Claude: "--session-id"
// Cursor: "--resume"
// 미지원 CLI: undefined
```

#### supportsFeature(feature: CliFeature): boolean

특정 기능 지원 여부를 확인합니다.

```typescript
type CliFeature =
  | 'session-id'       // 세션 연속성
  | 'system-prompt'    // 시스템 프롬프트
  | 'model-selection'  // 모델 선택
  | 'workspace'        // 워크스페이스 지정
  | 'hooks'            // Pre/Post 훅
```

#### getDisplayConfig(): DisplayConfig

UI 표시 설정을 반환합니다.

```typescript
interface DisplayConfig {
  tag: string           // 리스트 태그 (예: '✽')
  statusBarColor: string // tmux 상태바 색상
  titleIcon: string     // 프로세스 타이틀 아이콘
  statusBarLabel: string // 상태바 라벨
  primaryColor?: string // 주 색상 (hex)
}
```

#### getStatusPatternProvider(): IStatusPatternProvider

상태 패턴 제공자를 반환합니다. logsession-monitor에서 사용됩니다.

#### getStatusDetector?(): IStatusDetector (선택적)

상태 감지기를 반환합니다. 구현하지 않으면 pattern-collector에서 건너뜁니다.

## DIP (의존성 역전 원칙)

```
기존 (DIP 미적용):
┌─────────────────┐     ┌──────────────┐
│ loggable-session│────>│ ClaudeAdapter │
└─────────────────┘     └──────────────┘
        │
        └─────────────>┌──────────────┐
                       │ CursorAdapter │
                       └──────────────┘

DIP 적용 후:
┌─────────────────┐     ┌──────────────┐
│ loggable-session│────>│ IAICliAdapter │  <-- 추상화
└─────────────────┘     └──────────────┘
                              ▲
                   ┌──────────┼──────────┐
                   │          │          │
             ┌─────┴────┐ ┌───┴──────┐ ┌─┴─────────┐
             │ClaudeAdpt│ │CursorAdpt│ │FutureAdpt │
             └──────────┘ └──────────┘ └───────────┘
```

## 장점

1. **확장성**: 새로운 AI CLI 추가 시 인터페이스만 구현하면 됨
2. **테스트 용이성**: 목(mock) 어댑터로 쉽게 테스트 가능
3. **느슨한 결합**: 고수준 모듈이 저수준 구현에 의존하지 않음
4. **일관성**: 모든 CLI가 동일한 인터페이스를 따름

## 사용 예시

```typescript
// 새 어댑터 구현
class CopilotAdapter implements IAICliAdapter {
  readonly type = 'copilot'
  readonly displayName = 'GitHub Copilot'
  readonly command = 'gh copilot'
  readonly defaultArgs = []

  buildCommand(options: BuildCommandOptions): string {
    // 구현
  }

  supportsFeature(feature: CliFeature): boolean {
    return ['model-selection'].includes(feature)
  }

  // ... 나머지 구현
}

// 등록 및 사용
AdapterRegistry.register(new CopilotAdapter())
const adapter = AdapterRegistry.get('copilot')
```

## 관련 도메인

- **Registry**: 어댑터 등록 및 조회
- **Status Detection**: 상태 감지 인터페이스
- **Display**: 표시 설정 및 유틸리티
