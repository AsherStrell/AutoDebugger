import { NextRequest, NextResponse } from 'next/server'
import { type InspectRunStatus } from '@/lib/inspect/constants'
import { isRetryableRunStatus } from '@/lib/inspect/fsm'
import { appendAuditEvent, createRunForTask } from '@/lib/inspect/run-service'
import { parsePositiveInt, requireInspectAccess } from '@/lib/inspect/server'

export async function POST(
  request: NextRequest,
  { params }: { params: Promise<{ id: string }> },
) {
  const access = await requireInspectAccess()
  if (!access.ok) return access.response

  const { context, serviceClient } = access
  const resolvedParams = await params
  const runId = parsePositiveInt(resolvedParams.id)

  if (!runId) {
    return NextResponse.json({ error: 'Invalid run id' }, { status: 400 })
  }

  let body: {
    idempotencyKey?: string
  } = {}

  try {
    if (request.headers.get('content-type')?.includes('application/json')) {
      body = await request.json()
    }
  } catch {
    return NextResponse.json({ error: 'Invalid JSON payload' }, { status: 400 })
  }

  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  const { data: run, error: runError } = await (serviceClient as any)
    .from('agent_runs')
    .select('id, task_id, status, attempt, max_attempts, base_branch, model_profile, verification_profile, fresh_eyes_profile, runner_provider, execution_mode, loop_max_passes')
    .eq('id', runId)
    .eq('organization_id', context.organizationId)
    .single()

  if (runError || !run) {
    return NextResponse.json({ error: 'Run not found' }, { status: 404 })
  }

  if (!isRetryableRunStatus(run.status as InspectRunStatus)) {
    return NextResponse.json({ error: `Run status '${run.status}' is not retryable` }, { status: 409 })
  }

  if (run.attempt >= run.max_attempts) {
    return NextResponse.json(
      { error: `Retry limit reached (${run.attempt}/${run.max_attempts})` },
      { status: 409 },
    )
  }

  const createResult = await createRunForTask({
    serviceClient,
    context,
    taskId: run.task_id,
    baseBranch: run.base_branch,
    modelProfile: run.model_profile,
    verificationProfile: run.verification_profile,
    freshEyesProfile: run.fresh_eyes_profile,
    runnerProvider: run.runner_provider,
    executionMode: run.execution_mode,
    idempotencyKey: body.idempotencyKey,
    maxAttempts: run.max_attempts,
    loopMaxPasses: run.loop_max_passes,
  })

  if (!createResult.ok) {
    return NextResponse.json({ error: createResult.error }, { status: createResult.status })
  }

  const retriedRun = createResult.value.run
  const retriedRunId = Number(retriedRun.id)

  if (Number.isInteger(retriedRunId) && retriedRunId > 0) {
    await appendAuditEvent(serviceClient, {
      organizationId: context.organizationId,
      taskId: run.task_id,
      runId: retriedRunId,
      actorType: 'user',
      actorId: context.userId,
      eventType: 'run.retried',
      data: {
        previous_run_id: run.id,
        previous_attempt: run.attempt,
      },
    })
  }

  return NextResponse.json({
    run: retriedRun,
    approvalsRequired: createResult.value.approvalsRequired,
    riskFlags: createResult.value.riskFlags,
    riskScore: createResult.value.riskScore,
    policyVersion: createResult.value.policyVersion,
    executionCaps: createResult.value.executionCaps,
  })
}
