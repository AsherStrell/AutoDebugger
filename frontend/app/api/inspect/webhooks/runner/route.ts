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
    | 'step.started'
    | 'step.completed'
    | 'artifact.created'
    | 'run.pr_open'
    | 'run.completed'
    | 'run.failed'
    | 'run.timed_out'
  runId: number
  sequence: number
  occurredAt?: string
  attempt?: number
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
  prNumber?: number
  prUrl?: string
  commitSha?: string
  workBranch?: string
  costCents?: number
  failureReason?: string
  retryClass?: string
  runnerId?: string
  leaseSeconds?: number
}

interface RunShape {
  id: number
  task_id: number
  organization_id: number
  status: string
  attempt: number
  max_attempts: number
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
    })
    .eq('id', run.id)

  if (error) {
    return { ok: false, error: 'Failed to refresh run lease' }
  }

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

  const { error } = await serviceClient
    .from('agent_run_steps')
    .upsert(
      {
        organization_id: run.organization_id,
        run_id: run.id,
        step_name: envelope.stepName,
        status: 'running',
        started_at: occurredAt,
        summary: envelope.summary ?? null,
        raw_log_path: envelope.rawLogPath ?? null,
        metadata_json: envelope.metadata ?? {},
        attempt: Math.max(1, envelope.attempt ?? run.attempt ?? 1),
        retry_class: envelope.retryClass ?? 'none',
        started_by_runner_id: envelope.runnerId ?? null,
      },
      { onConflict: 'run_id,step_name' },
    )

  if (error) {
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

  const { error: stepError } = await serviceClient
    .from('agent_run_steps')
    .upsert(
      {
        organization_id: run.organization_id,
        run_id: run.id,
        step_name: envelope.stepName,
        status: stepStatus,
        ended_at: occurredAt,
        summary: envelope.summary ?? null,
        raw_log_path: envelope.rawLogPath ?? null,
        metadata_json: envelope.metadata ?? {},
        attempt: Math.max(1, envelope.attempt ?? run.attempt ?? 1),
        retry_class: envelope.retryClass ?? 'none',
        started_by_runner_id: envelope.runnerId ?? null,
      },
      { onConflict: 'run_id,step_name' },
    )

  if (stepError) {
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
    },
  })

  if (!transition.ok) return { ok: false, error: transition.error }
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
    .select('id, task_id, organization_id, status, attempt, max_attempts')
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
      step_name: envelope.stepName ?? null,
      step_status: envelope.stepStatus ?? null,
      summary: envelope.summary ?? null,
      artifact_type: envelope.artifactType ?? null,
      artifact_path: envelope.storagePath ?? null,
      pr_url: envelope.prUrl ?? null,
      retry_class: envelope.retryClass ?? null,
      retryable_status_hint: retryClassIsRetryable(envelope.retryClass) && run.attempt < run.max_attempts,
    },
  })

  await markEventProcessed(serviceClient, inboxInsert.eventRowId)

  return NextResponse.json({ ok: true })
}
