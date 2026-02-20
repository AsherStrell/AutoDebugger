import { describe, expect, it } from 'vitest'
import { canTransitionRunStatus, mapRunStatusToTaskStatus, normalizeRunStatus } from '@/lib/inspect/fsm'

describe('inspect run fsm', () => {
  it('allows valid transition paths', () => {
    expect(canTransitionRunStatus('queued', 'leasing')).toBe(true)
    expect(canTransitionRunStatus('leasing', 'running')).toBe(true)
    expect(canTransitionRunStatus('running', 'verifying')).toBe(true)
  })

  it('blocks invalid transition paths', () => {
    expect(canTransitionRunStatus('running', 'queued')).toBe(false)
    expect(canTransitionRunStatus('completed', 'running')).toBe(false)
  })

  it('normalizes legacy failed status', () => {
    expect(normalizeRunStatus('failed')).toBe('failed_terminal')
  })

  it('maps run statuses to task statuses', () => {
    expect(mapRunStatusToTaskStatus('leasing')).toBe('queued')
    expect(mapRunStatusToTaskStatus('failed_retryable')).toBe('failed')
    expect(mapRunStatusToTaskStatus('timed_out')).toBe('timed_out')
  })
})
