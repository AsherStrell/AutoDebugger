export const INSPECT_ALLOWED_ROLES = ['full_access', 'operations', 'finance'] as const

export type InspectTaskStatus =
  | 'draft'
  | 'queued'
  | 'running'
  | 'waiting_approval'
  | 'completed'
  | 'failed'
  | 'cancelled'
  | 'timed_out'

export type InspectRunStatus =
  | 'draft'
  | 'queued'
  | 'leasing'
  | 'running'
  | 'verifying'
  | 'waiting_approval'
  | 'pr_open'
  | 'completed'
  | 'failed_retryable'
  | 'failed_terminal'
  | 'cancelled'
  | 'timed_out'

export type InspectStepStatus =
  | 'pending'
  | 'running'
  | 'passed'
  | 'failed'
  | 'skipped'
  | 'cancelled'

export type InspectApprovalStatus = 'pending' | 'approved' | 'rejected' | 'expired'

export type InspectActorType = 'system' | 'user' | 'runner' | 'webhook'

export const RUN_TERMINAL_STATUSES: InspectRunStatus[] = ['completed', 'failed_terminal', 'cancelled', 'timed_out']

export const RUN_ACTIVE_STATUSES: InspectRunStatus[] = [
  'queued',
  'leasing',
  'running',
  'verifying',
  'waiting_approval',
  'pr_open',
]

export const RUN_FAILURE_STATUSES: InspectRunStatus[] = ['failed_retryable', 'failed_terminal', 'timed_out']

export const RUN_RETRYABLE_FAILURE_STATUSES: InspectRunStatus[] = ['failed_retryable', 'timed_out']

export const RUN_CANCELABLE_STATUSES: InspectRunStatus[] = ['queued', 'leasing', 'running', 'verifying', 'waiting_approval', 'pr_open']
