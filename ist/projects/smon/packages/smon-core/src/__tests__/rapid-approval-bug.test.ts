/**
 * Rapid-fire approval bug reproduction test
 *
 * Problem: When detector reports 'waiting' state, smon sends approval.
 * But if detector doesn't update to 'active' before next polling cycle,
 * smon sends approval again, causing multiple "1"s to queue up.
 *
 * This test attempts to reproduce the issue.
 */

import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest'
import type { ApprovalHandler, ApprovalResult, SessionPermissionState } from '../monitor.js'

// We need to mock the external dependencies to test SessionMonitor behavior
vi.mock('child_process', () => ({
  execSync: vi.fn(() => ''),  // tmux exists
}))

vi.mock('@ist/messenger-inbox', () => ({
  InboxProcessor: class {
    start() {}
    stop() {}
  },
}))

vi.mock('@ist/connection-config', () => ({
  getDetectionServer: vi.fn(() => 'http://localhost:3456'),
  getLoggedInUserId: vi.fn(() => 'test-user'),
}))

// Mock DetectionClient to simulate server behavior
let mockOnStatusHandler: ((sessionName: string, cb: (status: any) => void) => () => void) | null = null
let mockOnConnectHandler: ((cb: () => void) => void) | null = null

vi.mock('@ist/detector-client', () => ({
  DetectionClient: class {
    isConnected = true
    onStatus(sessionName: string, cb: (status: any) => void) {
      if (mockOnStatusHandler) {
        return mockOnStatusHandler(sessionName, cb)
      }
      return () => {}
    }
    onConnect(cb: () => void) {
      if (mockOnConnectHandler) {
        mockOnConnectHandler(cb)
      } else {
        setTimeout(cb, 0)
      }
    }
    onDisconnect() {}
    onError() {}
    async connect() {}
    disconnect() {}
  },
}))

// Import after mocks
import { SessionMonitor } from '../monitor.js'
import { execSync } from 'child_process'

describe('Rapid-fire approval bug', () => {
  let monitor: SessionMonitor
  let approvalHandler: ApprovalHandler
  let approvalCalls: Array<{ session: string; screen: string; timestamp: number }>
  let statusCallback: ((status: any) => void) | null = null

  beforeEach(() => {
    vi.clearAllMocks()
    vi.useFakeTimers()

    approvalCalls = []
    statusCallback = null

    // Track all handlePermission calls
    approvalHandler = {
      async handlePermission(session: string, screen: string, state: SessionPermissionState): Promise<ApprovalResult> {
        approvalCalls.push({ session, screen, timestamp: Date.now() })
        return {
          action: 'approved',
          reason: 'test',
          consecutiveApproves: state.consecutiveApproves + 1,
        }
      },
    }

    // Mock tmux exists
    vi.mocked(execSync).mockReturnValue('')

    // Setup mock handlers
    mockOnStatusHandler = (sessionName: string, cb: (status: any) => void) => {
      statusCallback = cb
      return () => {}
    }
    mockOnConnectHandler = (cb: () => void) => {
      setTimeout(cb, 0)
    }
  })

  afterEach(() => {
    vi.useRealTimers()
  })

  it('should NOT send multiple approvals for the same waiting state', async () => {
    // This test should FAIL if the bug exists (before fix)
    // and PASS after the bug is fixed

    monitor = new SessionMonitor(['test-worker'], {
      notifySession: 'test-manager',
      interval: 1500,
      approvalHandler,
      dryRun: true, // Prevent actual notifications
    })

    await monitor.start()

    // Let connection callback fire
    await vi.advanceTimersByTimeAsync(10)

    // Simulate detector reporting 'waiting' state with permission screen
    const permissionScreen = `
Allow Read tool?
Path: /some/file.txt
[Y]es [N]o
`

    // First status update: waiting
    statusCallback!({
      primary: 'waiting',
      detail: 'permission',
      tailContent: permissionScreen,
    })

    // Advance time to trigger first poll cycle
    await vi.advanceTimersByTimeAsync(1500)

    // At this point, approvalHandler should have been called once
    const callsAfterFirst = approvalCalls.length

    // Second status update: STILL waiting (detector hasn't updated yet)
    // This simulates the timing gap where detector is slow to update
    statusCallback!({
      primary: 'waiting',
      detail: 'permission',
      tailContent: permissionScreen,
    })

    // Advance time to trigger second poll cycle
    await vi.advanceTimersByTimeAsync(1500)

    // BUG CHECK: Was handlePermission called again?
    const callsAfterSecond = approvalCalls.length

    console.log('Approval calls:', approvalCalls)
    console.log(`After first poll: ${callsAfterFirst}, After second poll: ${callsAfterSecond}`)

    // If the bug exists, callsAfterSecond > callsAfterFirst
    // This assertion should FAIL if bug exists
    expect(callsAfterSecond).toBe(callsAfterFirst)

    monitor.stop()
  })

  it('should track how many times approval is triggered for same waiting state', async () => {
    // Diagnostic test to understand the behavior

    monitor = new SessionMonitor(['test-worker'], {
      notifySession: 'test-manager',
      interval: 1500,
      approvalHandler,
      dryRun: true,
    })

    await monitor.start()
    await vi.advanceTimersByTimeAsync(10)

    const permissionScreen = `Allow Bash tool? Command: ls`

    // Set waiting state once
    statusCallback!({
      primary: 'waiting',
      detail: 'permission',
      tailContent: permissionScreen,
    })

    // Run 5 polling cycles while detector stays in 'waiting' state
    for (let i = 0; i < 5; i++) {
      await vi.advanceTimersByTimeAsync(1500)
    }

    console.log(`Total approval calls after 5 cycles: ${approvalCalls.length}`)
    console.log('Call timestamps:', approvalCalls.map(c => c.timestamp))

    // Record the actual behavior for diagnosis
    // If bug exists: approvalCalls.length might be 5 (once per cycle)
    // If fixed properly: approvalCalls.length should be 1

    monitor.stop()
  })
})
