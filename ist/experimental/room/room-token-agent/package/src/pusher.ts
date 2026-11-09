import type { PushTokenRequest } from '@ist/room-types'
import type { TokenSnapshot } from './types.js'

/** Result of a token push. `authFailed` marks 401/403/503 (auth/config issues). */
export interface PushResult {
  ok: boolean
  error?: string
  /** True when the server rejected the request for auth reasons (401/403/503). */
  authFailed?: boolean
  /** HTTP status code, when a response was received. */
  status?: number
}

/**
 * Push token snapshots to room-token-server.
 * Sends all snapshots in a single POST /api/tokens request.
 *
 * @param apiKey Shared secret sent as the X-Agent-Key header (server auth).
 */
export async function pushTokens(
  serverUrl: string,
  userId: string,
  snapshots: TokenSnapshot[],
  apiKey = '',
): Promise<PushResult> {
  try {
    const url = `${serverUrl}/api/tokens`
    const headers: Record<string, string> = { 'Content-Type': 'application/json' }
    if (apiKey) headers['X-Agent-Key'] = apiKey
    // Bind the request envelope to the SSOT contract (@ist/room-types) so a
    // future change to the push shape is caught at compile time here.
    const body: PushTokenRequest<Date> = { userId, snapshots }
    const response = await fetch(url, {
      method: 'POST',
      headers,
      body: JSON.stringify(body),
    })

    if (!response.ok) {
      const text = await response.text()
      const { status } = response
      // 401/403/503 are auth/config problems — give an actionable message
      // instead of a bare "HTTP 401", while preserving the server's response.
      if (status === 401 || status === 403 || status === 503) {
        return {
          ok: false,
          authFailed: true,
          status,
          error:
            `auth failed (HTTP ${status}): X-Agent-Key missing or mismatched — ` +
            `set ROOM_AGENT_API_KEY (or --api-key) to match the server's key. ` +
            `Server response: ${text || '(empty)'}`,
        }
      }
      return { ok: false, status, error: `HTTP ${status}: ${text}` }
    }

    return { ok: true, status: response.status }
  } catch (err) {
    // Network/transport error — preserve the original error message.
    const msg = err instanceof Error ? err.message : String(err)
    return { ok: false, error: `network error: ${msg}` }
  }
}
