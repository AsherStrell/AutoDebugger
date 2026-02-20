import type { InspectRunStatus, InspectTaskStatus } from '@/lib/inspect/constants'
import { RUN_RETRYABLE_FAILURE_STATUSES, RUN_TERMINAL_STATUSES } from '@/lib/inspect/constants'

const RUN_STATUS_TRANSITIONS: Record<InspectRunStatus, ReadonlyArray<InspectRunStatus>> = {
  draft: ['queued', 'cancelled'],
  queued: ['leasing', 'waiting_approval', 'cancelled', 'timed_out', 'failed_terminal'],
  leasing: ['running', 'failed_retryable', 'failed_terminal', 'cancelled', 'timed_out'],
  running: ['verifying', 'pr_open', 'failed_retryable', 'failed_terminal', 'cancelled', 'timed_out'],
  verifying: ['waiting_approval', 'pr_open', 'completed', 'failed_retryable', 'failed_terminal', 'cancelled', 'timed_out'],
  waiting_approval: ['queued', 'cancelled', 'failed_terminal', 'timed_out'],
  pr_open: ['completed', 'failed_retryable', 'failed_terminal', 'cancelled', 'timed_out'],
  completed: [],
  failed_retryable: ['queued', 'failed_terminal', 'cancelled'],
  failed_terminal: [],
  cancelled: [],
  timed_out: ['queued', 'failed_terminal', 'cancelled'],
}

export function normalizeRunStatus(value: string): InspectRunStatus | null {
  if (value === 'failed') return 'failed_terminal'
  if (Object.prototype.hasOwnProperty.call(RUN_STATUS_TRANSITIONS, value)) {
    return value as InspectRunStatus
  }
  return null
}

export function canTransitionRunStatus(from: InspectRunStatus, to: InspectRunStatus): boolean {
  if (from === to) return true
  return RUN_STATUS_TRANSITIONS[from]?.includes(to) ?? false
}

export function ensureRunTransition(from: InspectRunStatus, to: InspectRunStatus): { ok: true } | { ok: false; error: string } {
  if (canTransitionRunStatus(from, to)) {
    return { ok: true }
  }
  return {
    ok: false,
    error: `Invalid run status transition '${from}' -> '${to}'`,
  }
}

export function mapRunStatusToTaskStatus(status: InspectRunStatus): InspectTaskStatus {
  if (status === 'draft') return 'draft'
  if (status === 'waiting_approval') return 'waiting_approval'
  if (status === 'cancelled') return 'cancelled'
  if (status === 'timed_out') return 'timed_out'
  if (status === 'completed') return 'completed'
  if (status === 'failed_retryable' || status === 'failed_terminal') return 'failed'
  if (status === 'queued' || status === 'leasing') return 'queued'
  return 'running'
}

export function isTerminalRunStatus(status: InspectRunStatus): boolean {
  return RUN_TERMINAL_STATUSES.includes(status)
}

export function isRetryableRunStatus(status: InspectRunStatus): boolean {
  return RUN_RETRYABLE_FAILURE_STATUSES.includes(status)
}
