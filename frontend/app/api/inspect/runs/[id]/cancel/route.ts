import { NextRequest, NextResponse } from 'next/server'
import { RUN_CANCELABLE_STATUSES, type InspectRunStatus } from '@/lib/inspect/constants'
import { appendAuditEvent, transitionRunAndTaskStatus } from '@/lib/inspect/run-service'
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
    reason?: string | null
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
    .select('id, task_id, status')
    .eq('id', runId)
    .eq('organization_id', context.organizationId)
    .single()

  if (runError || !run) {
    return NextResponse.json({ error: 'Run not found' }, { status: 404 })
  }

  if (!RUN_CANCELABLE_STATUSES.includes(run.status as InspectRunStatus)) {
    return NextResponse.json({ error: `Run cannot be cancelled from '${run.status}'` }, { status: 409 })
  }

  const nowIso = new Date().toISOString()
  const transition = await transitionRunAndTaskStatus(serviceClient, {
    organizationId: context.organizationId,
    runId: run.id,
    taskId: run.task_id,
    nextRunStatus: 'cancelled',
    runPatch: {
      ended_at: nowIso,
      lease_owner: null,
      lease_expires_at: null,
      failure_reason: body.reason?.trim() || 'Run cancelled by user.',
    },
  })

  if (!transition.ok) {
    return NextResponse.json({ error: transition.error }, { status: 409 })
  }

  await appendAuditEvent(serviceClient, {
    organizationId: context.organizationId,
    taskId: run.task_id,
    runId: run.id,
    actorType: 'user',
    actorId: context.userId,
    eventType: 'run.cancelled',
    data: {
      reason: body.reason?.trim() || null,
    },
  })

  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  const { data: refreshedRun } = await (serviceClient as any)
    .from('agent_runs')
    .select('*')
    .eq('id', run.id)
    .single()

  return NextResponse.json({
    run: refreshedRun,
  })
}
