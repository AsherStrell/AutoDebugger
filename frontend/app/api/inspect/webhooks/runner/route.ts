import { createHmac, timingSafeEqual } from 'node:crypto'
import { NextRequest, NextResponse } from 'next/server'
import type { InspectRunStatus, InspectStepStatus } from '@/lib/inspect/constants'
import { appendAuditEvent, transitionRunAndTaskStatus } from '@/lib/inspect/run-service'
import { createInspectServiceClient, parsePositiveInt } from '@/lib/inspect/server'

interface RunnerWebhookEnvelope {
  protocolVersion: number
  eventId: string
  eventType:
    | 'run.started'
    | 'run.heartbeat'
    | 'run.launch_requested'
    | 'run.launch_started'
    | 'run.launch_completed'
    | 'run.launch_failed'
    | 'session.heartbeat'
    | 'session.exited'
    | 'run.cleanup_scheduled'
    | 'run.cleanup_completed'
    | 'run.cleanup_failed'
    | 'step.started'
    | 'step.completed'
    | 'artifact.created'
    | 'run.pr_open'
    | 'run.completed'
    | 'run.failed'
    | 'run.timed_out'
    | 'pass.started'
    | 'pass.completed'
    | 'fresh_eyes.completed'
    | 'run.gate_failed'
    | 'run.ready_for_pr'
  runId: number
  sequence: number
  occurredAt?: string
  attempt?: number
  passIndex?: number
  passMax?: number
  passCount?: number
  stepName?: string
  stepStatus?: InspectStepStatus
  summary?: string
  rawLogPath?: string
  metadata?: Record<string, unknown>
  artifactType?: 'log' | 'screenshot' | 'test_report' | 'build_report' | 'diff' | 'other'
  storagePath?: string
  checksumSha256?: string
  sizeBytes?: number
  contentType?: string
  findingsCount?: number
  findingsPath?: string
  findingsFingerprint?: string
  diffFingerprint?: string
  convergenceStatus?: string
  prEligibilityStatus?: 'unknown' | 'eligible' | 'blocked'
  gateReason?: string
  freshEyesProfile?: string
  prNumber?: number
  prUrl?: string
  commitSha?: string
  workBranch?: string
  costCents?: number
  failureReason?: string
  retryClass?: string
  runnerId?: string
  leaseSeconds?: number
  executionMode?: 'inline' | 'hook_launch'
  worktreePath?: string
  worktreeBaseRef?: string
  sessionBackend?: 'tmux' | 'direct'
  sessionId?: string
  sessionStatus?: 'none' | 'starting' | 'active' | 'exited' | 'failed' | 'cleaned'
  runtimeMetadata?: Record<string, unknown>
  cleanupAfter?: string
  cleanupStatus?: 'pending' | 'cleaned' | 'failed' | 'skipped'
}

interface RunShape {
  id: number
  task_id: number
  organization_id: number
  status: string
  attempt: number
  max_attempts: number
  pass_count?: number
  execution_mode?: string | null
  session_status?: string | null
}

function getLegacyRunnerSecret(request: NextRequest): string {
  const direct = request.headers.get('x-inspect-runner-secret')
  if (direct) return direct

  const authHeader = request.headers.get('authorization')
  if (!authHeader) return ''

  const parts = authHeader.split(' ')
  if (parts.length === 2 && parts[0].toLowerCase() === 'bearer') {
    return parts[1]
  }

  return ''
}

function parseTimestampHeader(request: NextRequest): number | null {
  const raw = request.headers.get('x-inspect-timestamp')
  if (!raw) return null

  const parsed = Number(raw)
  if (!Number.isFinite(parsed) || parsed <= 0) return null
  return parsed
}

function buildSignatureBase(timestamp: number, rawBody: string): string {
  return `${timestamp}.${rawBody}`
}

function secureCompareHex(a: string, b: string): boolean {
  try {
    const left = Buffer.from(a, 'utf8')
    const right = Buffer.from(b, 'utf8')
    if (left.length !== right.length) return false
    return timingSafeEqual(left, right)
  } catch {
    return false
  }
}

function isWebhookAuthorized(request: NextRequest, rawBody: string, expectedSecret: string): boolean {
  const legacySecret = getLegacyRunnerSecret(request)
  if (legacySecret && legacySecret === expectedSecret) {
    return true
  }

  const signatureHeader = request.headers.get('x-inspect-signature')
  const timestamp = parseTimestampHeader(request)

  if (!signatureHeader || !timestamp) {
    return false
  }

  // Reject stale signatures (5-minute skew window).
  const nowSeconds = Math.floor(Date.now() / 1000)
  if (Math.abs(nowSeconds - timestamp) > 300) {
    return false
  }

  const expectedSignature = `sha256=${createHmac('sha256', expectedSecret).update(buildSignatureBase(timestamp, rawBody)).digest('hex')}`
  return secureCompareHex(signatureHeader, expectedSignature)
}

function normalizeOccurredAt(value: string | undefined): string {
  if (!value) return new Date().toISOString()
  const parsed = Date.parse(value)
  if (!Number.isFinite(parsed)) return new Date().toISOString()
  return new Date(parsed).toISOString()
}

function computeLeaseExpiry(leaseSeconds?: number): string {
  const ttlSeconds = Number.isFinite(leaseSeconds) ? Math.min(3600, Math.max(15, Math.floor(leaseSeconds ?? 0))) : 90
  return new Date(Date.now() + ttlSeconds * 1000).toISOString()
}

function retryClassIsRetryable(retryClass?: string): boolean {
  if (!retryClass) return false
  const value = retryClass.trim().toLowerCase()
  return value === 'transient' || value === 'infrastructure'
}

function normalizePassIndex(envelope: RunnerWebhookEnvelope, run: RunShape): number {
  const parsed = parsePositiveInt(envelope.passIndex ?? envelope.passCount ?? envelope.attempt ?? run.pass_count ?? 1)
  return parsed ? Math.max(1, parsed) : 1
}

