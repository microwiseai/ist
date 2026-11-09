# Registry 도메인

## 개요

AI CLI 어댑터들을 전역으로 등록하고 조회하는 레지스트리를 제공하는 도메인입니다. 정적 싱글톤 패턴으로 구현되어 애플리케이션 어디서나 쉽게 접근할 수 있습니다.

## 핵심 엔티티

### AdapterRegistry

어댑터 등록 및 조회를 담당하는 정적 클래스입니다.

```
AdapterRegistry (static)
├── 내부 상태
│   ├── adapters: Map<string, IAICliAdapter>
│   └── defaultType: string ('claude')
└── 메서드
    ├── register(adapter)
    ├── get(type)
    ├── getOrThrow(type)
    ├── getDefault()
    ├── setDefault(type)
    ├── getDefaultType()
    ├── listTypes()
    ├── has(type)
    ├── unregister(type)
    ├── clear()
    ├── getAll()
    └── getAllPatternProviders()
```

## 주요 동작

### 1. 어댑터 등록

```typescript
static register(adapter: IAICliAdapter): void
```

어댑터를 레지스트리에 등록합니다.

```typescript
import { AdapterRegistry } from '@ist/core'
import { ClaudeAdapter } from '@ist/adapter-claude'

AdapterRegistry.register(new ClaudeAdapter())
// adapters.set('claude', adapter)
```

**동작:**
- 동일 타입이 이미 등록되어 있으면 경고 후 덮어씀
- `adapter.type`을 키로 사용

### 2. 어댑터 조회

```typescript
static get(type: string): IAICliAdapter | undefined
static getOrThrow(type: string): IAICliAdapter
```

타입으로 어댑터를 조회합니다.

```typescript
const adapter = AdapterRegistry.get('claude')
// undefined 가능

const adapter = AdapterRegistry.getOrThrow('claude')
// 없으면 Error 발생: "Adapter 'claude' not registered. Available: [cursor]"
```

### 3. 기본 어댑터 관리

```typescript
static getDefault(): IAICliAdapter
static setDefault(type: string): void
static getDefaultType(): string
```

기본 어댑터(기본값: 'claude')를 관리합니다.

```typescript
AdapterRegistry.setDefault('cursor')
const defaultAdapter = AdapterRegistry.getDefault()
console.log(AdapterRegistry.getDefaultType()) // 'cursor'
```

### 4. 조회 유틸리티

```typescript
static listTypes(): string[]
static has(type: string): boolean
static getAll(): Map<string, IAICliAdapter>
```

등록된 어댑터 정보를 조회합니다.

```typescript
const types = AdapterRegistry.listTypes()
// ['claude', 'cursor']

const exists = AdapterRegistry.has('copilot')
// false

const all = AdapterRegistry.getAll()
// Map { 'claude' => ClaudeAdapter, 'cursor' => CursorAdapter }
```

### 5. 패턴 제공자 일괄 조회

```typescript
static getAllPatternProviders(): IStatusPatternProvider[]
```

모든 등록된 어댑터의 상태 패턴 제공자를 반환합니다.

```typescript
const providers = AdapterRegistry.getAllPatternProviders()
// [ClaudeStatusPatterns, CursorStatusPatterns]

// 상태 감지 시 모든 CLI 패턴 확인
for (const provider of providers) {
  if (provider.isThinking(content)) {
    console.log(`${provider.cliType} is thinking`)
  }
}
```

### 6. 정리

```typescript
static unregister(type: string): boolean
static clear(): void
```

어댑터를 제거합니다.

```typescript
AdapterRegistry.unregister('cursor')
// true (제거됨) 또는 false (없었음)

AdapterRegistry.clear()
// 모든 어댑터 제거, defaultType을 'claude'로 초기화
```

## 사용 패턴

### 애플리케이션 시작 시 등록

```typescript
// main.ts 또는 index.ts
import { AdapterRegistry } from '@ist/core'
import { ClaudeAdapter } from '@ist/adapter-claude'
import { CursorAdapter } from '@ist/adapter-cursor'

// 모든 어댑터 등록
AdapterRegistry.register(new ClaudeAdapter())
AdapterRegistry.register(new CursorAdapter())

// 기본 어댑터 설정 (선택적)
AdapterRegistry.setDefault('claude')
```

### 런타임에서 사용

```typescript
// 특정 CLI 사용
const cliType = config.cli || 'claude'
const adapter = AdapterRegistry.getOrThrow(cliType)
const command = adapter.buildCommand({ sessionId })

// 기본 CLI 사용
const defaultAdapter = AdapterRegistry.getDefault()
```

### 테스트에서 사용

```typescript
beforeEach(() => {
  AdapterRegistry.clear()
  AdapterRegistry.register(new MockAdapter())
})

afterEach(() => {
  AdapterRegistry.clear()
})
```

## 설계 결정

### 정적 싱글톤 선택 이유

1. **전역 접근**: 어디서든 `AdapterRegistry.get('claude')`로 접근 가능
2. **단순성**: 의존성 주입 없이 사용 가능
3. **기존 패턴**: 코드베이스의 다른 부분과 일관성

### 대안 고려사항

- **의존성 주입**: 더 테스트하기 쉽지만 복잡성 증가
- **서비스 로케이터**: 비슷한 장단점
- **모듈 스코프**: 특정 컨텍스트에서만 필요할 때

## 에러 처리

| 상황 | 메서드 | 동작 |
|------|--------|------|
| 미등록 타입 조회 | `get()` | `undefined` 반환 |
| 미등록 타입 조회 | `getOrThrow()` | `Error` 발생 |
| 미등록 기본 어댑터 | `getDefault()` | `Error` 발생 |
| 미등록 타입을 기본으로 설정 | `setDefault()` | `Error` 발생 |
| 중복 등록 | `register()` | 경고 후 덮어씀 |

## 의존 관계

```
AdapterRegistry
    │
    ├── uses → IAICliAdapter (어댑터 타입)
    │
    └── uses → IStatusPatternProvider (패턴 제공자 타입)
```

## 관련 도메인

- **Adapter Interface**: 등록되는 어댑터의 인터페이스
- **Status Detection**: 패턴 제공자 일괄 조회
