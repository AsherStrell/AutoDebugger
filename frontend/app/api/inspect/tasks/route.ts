import { NextRequest, NextResponse } from 'next/server'
import { createRunForTask, appendAuditEvent } from '@/lib/inspect/run-service'
import { parsePositiveInt, requireInspectAccess } from '@/lib/inspect/server'

const ALLOWED_PRIORITIES = new Set(['low', 'normal', 'high', 'urgent'])
const ALLOWED_SOURCES = new Set(['manual', 'issue', 'qa_fix', 'api', 'chatops'])

export const dynamic = 'force-dynamic'

export async function GET(request: NextRequest) {
  const access = await requireInspectAccess()
  if (!access.ok) return access.response

  const { context, serviceClient } = access

  const url = new URL(request.url)
  const limit = Math.min(parsePositiveInt(url.searchParams.get('limit') ?? '25') ?? 25, 100)

  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  const { data: tasks, error: tasksError } = await (serviceClient as any)
    .from('agent_tasks')
    .select('id, title, prompt, status, priority, source_type, source_ref, created_at, updated_at, latest_run_id')
    .eq('organization_id', context.organizationId)
    .order('created_at', { ascending: false })
    .limit(limit)

  if (tasksError) {
    return NextResponse.json({ error: 'Failed to load agent tasks' }, { status: 500 })
  }

  const latestRunIds = Array.from(
    new Set((tasks ?? []).map((task: { latest_run_id: number | null }) => task.latest_run_id).filter(Boolean)),
  )

  const runMap = new Map<number, Record<string, unknown>>()
  const approvalCountByRun = new Map<number, number>()

  if (latestRunIds.length > 0) {
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    const { data: runs } = await (serviceClient as any)
      .from('agent_runs')
      .select('id, status, created_at, started_at, ended_at, pr_number, pr_url, failure_reason, pass_count, latest_findings_count, convergence_status, pr_eligibility_status, execution_mode, session_backend, session_status, cleanup_status')
      .in('id', latestRunIds)

    for (const run of runs ?? []) {
      runMap.set(run.id, run)
    }

    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    const { data: approvals } = await (serviceClient as any)
      .from('agent_approvals')
      .select('run_id, status')
      .in('run_id', latestRunIds)
      .eq('status', 'pending')

    for (const approval of approvals ?? []) {
      approvalCountByRun.set(approval.run_id, (approvalCountByRun.get(approval.run_id) ?? 0) + 1)
    }
  }

  const taskList = (tasks ?? []).map((task: Record<string, unknown>) => {
    const latestRunId = task.latest_run_id as number | null
    return {
      ...task,
      latest_run: latestRunId ? runMap.get(latestRunId) ?? null : null,
      pending_approvals: latestRunId ? approvalCountByRun.get(latestRunId) ?? 0 : 0,
    }
  })

  return NextResponse.json({ tasks: taskList })
}

export async function POST(request: NextRequest) {
  const access = await requireInspectAccess()
  if (!access.ok) return access.response

  const { context, serviceClient } = access

  let body: {
    title?: string
    prompt?: string
    priority?: string
    sourceType?: string
    sourceRef?: string | null
    intentType?: string
    acceptanceCriteria?: string | null
    requestedByPersona?: string
    metadata?: Record<string, unknown>
    autoStart?: boolean
    baseBranch?: string
    modelProfile?: string
    verificationProfile?: string
    freshEyesProfile?: string
    runnerProvider?: string
    executionMode?: 'inline' | 'hook_launch'
    idempotencyKey?: string
    maxAttempts?: number
    loopMaxPasses?: number
  }

  try {
    body = await request.json()
  } catch {
    return NextResponse.json({ error: 'Invalid JSON payload' }, { status: 400 })
  }

  const title = body.title?.trim()
  const prompt = body.prompt?.trim()

  if (!title || !prompt) {
    return NextResponse.json({ error: 'title and prompt are required' }, { status: 400 })
  }

  const priority = body.priority && ALLOWED_PRIORITIES.has(body.priority) ? body.priority : 'normal'
  const sourceType = body.sourceType && ALLOWED_SOURCES.has(body.sourceType) ? body.sourceType : 'manual'
  const intentType = body.intentType?.trim() || 'general'
  const requestedByPersona = body.requestedByPersona?.trim() || 'engineering'

  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  const { data: task, error: taskInsertError } = await (serviceClient as any)
    .from('agent_tasks')
    .insert({
      organization_id: context.organizationId,
      source_type: sourceType,
      source_ref: body.sourceRef ?? null,
      title,
      prompt,
      priority,
      intent_type: intentType,
      acceptance_criteria: body.acceptanceCriteria?.trim() || null,
      requested_by_persona: requestedByPersona,
      metadata_json: body.metadata ?? {},
      status: 'queued',
      requested_by: context.userId,
    })
    .select('*')
    .single()

  if (taskInsertError || !task) {
    return NextResponse.json({ error: 'Failed to create task' }, { status: 500 })
  }

  await appendAuditEvent(serviceClient, {
    organizationId: context.organizationId,
    taskId: task.id,
    actorType: 'user',
    actorId: context.userId,
    eventType: 'task.created',
    data: {
      source_type: sourceType,
      priority,
      intent_type: intentType,
      requested_by_persona: requestedByPersona,
      auto_start: Boolean(body.autoStart),
    },
  })

  if (!body.autoStart) {
    return NextResponse.json({ task })
  }

  const runResult = await createRunForTask({
    serviceClient,
    context,
    taskId: task.id,
    baseBranch: body.baseBranch,
    modelProfile: body.modelProfile,
    verificationProfile: body.verificationProfile,
    freshEyesProfile: body.freshEyesProfile,
    runnerProvider: body.runnerProvider,
    executionMode: body.executionMode,
    idempotencyKey: body.idempotencyKey,
    maxAttempts: body.maxAttempts,
    loopMaxPasses: body.loopMaxPasses,
  })

  if (!runResult.ok) {
    return NextResponse.json({
      task,
      run: null,
      runError: runResult.error,
    })
  }

  return NextResponse.json({
    task,
    run: runResult.value.run,
    approvalsRequired: runResult.value.approvalsRequired,
    riskFlags: runResult.value.riskFlags,
    riskScore: runResult.value.riskScore,
    policyVersion: runResult.value.policyVersion,
    executionCaps: runResult.value.executionCaps,
  })
}