function normalizeExecutionMode(value: string | undefined): 'inline' | 'hook_launch' | null {
  const normalized = (value ?? '').trim().toLowerCase()
  if (normalized === 'inline' || normalized === 'hook_launch') return normalized
  return null
}

function normalizeSessionBackend(value: string | undefined): 'tmux' | 'direct' | null {
  const normalized = (value ?? '').trim().toLowerCase()
  if (normalized === 'tmux' || normalized === 'direct') return normalized
  return null
}

function normalizeSessionStatus(value: string | undefined): 'none' | 'starting' | 'active' | 'exited' | 'failed' | 'cleaned' | null {
  const normalized = (value ?? '').trim().toLowerCase()
  if (
    normalized === 'none'
    || normalized === 'starting'
    || normalized === 'active'
    || normalized === 'exited'
    || normalized === 'failed'
    || normalized === 'cleaned'
  ) {
    return normalized
  }
  return null
}

function normalizeCleanupStatus(value: string | undefined): 'pending' | 'cleaned' | 'failed' | 'skipped' | null {
  const normalized = (value ?? '').trim().toLowerCase()
  if (normalized === 'pending' || normalized === 'cleaned' || normalized === 'failed' || normalized === 'skipped') {
    return normalized
  }
  return null
}

function normalizeCleanupAfter(value: string | undefined): string | null {
  if (!value) return null
  const parsed = Date.parse(value)
  if (!Number.isFinite(parsed)) return null
  return new Date(parsed).toISOString()
}

function defaultCleanupAfter(): string {
  const ttlHoursRaw = Number(process.env.INSPECT_CLEANUP_TTL_HOURS ?? 24)
  const ttlHours = Number.isFinite(ttlHoursRaw) ? Math.min(168, Math.max(1, Math.floor(ttlHoursRaw))) : 24
  return new Date(Date.now() + ttlHours * 60 * 60 * 1000).toISOString()
}

function cleanupAfterOrDefault(value: string | undefined): string {
  return normalizeCleanupAfter(value) ?? defaultCleanupAfter()
}

function runtimePatchFromEnvelope(envelope: RunnerWebhookEnvelope): Record<string, unknown> {
  const patch: Record<string, unknown> = {}
  const executionMode = normalizeExecutionMode(envelope.executionMode)
  const sessionBackend = normalizeSessionBackend(envelope.sessionBackend)
  const sessionStatus = normalizeSessionStatus(envelope.sessionStatus)
  const cleanupStatus = normalizeCleanupStatus(envelope.cleanupStatus)
  const cleanupAfter = normalizeCleanupAfter(envelope.cleanupAfter)

  if (executionMode) patch.execution_mode = executionMode
  if (typeof envelope.worktreePath === 'string') patch.worktree_path = envelope.worktreePath || null
  if (typeof envelope.worktreeBaseRef === 'string') patch.worktree_base_ref = envelope.worktreeBaseRef || null
  if (sessionBackend) patch.session_backend = sessionBackend
  if (typeof envelope.sessionId === 'string') patch.session_id = envelope.sessionId || null
  if (sessionStatus) patch.session_status = sessionStatus
  if (cleanupStatus) patch.cleanup_status = cleanupStatus
  if (cleanupAfter) patch.cleanup_after = cleanupAfter
  if (envelope.runtimeMetadata && typeof envelope.runtimeMetadata === 'object') {
    patch.runtime_metadata_json = envelope.runtimeMetadata
  }

  return patch
}

async function upsertRunStepRow(
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  serviceClient: any,
  row: Record<string, unknown>,
): Promise<{ ok: true } | { ok: false; error: string }> {
  let response = await serviceClient
    .from('agent_run_steps')
    .upsert(row, { onConflict: 'run_id,pass_index,step_name' })

  if (!response.error) {
    return { ok: true }
  }

  const message = String(response.error.message ?? '')
  if (!message.includes('pass_index') && !message.includes('run_id,pass_index,step_name')) {
    return { ok: false, error: 'Failed to upsert run step row' }
  }

  const fallback = { ...row }
  delete fallback.pass_index

  response = await serviceClient
    .from('agent_run_steps')
    .upsert(fallback, { onConflict: 'run_id,step_name' })

  if (response.error) {
    return { ok: false, error: 'Failed to upsert run step row' }
  }

  return { ok: true }
}

async function markEventProcessed(
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  serviceClient: any,
  eventRowId: number,
  errorMessage?: string,
): Promise<void> {
  await serviceClient
    .from('agent_runner_events')
    .update({
      processed_at: new Date().toISOString(),
      processing_error: errorMessage ?? null,
    })
    .eq('id', eventRowId)
}

async function insertRunnerEvent(
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  serviceClient: any,
  run: RunShape,
  envelope: RunnerWebhookEnvelope,
  occurredAt: string,
): Promise<{ ok: true; eventRowId: number } | { ok: false; status: number; error: string; duplicate?: boolean }> {
  const eventRow = {
    organization_id: run.organization_id,
    run_id: run.id,
    event_id: envelope.eventId,
    event_type: envelope.eventType,
    sequence: envelope.sequence,
    protocol_version: envelope.protocolVersion,
    occurred_at: occurredAt,
    payload_json: envelope,
  }

  const { data, error } = await serviceClient
    .from('agent_runner_events')
    .insert(eventRow)
    .select('id')
    .single()

  if (error) {
    if (String(error.code ?? '') === '23505') {
      return {
        ok: false,
        status: 200,
        error: 'Duplicate runner event ignored',
        duplicate: true,
      }
    }

    return {
      ok: false,
      status: 500,
      error: 'Failed to store runner event',
    }
  }

  return { ok: true, eventRowId: data.id }
}

