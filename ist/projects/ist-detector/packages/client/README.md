# @ist/detector-client

세션 상태를 프로그래밍 방식으로 쿼리하고 구독하기 위한 SDK.

## 설치

```bash
npm install @ist/detector-client
```

## 기본 사용법

```typescript
import { DetectionClient } from '@ist/detector-client'

const client = new DetectionClient({
  serverUrl: 'ws://localhost:3100'
})

await client.connect()

// 모든 세션 구독
client.onStatusAll((sessionId, status) => {
  console.log(`${sessionId}: ${status.primary}/${status.detail}`)
})

// 특정 세션 구독
const unsubscribe = client.onStatus('my-session', (status) => {
  if (status.primary === 'waiting') {
    console.log('Permission needed!')
  }
})

// 구독 해제
unsubscribe()

// 연결 해제
client.disconnect()
```

## API 문서

### `DetectionClient`

```typescript
interface DetectionClientConfig {
  serverUrl?: string             // 서버 URL (기본: ws://localhost:3100)
  autoReconnect?: boolean        // 자동 재연결 (기본: true)
  reconnectIntervalMs?: number   // 재연결 간격 (기본: 3000ms)
  maxReconnectAttempts?: number  // 최대 재연결 시도 (기본: 10)
}

const client = new DetectionClient(config)
```

#### Connection Methods

| Method | Return | Description |
|--------|--------|-------------|
| `connect()` | `Promise<void>` | 서버 연결 |
| `disconnect()` | `void` | 연결 해제 |
| `isConnected` | `boolean` | 연결 상태 (getter) |

#### Subscription Methods

| Method | Return | Description |
|--------|--------|-------------|
| `onStatus(sessionId, handler)` | `() => void` | 특정 세션 구독, 해제 함수 반환 |
| `onStatusAll(handler)` | `() => void` | 모든 세션 구독, 해제 함수 반환 |

#### Query Methods

| Method | Return | Description |
|--------|--------|-------------|
| `getStatus(sessionId)` | `SessionStatus \| undefined` | 캐시된 상태 조회 |
| `getAllStatuses()` | `Map<string, SessionStatus>` | 모든 캐시된 상태 |

#### Event Handlers

| Method | Return | Description |
|--------|--------|-------------|
| `onConnect(handler)` | `() => void` | 연결 이벤트 핸들러 |
| `onDisconnect(handler)` | `() => void` | 연결 해제 이벤트 핸들러 |
| `onError(handler)` | `() => void` | 에러 이벤트 핸들러 |

### Types

```typescript
interface SessionStatus {
  primary: 'idle' | 'active' | 'waiting' | 'stuck' | 'dead'
  detail: string | null
  health: 'ALIVE' | 'STUCK' | 'RECOVERED' | 'DEAD'
}

// 핸들러 타입
type StatusHandler = (status: SessionStatus) => void
type StatusAllHandler = (sessionId: string, status: SessionStatus) => void
type ConnectionHandler = () => void
type ErrorHandler = (error: Error) => void
```

## 사용 예시

### 상태 기반 자동화

```typescript
import { DetectionClient } from '@ist/detector-client'

const client = new DetectionClient()
await client.connect()

// 'waiting' 상태 감지 시 알림
client.onStatusAll((sessionId, status) => {
  if (status.primary === 'waiting' && status.detail === 'permission') {
    sendNotification(`${sessionId}: 권한 요청 대기 중`)
  }
})
```

### React Hook 예시

```typescript
import { useState, useEffect } from 'react'
import { DetectionClient, SessionStatus } from '@ist/detector-client'

function useSessionStatus(sessionId: string) {
  const [status, setStatus] = useState<SessionStatus | null>(null)

  useEffect(() => {
    const client = new DetectionClient()

    client.connect().then(() => {
      const unsubscribe = client.onStatus(sessionId, setStatus)
      return () => {
        unsubscribe()
        client.disconnect()
      }
    })
  }, [sessionId])

  return status
}
```

### 연결 상태 관리

```typescript
const client = new DetectionClient({
  autoReconnect: true,
  maxReconnectAttempts: 5
})

client.onConnect(() => {
  console.log('Connected to server')
})

client.onDisconnect(() => {
  console.log('Disconnected from server')
})

client.onError((error) => {
  console.error('Error:', error.message)
})

await client.connect()
```

## 의존성

- `@ist/detection-types` - 타입 정의
- `ws` - WebSocket 클라이언트

## 라이센스

MIT
