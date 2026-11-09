# @ist/detector-interface

Server protocol and interface definitions for the IST detection system.

## Overview

This package provides TypeScript type definitions and interfaces for building detection servers and clients. It defines the WebSocket protocol for communication between:

- **Agents**: Terminal monitoring processes that capture and send data
- **Server**: Central hub that processes detection and manages sessions
- **UI Clients**: Dashboard applications that display session status

## Installation

```bash
npm install @ist/detector-interface
```

## Exports

The package provides three entry points:

| Entry Point | Description |
|-------------|-------------|
| `@ist/detector-interface` | All exports (protocol + server interfaces) |
| `@ist/detector-interface/protocol` | Protocol types and constants only |
| `@ist/detector-interface/server` | Server implementation interfaces only |

## Usage

### Basic Import

```typescript
import {
  // Protocol constants
  DEFAULT_SERVER_PORT,
  DEFAULT_POLL_INTERVAL_MS,
  SESSION_TIMEOUT_MS,

  // Message types
  AgentCaptureMessage,
  ServerStatusMessage,
  UISubscribeMessage,

  // Server interfaces
  IDetectionServer,
  ISessionManager,
  IStatusDetector
} from '@ist/detector-interface'
```

### Protocol Constants

```typescript
import {
  DEFAULT_SERVER_PORT,      // 3100
  DEFAULT_POLL_INTERVAL_MS, // 200ms
  SESSION_TIMEOUT_MS,       // 60000ms
  WS_BUFFER_THRESHOLD       // 64KB
} from '@ist/detector-interface'
```

### Agent Messages (Agent → Server)

```typescript
import type {
  AgentRegisterMessage,   // Register agent with server
  AgentCaptureMessage,    // Send terminal capture data
  AgentDetectMessage,     // Legacy detection request
  AgentUnregisterMessage, // Unregister agent
  AgentPingMessage        // Keep-alive ping
} from '@ist/detector-interface'

// Example: Register message
const registerMsg: AgentRegisterMessage = {
  type: 'register',
  role: 'agent',
  sessionId: 'my-session',
  cliType: 'claude'
}

// Example: Capture message
const captureMsg: AgentCaptureMessage = {
  type: 'capture',
  sessionId: 'my-session',
  data: {
    tailContent: '> Running task...',
    timestamp: new Date().toISOString()
  }
}
```

### Server Messages (Server → Agent)

```typescript
import type {
  ServerRegisteredMessage, // Registration acknowledgment
  ServerStatusMessage,     // Status detection result
  ServerResultMessage,     // Legacy result format
  ServerPongMessage,       // Pong response
  ServerErrorMessage       // Error response
} from '@ist/detector-interface'
```

### UI Client Messages (UI → Server)

```typescript
import type {
  UIRegisterMessage,    // Register UI client
  UISubscribeMessage,   // Subscribe to session updates
  UIUnsubscribeMessage, // Unsubscribe from session
  UIPingMessage         // Keep-alive ping
} from '@ist/detector-interface'

// Example: Subscribe to specific sessions
const subscribeMsg: UISubscribeMessage = {
  type: 'subscribe',
  sessionIds: ['session-1', 'session-2']
}
```

### Server Broadcast Messages (Server → UI)

```typescript
import type {
  ServerUIRegisteredMessage,       // Registration ack
  ServerStatusUpdatedMessage,      // Session status update
  ServerSessionsMessage,           // All sessions list
  ServerSessionCreatedMessage,     // New session created
  ServerSessionDeletedMessage      // Session removed
} from '@ist/detector-interface'
```

### Implementing a Detection Server

```typescript
import type {
  IDetectionServer,
  ISessionManager,
  IMessageHandler,
  IStatusDetector,
  IBroadcaster,
  DetectionServerConfig,
  ManagedSession
} from '@ist/detector-interface'

class MyDetectionServer implements IDetectionServer {
  readonly config: DetectionServerConfig
  readonly sessions: ISessionManager
  readonly handler: IMessageHandler
  readonly broadcaster: IBroadcaster

  async start(): Promise<void> {
    // Start WebSocket server on config.port
  }

  async stop(): Promise<void> {
    // Gracefully shutdown
  }

  getStats() {
    return {
      agentCount: 0,
      uiClientCount: 0,
      sessionCount: this.sessions.getSessions().size,
      sessionIds: [...this.sessions.getSessions().keys()],
      uptimeMs: Date.now() - this.startTime
    }
  }
}
```

### Implementing a Status Detector

```typescript
import type { IStatusDetector, CaptureData, SessionStatus } from '@ist/detector-interface'

class MyDetector implements IStatusDetector {
  detect(data: CaptureData, cliType?: CliType): SessionStatus {
    // Analyze tailContent and return status
    return {
      primary: 'active',
      detail: 'working',
      health: 'healthy'
    }
  }

  reset(): void {
    // Reset internal state
  }
}
```

## Type Reference

### Core Types

| Type | Description |
|------|-------------|
| `CliType` | `'claude' \| 'cursor' \| 'unknown'` |
| `ClientRole` | `'agent' \| 'ui' \| 'legacy-ui'` |
| `SessionStatus` | Status with primary, detail, health fields |
| `SessionInfo` | Session information for UI display |
| `CaptureData` | Terminal capture with content and timestamp |
| `TokenUsageInfo` | Token usage statistics |

### Server Interfaces

| Interface | Description |
|-----------|-------------|
| `IDetectionServer` | Main server interface |
| `ISessionManager` | Session CRUD operations |
| `IMessageHandler` | Message processing |
| `IStatusDetector` | Status detection logic |
| `IBroadcaster` | Message broadcasting |
| `DetectionServerConfig` | Server configuration |

### Client Info Types (Server-side)

| Type | Description |
|------|-------------|
| `AgentClientInfo` | Connected agent metadata |
| `UIClientInfo` | Connected UI client metadata |
| `ClientInfo` | Union of all client types |

## Dependencies

- `@ist/detection-types`: Core detection type definitions (PrimaryStatus, StatusDetail, etc.)

## License

MIT