async function handleRunStarted(
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  serviceClient: any,
  run: RunShape,
  envelope: RunnerWebhookEnvelope,
  occurredAt: string,
): Promise<{ ok: true } | { ok: false; error: string }> {
  const transition = await transitionRunAndTaskStatus(serviceClient, {
    organizationId: run.organization_id,
    runId: run.id,
    taskId: run.task_id,
    nextRunStatus: 'running',
    runPatch: {
      started_at: occurredAt,
      lease_owner: envelope.runnerId ?? null,
      lease_expires_at: computeLeaseExpiry(envelope.leaseSeconds),
      execution_mode: normalizeExecutionMode(envelope.executionMode) ?? run.execution_mode ?? 'inline',
      convergence_status: 'in_progress',
      pr_eligibility_status: 'unknown',
      pr_gate_failure_reason: null,
      pass_count: normalizePassIndex(envelope, run) - 1,
      latest_findings_count: 0,
      findings_fingerprint: null,
      diff_fingerprint: null,
      last_heartbeat_at: occurredAt,
      ...(envelope.freshEyesProfile ? { fresh_eyes_profile: envelope.freshEyesProfile } : {}),
      ...runtimePatchFromEnvelope(envelope),
    },
  })

  if (!transition.ok) return { ok: false, error: transition.error }
  return { ok: true }
}

async function handleRunHeartbeat(
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  serviceClient: any,
  run: RunShape,
  envelope: RunnerWebhookEnvelope,
): Promise<{ ok: true } | { ok: false; error: string }> {
  const currentStatus = run.status as InspectRunStatus
  if (currentStatus === 'completed' || currentStatus === 'failed_terminal' || currentStatus === 'cancelled' || currentStatus === 'timed_out') {
    return { ok: true }
  }

  const { error } = await serviceClient
    .from('agent_runs')
    .update({
      lease_owner: envelope.runnerId ?? null,
      lease_expires_at: computeLeaseExpiry(envelope.leaseSeconds),
      last_heartbeat_at: new Date().toISOString(),
      ...runtimePatchFromEnvelope(envelope),
    })
    .eq('id', run.id)

  if (error) {
    return { ok: false, error: 'Failed to refresh run lease' }
  }

  return { ok: true }
}

async function handleRunLaunchRequested(
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  serviceClient: any,
  run: RunShape,
  envelope: RunnerWebhookEnvelope,
  occurredAt: string,
): Promise<{ ok: true } | { ok: false; error: string }> {
  const patch = {
    execution_mode: 'hook_launch',
    session_status: 'starting',
    last_heartbeat_at: occurredAt,
    ...runtimePatchFromEnvelope(envelope),
  }

  const { error } = await serviceClient
    .from('agent_runs')
    .update(patch)
    .eq('id', run.id)

  if (error) return { ok: false, error: 'Failed to persist launch_requested state' }
  return { ok: true }
}

async function handleRunLaunchStarted(
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  serviceClient: any,
  run: RunShape,
  envelope: RunnerWebhookEnvelope,
  occurredAt: string,
): Promise<{ ok: true } | { ok: false; error: string }> {
  const patch = {
    execution_mode: 'hook_launch',
    session_status: 'starting',
    launched_at: occurredAt,
    last_heartbeat_at: occurredAt,
    ...runtimePatchFromEnvelope(envelope),
  }

  const { error } = await serviceClient
    .from('agent_runs')
    .update(patch)
    .eq('id', run.id)

  if (error) return { ok: false, error: 'Failed to persist launch_started state' }
  return { ok: true }
}

async function handleRunLaunchCompleted(
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  serviceClient: any,
  run: RunShape,
  envelope: RunnerWebhookEnvelope,
  occurredAt: string,
): Promise<{ ok: true } | { ok: false; error: string }> {
  const patch = {
    execution_mode: 'hook_launch',
    session_status: 'active',
    launched_at: occurredAt,
    last_heartbeat_at: occurredAt,
    ...runtimePatchFromEnvelope(envelope),
  }

  const { error } = await serviceClient
    .from('agent_runs')
    .update(patch)
    .eq('id', run.id)

  if (error) return { ok: false, error: 'Failed to persist launch_completed state' }
  return { ok: true }
}

async function handleRunLaunchFailed(
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  serviceClient: any,
  run: RunShape,
  envelope: RunnerWebhookEnvelope,
  occurredAt: string,
): Promise<{ ok: true } | { ok: false; error: string }> {
  const reason = envelope.failureReason ?? envelope.gateReason ?? envelope.summary ?? 'Run launch failed.'

  const transition = await transitionRunAndTaskStatus(serviceClient, {
    organizationId: run.organization_id,
    runId: run.id,
    taskId: run.task_id,
    nextRunStatus: 'failed_terminal',
    runPatch: {
      ended_at: occurredAt,
      failure_reason: reason,
      lease_owner: null,
      lease_expires_at: null,
      convergence_status: envelope.convergenceStatus ?? 'blocked',
      pr_eligibility_status: 'blocked',
      pr_gate_failure_reason: reason,
      execution_mode: 'hook_launch',
      session_status: 'failed',
      cleanup_status: normalizeCleanupStatus(envelope.cleanupStatus) ?? 'pending',
      cleanup_after: cleanupAfterOrDefault(envelope.cleanupAfter),
      ...runtimePatchFromEnvelope(envelope),
    },
  })

  if (!transition.ok) return { ok: false, error: transition.error }
  return { ok: true }
}

async function handleSessionHeartbeat(
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  serviceClient: any,
  run: RunShape,
  envelope: RunnerWebhookEnvelope,
  occurredAt: string,
): Promise<{ ok: true } | { ok: false; error: string }> {
  const patch = {
    session_status: normalizeSessionStatus(envelope.sessionStatus) ?? 'active',
    last_heartbeat_at: occurredAt,
    lease_owner: envelope.runnerId ?? null,
    lease_expires_at: computeLeaseExpiry(envelope.leaseSeconds),
    ...runtimePatchFromEnvelope(envelope),
  }

  const { error } = await serviceClient
    .from('agent_runs')
    .update(patch)
    .eq('id', run.id)

  if (error) return { ok: false, error: 'Failed to update session heartbeat' }
  return { ok: true }
}

