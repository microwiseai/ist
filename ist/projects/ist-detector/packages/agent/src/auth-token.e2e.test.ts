/**
 * Agent auth-token E2E.
 *
 * SECURITY: never hardcode or print the token. Read it from env IST_E2E_TOKEN
 * or /tmp/ist_e2e_token.txt; skip when absent. Assertions use boolean
 * comparisons so a failure message never echoes the token.
 *
 * Verifies that, with a real token supplied via IST_SESSION_TOKEN:
 *  - getToken() returns exactly that token
 *  - authHeaders() produces { Authorization: 'Bearer <token>' }
 *
 * NOTE: this file does NOT mock ./config.js — it exercises the real
 * connection-config getToken() reader (env override path).
 */

import { describe, it, expect, beforeEach, afterEach } from 'vitest'
import { readFileSync, existsSync } from 'node:fs'
import { getToken } from './config.js'
import { MultiSessionAgent } from './multi-agent.js'

function loadToken(): string | undefined {
  const env = process.env.IST_E2E_TOKEN
  if (env && env.trim().length > 0) return env.trim()
  const file = '/tmp/ist_e2e_token.txt'
  try {
    if (existsSync(file)) {
      const t = readFileSync(file, 'utf-8').trim()
      return t.length > 0 ? t : undefined
    }
  } catch {
    /* ignore */
  }
  return undefined
}

const TOKEN = loadToken()
const run = TOKEN ? describe : describe.skip

const ORIGINAL = process.env.IST_SESSION_TOKEN

run('agent auth-token e2e', () => {
  beforeEach(() => {
    process.env.IST_SESSION_TOKEN = TOKEN as string
  })
  afterEach(() => {
    if (ORIGINAL === undefined) delete process.env.IST_SESSION_TOKEN
    else process.env.IST_SESSION_TOKEN = ORIGINAL
  })

  it('getToken() returns the supplied IST session token', () => {
    // boolean compare — do not surface the token in assertion output
    expect(getToken() === TOKEN).toBe(true)
  })

  it('authHeaders() yields Bearer <token>', () => {
    const agent = new MultiSessionAgent({
      serverUrls: ['http://127.0.0.1:65535'],
      localPort: 0,
      statsServerUrl: 'http://127.0.0.1:65534',
      userId: 'e2e-test-user',
      enableTokenTracking: false
    })
    const headers = (agent as unknown as { authHeaders(): Record<string, string> }).authHeaders()
    expect(headers.Authorization === `Bearer ${TOKEN}`).toBe(true)
  })
})
