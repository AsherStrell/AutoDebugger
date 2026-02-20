import { NextResponse } from 'next/server'
import { parsePositiveInt, requireInspectAccess } from '@/lib/inspect/server'

export const dynamic = 'force-dynamic'

export async function GET(
  _: Request,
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

  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  const { data: run, error: runError } = await (serviceClient as any)
    .from('agent_runs')
    .select('*')
    .eq('id', runId)
    .eq('organization_id', context.organizationId)
    .single()

  if (runError || !run) {
    return NextResponse.json({ error: 'Run not found' }, { status: 404 })
  }

  const [taskResult, stepsResult, artifactsResult, approvalsResult, eventsResult] = await Promise.all([
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    (serviceClient as any)
      .from('agent_tasks')
      .select('id, title, prompt, status, priority, source_type, source_ref, created_at, updated_at')
      .eq('id', run.task_id)
      .eq('organization_id', context.organizationId)
      .single(),
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    (serviceClient as any)
      .from('agent_run_steps')
      .select('*')
      .eq('run_id', run.id)
      .eq('organization_id', context.organizationId)
      .order('created_at', { ascending: true }),
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    (serviceClient as any)
      .from('agent_artifacts')
      .select('*')
      .eq('run_id', run.id)
      .eq('organization_id', context.organizationId)
      .order('created_at', { ascending: false }),
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    (serviceClient as any)
      .from('agent_approvals')
      .select('*')
      .eq('run_id', run.id)
      .eq('organization_id', context.organizationId)
      .order('created_at', { ascending: true }),
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    (serviceClient as any)
      .from('agent_audit_events')
      .select('*')
      .eq('run_id', run.id)
      .eq('organization_id', context.organizationId)
      .order('created_at', { ascending: false })
      .limit(200),
  ])

  return NextResponse.json({
    run,
    task: taskResult.data,
    steps: stepsResult.data ?? [],
    artifacts: artifactsResult.data ?? [],
    approvals: approvalsResult.data ?? [],
    events: eventsResult.data ?? [],
  })
}