async function handleSessionExited(
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  serviceClient: any,
  run: RunShape,
  envelope: RunnerWebhookEnvelope,
  occurredAt: string,
): Promise<{ ok: true } | { ok: false; error: string }> {
  const isTerminal = run.status === 'completed'
    || run.status === 'failed_terminal'
    || run.status === 'cancelled'
    || run.status === 'timed_out'
  const reason = envelope.failureReason ?? envelope.summary ?? 'Autonomous session exited unexpectedly.'

  if (isTerminal) {
    const { error } = await serviceClient
      .from('agent_runs')
      .update({
        session_status: 'exited',
        last_heartbeat_at: occurredAt,
        ...runtimePatchFromEnvelope(envelope),
      })
      .eq('id', run.id)

    if (error) return { ok: false, error: 'Failed to persist terminal session exit state' }
    return { ok: true }
  }

  const shouldRetry = retryClassIsRetryable(envelope.retryClass) && run.attempt < run.max_attempts
  const nextRunStatus: InspectRunStatus = shouldRetry ? 'failed_retryable' : 'failed_terminal'
  const transition = await transitionRunAndTaskStatus(serviceClient, {
    organizationId: run.organization_id,
    runId: run.id,
    taskId: run.task_id,
    nextRunStatus,
    runPatch: {
      ended_at: occurredAt,
      failure_reason: reason,
      lease_owner: null,
      lease_expires_at: null,
      convergence_status: envelope.convergenceStatus ?? 'blocked',
      pr_eligibility_status: 'blocked',
      pr_gate_failure_reason: reason,
      session_status: 'exited',
      last_heartbeat_at: occurredAt,
      cleanup_status: normalizeCleanupStatus(envelope.cleanupStatus) ?? 'pending',
      cleanup_after: cleanupAfterOrDefault(envelope.cleanupAfter),
      ...runtimePatchFromEnvelope(envelope),
    },
  })

  if (!transition.ok) return { ok: false, error: transition.error }
  return { ok: true }
}

async function handleRunCleanupScheduled(
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  serviceClient: any,
  run: RunShape,
  envelope: RunnerWebhookEnvelope,
): Promise<{ ok: true } | { ok: false; error: string }> {
  const patch = {
    cleanup_status: normalizeCleanupStatus(envelope.cleanupStatus) ?? 'pending',
    cleanup_after: cleanupAfterOrDefault(envelope.cleanupAfter),
    ...runtimePatchFromEnvelope(envelope),
  }

  const { error } = await serviceClient
    .from('agent_runs')
    .update(patch)
    .eq('id', run.id)

  if (error) return { ok: false, error: 'Failed to persist cleanup schedule state' }
  return { ok: true }
}

async function handleRunCleanupCompleted(
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  serviceClient: any,
  run: RunShape,
  envelope: RunnerWebhookEnvelope,
  occurredAt: string,
): Promise<{ ok: true } | { ok: false; error: string }> {
  const patch = {
    cleanup_status: 'cleaned',
    cleanup_after: normalizeCleanupAfter(envelope.cleanupAfter),
    session_status: 'cleaned',
    last_heartbeat_at: occurredAt,
    ...runtimePatchFromEnvelope(envelope),
  }

  const { error } = await serviceClient
    .from('agent_runs')
    .update(patch)
    .eq('id', run.id)

  if (error) return { ok: false, error: 'Failed to persist cleanup completed state' }
  return { ok: true }
}

async function handleRunCleanupFailed(
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  serviceClient: any,
  run: RunShape,
  envelope: RunnerWebhookEnvelope,
  occurredAt: string,
): Promise<{ ok: true } | { ok: false; error: string }> {
  const patch = {
    cleanup_status: 'failed',
    last_heartbeat_at: occurredAt,
    ...runtimePatchFromEnvelope(envelope),
  }

  const { error } = await serviceClient
    .from('agent_runs')
    .update(patch)
    .eq('id', run.id)

  if (error) return { ok: false, error: 'Failed to persist cleanup failure state' }
  return { ok: true }
}

async function handleStepStarted(
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  serviceClient: any,
  run: RunShape,
  envelope: RunnerWebhookEnvelope,
  occurredAt: string,
): Promise<{ ok: true } | { ok: false; error: string }> {
  if (!envelope.stepName) {
    return { ok: false, error: 'stepName is required for step.started' }
  }

  const transition = await transitionRunAndTaskStatus(serviceClient, {
    organizationId: run.organization_id,
    runId: run.id,
    taskId: run.task_id,
    nextRunStatus: 'verifying',
  })

  if (!transition.ok && !transition.error.includes('Invalid run transition')) {
    return { ok: false, error: transition.error }
  }

  const passIndex = normalizePassIndex(envelope, run)
  const upsert = await upsertRunStepRow(serviceClient, {
    organization_id: run.organization_id,
    run_id: run.id,
    step_name: envelope.stepName,
    status: 'running',
    started_at: occurredAt,
    summary: envelope.summary ?? null,
    raw_log_path: envelope.rawLogPath ?? null,
    metadata_json: {
      ...(envelope.metadata ?? {}),
      pass_index: passIndex,
    },
    attempt: Math.max(1, envelope.attempt ?? run.attempt ?? 1),
    retry_class: envelope.retryClass ?? 'none',
    started_by_runner_id: envelope.runnerId ?? null,
    pass_index: passIndex,
  })

  if (!upsert.ok) {
    return { ok: false, error: 'Failed to upsert run step start' }
  }

  return { ok: true }
}

