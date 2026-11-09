#!/usr/bin/env node
/**
 * Status Logger Daemon
 *
 * SSOT for status-history.jsonl - only this daemon writes to the file.
 * Connects as UI client, subscribes to all sessions, logs status changes.
 *
 * Usage:
 *   ist-status-logger
 *   detector-client logger
 */

import WebSocket from 'ws'
import { appendFileSync, mkdirSync, existsSync } from 'fs'
import { join } from 'path'
import { getDetectionServer } from '@ist/connection-config'
import type { ServerToUIMessage } from '@ist/detector-interface'

const STATUS_LOG_DIR = process.env.STATUS_LOG_DIR ?? join(process.env.HOME ?? '/tmp', '.ist', 'logs')
const STATUS_LOG_FILE = join(STATUS_LOG_DIR, 'status-history.jsonl')
function getServerUrl(): string {
  if (process.env.DETECTION_SERVER) return process.env.DETECTION_SERVER
  try {
    return getDetectionServer()
  } catch {
    return 'ws://localhost:3100'
  }
}
const SERVER_URL = getServerUrl()
const RECONNECT_INTERVAL = 3000

// Status cache for change detection
const statusCache = new Map<string, { primary: string }>()

function logStatusChange(
  sessionId: string,
  prevStatus: string | undefined,
  newStatus: string
): void {
  if (!prevStatus || prevStatus === newStatus) return

  try {
    if (!existsSync(STATUS_LOG_DIR)) {
      mkdirSync(STATUS_LOG_DIR, { recursive: true })
    }
    const entry = {
      ts: new Date().toISOString(),
      session: sessionId,
      from: prevStatus,
      to: newStatus
    }
    appendFileSync(STATUS_LOG_FILE, JSON.stringify(entry) + '\n')
  } catch (err) {
    console.error('[Logger] Write error:', err)
  }
}

function handleMessage(data: string): void {
  try {
    const message = JSON.parse(data) as ServerToUIMessage

    switch (message.type) {
      case 'status_updated': {
        const session = message.session
        const prev = statusCache.get(session.name)
        const newPrimary = session.status
        statusCache.set(session.name, { primary: newPrimary })
        logStatusChange(session.name, prev?.primary, newPrimary)
        break
      }

      case 'claude_status_updated': {
        const session = message.session
        if (session.claudeStatus) {
          const prev = statusCache.get(session.name)
          const newPrimary = session.claudeStatus.primary
          statusCache.set(session.name, { primary: newPrimary })
          logStatusChange(session.name, prev?.primary, newPrimary)
        }
        break
      }

      case 'init': {
        // Initialize cache from existing sessions
        for (const session of message.sessions) {
          if (session.claudeStatus) {
            statusCache.set(session.name, {
              primary: session.claudeStatus.primary,
            })
          }
        }
        console.log(`[Logger] Initialized with ${message.sessions.length} sessions`)
        break
      }

      case 'sessions': {
        // Initialize/update cache from sessions list
        for (const session of message.sessions) {
          statusCache.set(session.name, { primary: session.status })
        }
        break
      }

      case 'session_deleted':
        statusCache.delete(message.name)
        break
    }
  } catch (err) {
    console.error('[Logger] Parse error:', err)
  }
}

function connect(): void {
  console.log(`[Logger] Connecting to ${SERVER_URL}...`)
  const ws = new WebSocket(SERVER_URL)

  ws.on('open', () => {
    console.log('[Logger] Connected')
    // Register as UI client
    ws.send(JSON.stringify({ type: 'register', role: 'ui' }))
  })

  ws.on('message', (data) => {
    const msg = JSON.parse(data.toString())

    if (msg.type === 'registered' && msg.role === 'ui') {
      // Subscribe to all sessions (empty array = all)
      ws.send(JSON.stringify({ type: 'subscribe', sessionIds: [] }))
      console.log('[Logger] Subscribed to all sessions')
    } else {
      handleMessage(data.toString())
    }
  })

  ws.on('close', () => {
    console.log('[Logger] Disconnected, reconnecting...')
    setTimeout(connect, RECONNECT_INTERVAL)
  })

  ws.on('error', (err) => {
    console.error('[Logger] Error:', err.message)
  })
}

// Handle graceful shutdown
process.on('SIGINT', () => {
  console.log('[Logger] Shutting down...')
  process.exit(0)
})

process.on('SIGTERM', () => {
  console.log('[Logger] Shutting down...')
  process.exit(0)
})

console.log('[Logger] Starting status logger daemon')
console.log(`[Logger] Log file: ${STATUS_LOG_FILE}`)
connect()
