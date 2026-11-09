# @ist/connection-config

IST 서비스 연결 정보의 **단일 진실 공급원(SSOT)**

> 헷갈리면 여기 보세요.

## 서비스 URL 구조

| 서비스 | URL | 설명 |
|--------|-----|------|
| Dashboard UI | `https://ism.microwiseai.com` | React 대시보드 |
| Detection WS | `wss://ws.ism.microwiseai.com/ws` | WebSocket 탐지 서버 |
| Stats API | `https://api.ism.microwiseai.com` | 통계 API |
| Auth Server | `https://ist-auth.sisung-kim1.workers.dev` | 인증 서버 |

## 아키텍처

```
┌─────────────────────────────────────────────────────────┐
│  이 패키지 (connection-config)                          │
│  - 모든 URL의 SSOT                                      │
│  - 코드: src/defaults.ts                                │
└─────────────────────────────────────────────────────────┘
                          │
                          ▼
┌─────────────────────────────────────────────────────────┐
│  Cloudflare DNS (microwiseai.com)                       │
│  - ws.ism  →  실제 백엔드 서버                          │
│  - ism     →  Cloudflare Pages (Dashboard)              │
└─────────────────────────────────────────────────────────┘
                          │
                          ▼
┌─────────────────────────────────────────────────────────┐
│  실제 서버                                              │
│  - CF Workers (detection-server-cf)                     │
│  - Droplet (legacy)                                     │
└─────────────────────────────────────────────────────────┘
```

## 현재 백엔드 매핑

| DNS | 실제 서버 | 타입 |
|-----|----------|------|
| `ws.ism.microwiseai.com` | `detection-server-cf.sisung-kim1.workers.dev` | CF Worker + DO |
| `ism.microwiseai.com` | Cloudflare Pages | Static |
| `api.ism.microwiseai.com` | TBD | API |

## 백엔드 변경 방법

1. **Cloudflare DNS**에서 CNAME 수정
2. **코드 변경 불필요** (이 패키지의 URL은 고정)

예: Detection 서버를 Droplet으로 변경 시
```
ws.ism.microwiseai.com CNAME → droplet-ip 또는 다른 서버
```

## 사용법

### 간단한 사용 (대부분의 경우)

```typescript
import { getDetectionServer, getStatsServer } from '@ist/connection-config';

const wsUrl = getDetectionServer();   // wss://ws.ism.microwiseai.com/ws
const apiUrl = getStatsServer();      // https://api.ism.microwiseai.com
```

### 모드별 동작

| 모드 | Detection Server | 용도 |
|------|------------------|------|
| `local` | `ws://localhost:3100` | 로컬 개발 |
| `saas` | `wss://ws.ism.microwiseai.com/ws` | 프로덕션 |

### 모드 결정 순서 (Node)

1. `IST_MODE` (`local` | `dev-local` | `staging` | `production`, 별칭 `saas`·`prod`·`dev`·`development`)
2. `~/.ist/config.json`의 `mode`
3. `DETECTION_SERVER`에 `localhost`가 있으면 `local`
4. 그 외에는 `production` (오너 결정 2026-11-07. local·staging은 개발자만 쓰므로 직접 지정한다)

잘못된 mode 값은 기본값과 다르다. `IST_MODE`·config의 잘못된 값은 경고 후 `production`이고,
`createProvider`·`setMode`에 잘못된 값을 주면 예외가 난다. 브라우저(`browser.ts`)는 호스트 이름으로
정하며, 모르는 호스트는 production이 아니다.

### 환경변수 오버라이드

```bash
# 테스트용 임시 오버라이드
DETECTION_SERVER=wss://other-server.com/ws imonitor start
```

## 관련 프로젝트

| 프로젝트 | 위치 | 설명 |
|----------|------|------|
| monitor | `projects/monitor` | 모니터링 CLI/서버 |
| ist-detector | `projects/ist-detector` | 탐지 로직 패키지 |
| ist-dashboard | `projects/ist-dashboard` | 대시보드 UI |
| CF Worker | `projects/monitor/projects/detection/servers/cloudflare` | Detection 서버 |

## 파일 구조

```
connection-config/
├── README.md           ← 이 문서
├── src/
│   ├── index.ts        ← 메인 export
│   ├── defaults.ts     ← URL 기본값 (SSOT)
│   ├── types.ts        ← 타입 정의
│   ├── providers.ts    ← Local/SaaS 제공자
│   └── config-loader.ts← 설정 로더
└── package.json
```