async function handleStepCompleted(
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  serviceClient: any,
  run: RunShape,
  envelope: RunnerWebhookEnvelope,
  occurredAt: string,
): Promise<{ ok: true } | { ok: false; error: string }> {
  if (!envelope.stepName) {
    return { ok: false, error: 'stepName is required for step.completed' }
  }

  const stepStatus: InspectStepStatus = envelope.stepStatus ?? 'passed'
  const passIndex = normalizePassIndex(envelope, run)

  const upsert = await upsertRunStepRow(serviceClient, {
    organization_id: run.organization_id,
    run_id: run.id,
    step_name: envelope.stepName,
    status: stepStatus,
    ended_at: occurredAt,
    summary: envelope.summary ?? null,
    raw_log_path: envelope.rawLogPath ?? null,
    metadata_json: {
      ...(envelope.metadata ?? {}),
      pass_index: passIndex,
    },
    attempt: Math.max(1, envelope.attempt ?? run.attempt ?? 1),
    retry_class: envelope.retryClass ?? 'none',
    started_by_runner_id: envelope.runnerId ?? null,
    pass_index: passIndex,
  })

  if (!upsert.ok) {
    return { ok: false, error: 'Failed to upsert completed step' }
  }

  if (envelope.storagePath && envelope.artifactType) {
    const { error: artifactError } = await serviceClient
      .from('agent_artifacts')
      .insert({
        organization_id: run.organization_id,
        run_id: run.id,
        artifact_type: envelope.artifactType,
        storage_path: envelope.storagePath,
        checksum_sha256: envelope.checksumSha256 ?? null,
        size_bytes: typeof envelope.sizeBytes === 'number' ? Math.max(0, Math.floor(envelope.sizeBytes)) : null,
        content_type: envelope.contentType ?? null,
        metadata_json: envelope.metadata ?? {},
      })

    if (artifactError) {
      return { ok: false, error: 'Failed to insert step artifact' }
    }
  }

  return { ok: true }
}

async function handleArtifactCreated(
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  serviceClient: any,
  run: RunShape,
  envelope: RunnerWebhookEnvelope,
): Promise<{ ok: true } | { ok: false; error: string }> {
  if (!envelope.storagePath || !envelope.artifactType) {
    return { ok: false, error: 'artifactType and storagePath are required for artifact.created' }
  }

  const { error } = await serviceClient
    .from('agent_artifacts')
    .insert({
      organization_id: run.organization_id,
      run_id: run.id,
      artifact_type: envelope.artifactType,
      storage_path: envelope.storagePath,
      checksum_sha256: envelope.checksumSha256 ?? null,
      size_bytes: typeof envelope.sizeBytes === 'number' ? Math.max(0, Math.floor(envelope.sizeBytes)) : null,
      content_type: envelope.contentType ?? null,
      metadata_json: envelope.metadata ?? {},
    })

  if (error) {
    return { ok: false, error: 'Failed to insert artifact' }
  }

  return { ok: true }
}

async function handleRunPrOpen(
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  serviceClient: any,
  run: RunShape,
  envelope: RunnerWebhookEnvelope,
): Promise<{ ok: true } | { ok: false; error: string }> {
  const transition = await transitionRunAndTaskStatus(serviceClient, {
    organizationId: run.organization_id,
    runId: run.id,
    taskId: run.task_id,
    nextRunStatus: 'pr_open',
    runPatch: {
      pr_number: envelope.prNumber ?? null,
      pr_url: envelope.prUrl ?? null,
      commit_sha: envelope.commitSha ?? null,
      work_branch: envelope.workBranch ?? null,
      ...runtimePatchFromEnvelope(envelope),
    },
  })

  if (!transition.ok) return { ok: false, error: transition.error }
  return { ok: true }
}

async function handleRunCompleted(
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  serviceClient: any,
  run: RunShape,
  envelope: RunnerWebhookEnvelope,
  occurredAt: string,
): Promise<{ ok: true } | { ok: false; error: string }> {
  const passIndex = normalizePassIndex(envelope, run)
  const transition = await transitionRunAndTaskStatus(serviceClient, {
    organizationId: run.organization_id,
    runId: run.id,
    taskId: run.task_id,
    nextRunStatus: 'completed',
    runPatch: {
      ended_at: occurredAt,
      pr_number: envelope.prNumber ?? null,
      pr_url: envelope.prUrl ?? null,
      commit_sha: envelope.commitSha ?? null,
      work_branch: envelope.workBranch ?? null,
      cost_cents: typeof envelope.costCents === 'number' ? Math.max(0, Math.floor(envelope.costCents)) : 0,
      lease_owner: null,
      lease_expires_at: null,
      pass_count: passIndex,
      convergence_status: envelope.convergenceStatus ?? 'converged',
      latest_findings_count: Math.max(0, Number(envelope.findingsCount ?? 0)),
      findings_fingerprint: envelope.findingsFingerprint ?? null,
      diff_fingerprint: envelope.diffFingerprint ?? null,
      pr_eligibility_status: envelope.prEligibilityStatus ?? 'eligible',
      pr_gate_failure_reason: null,
      cleanup_status: normalizeCleanupStatus(envelope.cleanupStatus) ?? 'pending',
      cleanup_after: cleanupAfterOrDefault(envelope.cleanupAfter),
      session_status: normalizeSessionStatus(envelope.sessionStatus) ?? 'exited',
      ...runtimePatchFromEnvelope(envelope),
    },
  })

  if (!transition.ok) return { ok: false, error: transition.error }
  return { ok: true }
}

async function handleRunFailed(
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  serviceClient: any,
  run: RunShape,
  envelope: RunnerWebhookEnvelope,
  occurredAt: string,
): Promise<{ ok: true } | { ok: false; error: string }> {
  const shouldBeRetryable = retryClassIsRetryable(envelope.retryClass) && run.attempt < run.max_attempts
  const nextStatus: InspectRunStatus = shouldBeRetryable ? 'failed_retryable' : 'failed_terminal'
  const passIndex = normalizePassIndex(envelope, run)

  const transition = await transitionRunAndTaskStatus(serviceClient, {
    organizationId: run.organization_id,
    runId: run.id,
    taskId: run.task_id,
    nextRunStatus: nextStatus,
    runPatch: {
      ended_at: occurredAt,
      failure_reason: envelope.failureReason ?? envelope.summary ?? 'Runner reported failure.',
      lease_owner: null,
      lease_expires_at: null,
      pass_count: passIndex,
      convergence_status: envelope.convergenceStatus ?? 'step_failed',
      latest_findings_count: Math.max(0, Number(envelope.findingsCount ?? 0)),
      findings_fingerprint: envelope.findingsFingerprint ?? null,
      diff_fingerprint: envelope.diffFingerprint ?? null,
      pr_eligibility_status: envelope.prEligibilityStatus ?? 'blocked',
      pr_gate_failure_reason: envelope.gateReason ?? envelope.failureReason ?? envelope.summary ?? 'Run failed.',
      cleanup_status: normalizeCleanupStatus(envelope.cleanupStatus) ?? 'pending',
      cleanup_after: cleanupAfterOrDefault(envelope.cleanupAfter),
      session_status: normalizeSessionStatus(envelope.sessionStatus) ?? 'failed',
      ...runtimePatchFromEnvelope(envelope),
    },
  })

  if (!transition.ok) return { ok: false, error: transition.error }
  return { ok: true }
}

