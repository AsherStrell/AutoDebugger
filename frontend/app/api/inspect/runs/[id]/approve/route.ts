import { NextRequest, NextResponse } from 'next/server'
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
    approvalId?: number
    action?: 'approve' | 'reject'
    comment?: string
  }

  try {
    body = await request.json()
  } catch {
    return NextResponse.json({ error: 'Invalid JSON payload' }, { status: 400 })
  }

  if (!body.action || !['approve', 'reject'].includes(body.action)) {
    return NextResponse.json({ error: 'action must be approve or reject' }, { status: 400 })
  }

  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  const { data: run, error: runError } = await (serviceClient as any)
    .from('agent_runs')
    .select('id, task_id, status, organization_id')
    .eq('id', runId)
    .eq('organization_id', context.organizationId)
    .single()

  if (runError || !run) {
    return NextResponse.json({ error: 'Run not found' }, { status: 404 })
  }

  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  const { data: pendingApprovals, error: pendingError } = await (serviceClient as any)
    .from('agent_approvals')
    .select('id, gate_type, required_role, status')
    .eq('run_id', run.id)
    .eq('organization_id', context.organizationId)
    .eq('status', 'pending')

  if (pendingError) {
    return NextResponse.json({ error: 'Failed to load pending approvals' }, { status: 500 })
  }

  if (!pendingApprovals || pendingApprovals.length === 0) {
    return NextResponse.json({ error: 'No pending approvals for this run' }, { status: 409 })
  }

  const selectedApprovalId = body.approvalId ? parsePositiveInt(body.approvalId) : null
  const targetApprovals = selectedApprovalId
    ? pendingApprovals.filter((approval: { id: number }) => approval.id === selectedApprovalId)
    : pendingApprovals

  if (targetApprovals.length === 0) {
    return NextResponse.json({ error: 'Approval record not found' }, { status: 404 })
  }

  const canResolveAll = targetApprovals.every(
    (approval: { required_role: string }) =>
      context.role === 'full_access' || context.role === approval.required_role,
  )

  if (!canResolveAll) {
    return NextResponse.json({ error: 'Insufficient role to resolve one or more approvals' }, { status: 403 })
  }

  const newStatus = body.action === 'approve' ? 'approved' : 'rejected'
  const nowIso = new Date().toISOString()
  const targetIds = targetApprovals.map((approval: { id: number }) => approval.id)

  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  const { error: approvalUpdateError } = await (serviceClient as any)
    .from('agent_approvals')
    .update({
      status: newStatus,
      approved_by: context.userId,
      comment: body.comment?.trim() || null,
      resolved_at: nowIso,
    })
    .in('id', targetIds)

  if (approvalUpdateError) {
    return NextResponse.json({ error: 'Failed to update approval status' }, { status: 500 })
  }

  await appendAuditEvent(serviceClient, {
    organizationId: context.organizationId,
    taskId: run.task_id,
    runId: run.id,
    actorType: 'user',
    actorId: context.userId,
    eventType: body.action === 'approve' ? 'approval.approved' : 'approval.rejected',
    data: {
      approval_ids: targetIds,
      comment: body.comment?.trim() || null,
    },
  })

  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  const { count: pendingCount, error: pendingCountError } = await (serviceClient as any)
    .from('agent_approvals')
    .select('id', { count: 'exact', head: true })
    .eq('run_id', run.id)
    .eq('organization_id', context.organizationId)
    .eq('status', 'pending')

  if (pendingCountError) {
    return NextResponse.json({ error: 'Failed to evaluate remaining approvals' }, { status: 500 })
  }

  if (body.action === 'reject') {
    const transition = await transitionRunAndTaskStatus(serviceClient, {
      organizationId: run.organization_id,
      runId: run.id,
      taskId: run.task_id,
      nextRunStatus: 'failed_terminal',
      runPatch: {
        ended_at: nowIso,
        failure_reason: body.comment?.trim() || 'Run rejected during approval gate.',
      },
    })

    if (!transition.ok) {
      return NextResponse.json({ error: transition.error }, { status: 409 })
    }
  } else if ((pendingCount ?? 0) === 0 && run.status === 'waiting_approval') {
    const transition = await transitionRunAndTaskStatus(serviceClient, {
      organizationId: run.organization_id,
      runId: run.id,
      taskId: run.task_id,
      nextRunStatus: 'queued',
    })

    if (!transition.ok) {
      return NextResponse.json({ error: transition.error }, { status: 409 })
    }

    await appendAuditEvent(serviceClient, {
      organizationId: context.organizationId,
      taskId: run.task_id,
      runId: run.id,
      actorType: 'system',
      actorId: context.userId,
      eventType: 'run.requeued_after_approval',
      data: {
        approved_by: context.userId,
      },
    })
  }

  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  const { data: refreshedRun } = await (serviceClient as any)
    .from('agent_runs')
    .select('*')
    .eq('id', run.id)
    .single()

  return NextResponse.json({
    run: refreshedRun,
    pendingApprovals: pendingCount ?? 0,
  })
}