async function handleRunTimedOut(
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  serviceClient: any,
  run: RunShape,
  envelope: RunnerWebhookEnvelope,
  occurredAt: string,
): Promise<{ ok: true } | { ok: false; error: string }> {
  const passIndex = normalizePassIndex(envelope, run)
  const transition = await transitionRunAndTaskStatus(serviceClient, {
    organizationId: run.organization_id,
    runId: run.id,
    taskId: run.task_id,
    nextRunStatus: 'timed_out',
    runPatch: {
      ended_at: occurredAt,
      failure_reason: envelope.failureReason ?? envelope.summary ?? 'Run timed out.',
      lease_owner: null,
      lease_expires_at: null,
      pass_count: passIndex,
      convergence_status: 'timed_out',
      latest_findings_count: Math.max(0, Number(envelope.findingsCount ?? 0)),
      findings_fingerprint: envelope.findingsFingerprint ?? null,
      diff_fingerprint: envelope.diffFingerprint ?? null,
      pr_eligibility_status: 'blocked',
      pr_gate_failure_reason: envelope.gateReason ?? envelope.failureReason ?? envelope.summary ?? 'Run timed out.',
      cleanup_status: normalizeCleanupStatus(envelope.cleanupStatus) ?? 'pending',
      cleanup_after: cleanupAfterOrDefault(envelope.cleanupAfter),
      session_status: normalizeSessionStatus(envelope.sessionStatus) ?? 'exited',
      ...runtimePatchFromEnvelope(envelope),
    },
  })

  if (!transition.ok) return { ok: false, error: transition.error }
  return { ok: true }
}

async function handlePassStarted(
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  serviceClient: any,
  run: RunShape,
  envelope: RunnerWebhookEnvelope,
): Promise<{ ok: true } | { ok: false; error: string }> {
  const passIndex = normalizePassIndex(envelope, run)
  const { error } = await serviceClient
    .from('agent_runs')
    .update({
      pass_count: passIndex,
      convergence_status: 'in_progress',
      last_heartbeat_at: new Date().toISOString(),
      ...(envelope.freshEyesProfile ? { fresh_eyes_profile: envelope.freshEyesProfile } : {}),
      ...runtimePatchFromEnvelope(envelope),
    })
    .eq('id', run.id)

  if (error) {
    return { ok: false, error: 'Failed to update pass start state' }
  }

  return { ok: true }
}

async function handlePassCompleted(
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  serviceClient: any,
  run: RunShape,
  envelope: RunnerWebhookEnvelope,
): Promise<{ ok: true } | { ok: false; error: string }> {
  const passIndex = normalizePassIndex(envelope, run)
  const findingsCount = Math.max(0, Number(envelope.findingsCount ?? 0))
  const { error } = await serviceClient
    .from('agent_runs')
    .update({
      pass_count: passIndex,
      latest_findings_count: findingsCount,
      findings_fingerprint: envelope.findingsFingerprint ?? null,
      diff_fingerprint: envelope.diffFingerprint ?? null,
      convergence_status: findingsCount === 0 ? 'converged' : 'in_progress',
      last_heartbeat_at: new Date().toISOString(),
      ...(envelope.freshEyesProfile ? { fresh_eyes_profile: envelope.freshEyesProfile } : {}),
      ...runtimePatchFromEnvelope(envelope),
    })
    .eq('id', run.id)

  if (error) {
    return { ok: false, error: 'Failed to update pass completion state' }
  }

  if (envelope.findingsPath) {
    const { error: artifactError } = await serviceClient
      .from('agent_artifacts')
      .insert({
        organization_id: run.organization_id,
        run_id: run.id,
        artifact_type: 'other',
        storage_path: envelope.findingsPath,
        content_type: 'application/json',
        metadata_json: {
          pass_index: passIndex,
          findings_count: findingsCount,
          findings_fingerprint: envelope.findingsFingerprint ?? null,
          diff_fingerprint: envelope.diffFingerprint ?? null,
        },
      })

    if (artifactError) {
      return { ok: false, error: 'Failed to insert pass findings artifact' }
    }
  }

  return { ok: true }
}

async function handleFreshEyesCompleted(
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  serviceClient: any,
  run: RunShape,
  envelope: RunnerWebhookEnvelope,
  occurredAt: string,
): Promise<{ ok: true } | { ok: false; error: string }> {
  const passIndex = normalizePassIndex(envelope, run)
  const findingsCount = Math.max(0, Number(envelope.findingsCount ?? 0))
  const status: InspectStepStatus = findingsCount === 0 ? 'passed' : 'failed'

  const upsert = await upsertRunStepRow(serviceClient, {
    organization_id: run.organization_id,
    run_id: run.id,
    step_name: 'fresh_eyes',
    status,
    ended_at: occurredAt,
    summary: envelope.summary ?? null,
    raw_log_path: envelope.rawLogPath ?? envelope.findingsPath ?? null,
    metadata_json: {
      ...(envelope.metadata ?? {}),
      pass_index: passIndex,
      findings_count: findingsCount,
      findings_fingerprint: envelope.findingsFingerprint ?? null,
      diff_fingerprint: envelope.diffFingerprint ?? null,
      profile: envelope.freshEyesProfile ?? null,
    },
    attempt: Math.max(1, envelope.attempt ?? run.attempt ?? 1),
    retry_class: envelope.retryClass ?? 'none',
    started_by_runner_id: envelope.runnerId ?? null,
    pass_index: passIndex,
  })

  if (!upsert.ok) {
    return { ok: false, error: 'Failed to upsert fresh-eyes step result' }
  }

  const { error: runUpdateError } = await serviceClient
    .from('agent_runs')
    .update({
      latest_findings_count: findingsCount,
      findings_fingerprint: envelope.findingsFingerprint ?? null,
      diff_fingerprint: envelope.diffFingerprint ?? null,
      pass_count: passIndex,
      last_heartbeat_at: new Date().toISOString(),
      ...(envelope.freshEyesProfile ? { fresh_eyes_profile: envelope.freshEyesProfile } : {}),
      ...runtimePatchFromEnvelope(envelope),
    })
    .eq('id', run.id)

  if (runUpdateError) {
    return { ok: false, error: 'Failed to update run with fresh-eyes results' }
  }

  return { ok: true }
}

async function handleRunGateFailed(
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  serviceClient: any,
  run: RunShape,
  envelope: RunnerWebhookEnvelope,
  occurredAt: string,
): Promise<{ ok: true } | { ok: false; error: string }> {
  const passIndex = normalizePassIndex(envelope, run)
  const findingsCount = Math.max(0, Number(envelope.findingsCount ?? 0))
  const reason = envelope.gateReason ?? envelope.failureReason ?? envelope.summary ?? 'PR gate failed.'

  const transition = await transitionRunAndTaskStatus(serviceClient, {
    organizationId: run.organization_id,
    runId: run.id,
    taskId: run.task_id,
    nextRunStatus: 'failed_terminal',
    runPatch: {
      ended_at: occurredAt,
      failure_reason: reason,
      lease_owner: null,
      lease_expires_at: null,
      pass_count: passIndex,
      convergence_status: envelope.convergenceStatus ?? 'blocked',
      latest_findings_count: findingsCount,
      findings_fingerprint: envelope.findingsFingerprint ?? null,
      diff_fingerprint: envelope.diffFingerprint ?? null,
      pr_eligibility_status: 'blocked',
      pr_gate_failure_reason: reason,
      cleanup_status: normalizeCleanupStatus(envelope.cleanupStatus) ?? 'pending',
      cleanup_after: cleanupAfterOrDefault(envelope.cleanupAfter),
      session_status: normalizeSessionStatus(envelope.sessionStatus) ?? 'failed',
      ...runtimePatchFromEnvelope(envelope),
    },
  })

  if (!transition.ok) return { ok: false, error: transition.error }
  return { ok: true }
}

async function handleRunReadyForPr(
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  serviceClient: any,
  run: RunShape,
  envelope: RunnerWebhookEnvelope,
  occurredAt: string,
): Promise<{ ok: true } | { ok: false; error: string }> {
  const passIndex = normalizePassIndex(envelope, run)
  const findingsCount = Math.max(0, Number(envelope.findingsCount ?? 0))
  const runPatch = {
    ended_at: occurredAt,
    lease_owner: null,
    lease_expires_at: null,
    pass_count: passIndex,
    convergence_status: envelope.convergenceStatus ?? 'converged',
    latest_findings_count: findingsCount,
    findings_fingerprint: envelope.findingsFingerprint ?? null,
    diff_fingerprint: envelope.diffFingerprint ?? null,
    pr_eligibility_status: envelope.prEligibilityStatus ?? 'eligible',
    pr_gate_failure_reason: null,
    cleanup_status: normalizeCleanupStatus(envelope.cleanupStatus) ?? 'pending',
    cleanup_after: cleanupAfterOrDefault(envelope.cleanupAfter),
    session_status: normalizeSessionStatus(envelope.sessionStatus) ?? 'exited',
    ...runtimePatchFromEnvelope(envelope),
  }

  const transition = await transitionRunAndTaskStatus(serviceClient, {
    organizationId: run.organization_id,
    runId: run.id,
    taskId: run.task_id,
    nextRunStatus: 'completed',
    runPatch,
  })

  if (transition.ok) return { ok: true }
  if (!transition.error.includes("-> 'completed'")) {
    return { ok: false, error: transition.error }
  }

  const toVerifying = await transitionRunAndTaskStatus(serviceClient, {
    organizationId: run.organization_id,
    runId: run.id,
    taskId: run.task_id,
    nextRunStatus: 'verifying',
  })

  if (!toVerifying.ok) {
    return { ok: false, error: toVerifying.error }
  }

  const toCompleted = await transitionRunAndTaskStatus(serviceClient, {
    organizationId: run.organization_id,
    runId: run.id,
    taskId: run.task_id,
    nextRunStatus: 'completed',
    runPatch,
  })

  if (!toCompleted.ok) return { ok: false, error: toCompleted.error }
  return { ok: true }
}

async function applyRunnerEvent(
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  serviceClient: any,
  run: RunShape,
  envelope: RunnerWebhookEnvelope,
  occurredAt: string,
): Promise<{ ok: true } | { ok: false; error: string }> {
  switch (envelope.eventType) {
    case 'run.started':
      return handleRunStarted(serviceClient, run, envelope, occurredAt)
    case 'run.heartbeat':
      return handleRunHeartbeat(serviceClient, run, envelope)
    case 'run.launch_requested':
      return handleRunLaunchRequested(serviceClient, run, envelope, occurredAt)
    case 'run.launch_started':
      return handleRunLaunchStarted(serviceClient, run, envelope, occurredAt)
    case 'run.launch_completed':
      return handleRunLaunchCompleted(serviceClient, run, envelope, occurredAt)
    case 'run.launch_failed':
      return handleRunLaunchFailed(serviceClient, run, envelope, occurredAt)
    case 'session.heartbeat':
      return handleSessionHeartbeat(serviceClient, run, envelope, occurredAt)
    case 'session.exited':
      return handleSessionExited(serviceClient, run, envelope, occurredAt)
    case 'run.cleanup_scheduled':
      return handleRunCleanupScheduled(serviceClient, run, envelope)
    case 'run.cleanup_completed':
      return handleRunCleanupCompleted(serviceClient, run, envelope, occurredAt)
    case 'run.cleanup_failed':
      return handleRunCleanupFailed(serviceClient, run, envelope, occurredAt)
    case 'step.started':
      return handleStepStarted(serviceClient, run, envelope, occurredAt)
    case 'step.completed':
      return handleStepCompleted(serviceClient, run, envelope, occurredAt)
    case 'artifact.created':
      return handleArtifactCreated(serviceClient, run, envelope)
    case 'run.pr_open':
      return handleRunPrOpen(serviceClient, run, envelope)
    case 'run.completed':
      return handleRunCompleted(serviceClient, run, envelope, occurredAt)
    case 'run.failed':
      return handleRunFailed(serviceClient, run, envelope, occurredAt)
    case 'run.timed_out':
      return handleRunTimedOut(serviceClient, run, envelope, occurredAt)
    case 'pass.started':
      return handlePassStarted(serviceClient, run, envelope)
    case 'pass.completed':
      return handlePassCompleted(serviceClient, run, envelope)
    case 'fresh_eyes.completed':
      return handleFreshEyesCompleted(serviceClient, run, envelope, occurredAt)
    case 'run.gate_failed':
      return handleRunGateFailed(serviceClient, run, envelope, occurredAt)
    case 'run.ready_for_pr':
      return handleRunReadyForPr(serviceClient, run, envelope, occurredAt)
    default:
      return { ok: false, error: `Unsupported event type '${envelope.eventType}'` }
  }
}

export async function POST(request: NextRequest) {
  const expectedSecret = process.env.INSPECT_RUNNER_WEBHOOK_SECRET

  if (!expectedSecret) {
    return NextResponse.json({ error: 'Runner webhook secret is not configured' }, { status: 503 })
  }

  const rawBody = await request.text()

  if (!isWebhookAuthorized(request, rawBody, expectedSecret)) {
    return NextResponse.json({ error: 'Unauthorized' }, { status: 401 })
  }

  let envelope: RunnerWebhookEnvelope
  try {
    envelope = JSON.parse(rawBody) as RunnerWebhookEnvelope
  } catch {
    return NextResponse.json({ error: 'Invalid JSON payload' }, { status: 400 })
  }

  const runId = parsePositiveInt(envelope.runId ?? 0)
  const sequence = parsePositiveInt(envelope.sequence ?? 0)
  const eventId = envelope.eventId?.trim()
  const protocolVersion = Number(envelope.protocolVersion ?? 0)

  if (!runId || !sequence || !eventId || !envelope.eventType || !Number.isInteger(protocolVersion) || protocolVersion < 1) {
    return NextResponse.json(
      { error: 'protocolVersion, eventId, eventType, runId, and sequence are required' },
      { status: 400 },
    )
  }

  let serviceClient
  try {
    serviceClient = createInspectServiceClient()
  } catch {
    return NextResponse.json({ error: 'Server configuration error' }, { status: 500 })
  }

  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  const { data: run, error: runError } = await (serviceClient as any)
    .from('agent_runs')
    .select('id, task_id, organization_id, status, attempt, max_attempts, pass_count, execution_mode, session_status')
    .eq('id', runId)
    .single()

  if (runError || !run) {
    return NextResponse.json({ error: 'Run not found' }, { status: 404 })
  }

  const occurredAt = normalizeOccurredAt(envelope.occurredAt)
  const inboxInsert = await insertRunnerEvent(serviceClient, run, envelope, occurredAt)

  if (!inboxInsert.ok) {
    if (inboxInsert.duplicate) {
      return NextResponse.json({ ok: true, duplicate: true })
    }
    return NextResponse.json({ error: inboxInsert.error }, { status: inboxInsert.status })
  }

  const applyResult = await applyRunnerEvent(serviceClient, run, envelope, occurredAt)
  if (!applyResult.ok) {
    await markEventProcessed(serviceClient, inboxInsert.eventRowId, applyResult.error)
    return NextResponse.json({ error: applyResult.error }, { status: 409 })
  }

  await appendAuditEvent(serviceClient, {
    organizationId: run.organization_id,
    taskId: run.task_id,
    runId: run.id,
    actorType: 'runner',
    eventType: `runner.event.${envelope.eventType}`,
    data: {
      event_id: envelope.eventId,
      sequence: envelope.sequence,
      protocol_version: envelope.protocolVersion,
      pass_index: envelope.passIndex ?? envelope.passCount ?? null,
      pass_max: envelope.passMax ?? null,
      step_name: envelope.stepName ?? null,
      step_status: envelope.stepStatus ?? null,
      summary: envelope.summary ?? null,
      artifact_type: envelope.artifactType ?? null,
      artifact_path: envelope.storagePath ?? null,
      findings_count: envelope.findingsCount ?? null,
      findings_path: envelope.findingsPath ?? null,
      findings_fingerprint: envelope.findingsFingerprint ?? null,
      diff_fingerprint: envelope.diffFingerprint ?? null,
      convergence_status: envelope.convergenceStatus ?? null,
      pr_eligibility_status: envelope.prEligibilityStatus ?? null,
      gate_reason: envelope.gateReason ?? null,
      pr_url: envelope.prUrl ?? null,
      execution_mode: envelope.executionMode ?? null,
      worktree_path: envelope.worktreePath ?? null,
      worktree_base_ref: envelope.worktreeBaseRef ?? null,
      session_backend: envelope.sessionBackend ?? null,
      session_id: envelope.sessionId ?? null,
      session_status: envelope.sessionStatus ?? null,
      cleanup_after: envelope.cleanupAfter ?? null,
      cleanup_status: envelope.cleanupStatus ?? null,
      retry_class: envelope.retryClass ?? null,
      retryable_status_hint: retryClassIsRetryable(envelope.retryClass) && run.attempt < run.max_attempts,
    },
  })

  await markEventProcessed(serviceClient, inboxInsert.eventRowId)

  return NextResponse.json({ ok: true })
}
