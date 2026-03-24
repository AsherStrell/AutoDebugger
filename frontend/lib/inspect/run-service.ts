import type { SupabaseClient } from '@supabase/supabase-js'
import type { Database } from '@/types/supabase'
import { RUN_ACTIVE_STATUSES, type InspectActorType, type InspectRunStatus } from '@/lib/inspect/constants'
import type { PolicyExecutionCaps } from '@/lib/inspect/policy'
import { evaluateTaskPolicy } from '@/lib/inspect/policy'
import { ensureRunTransition, mapRunStatusToTaskStatus, normalizeRunStatus } from '@/lib/inspect/fsm'
import type { InspectUserContext } from '@/lib/inspect/server'

interface AuditEventInput {
  organizationId: number
  taskId?: number | null
  runId?: number | null
  actorType: InspectActorType
  actorId?: number | null
  eventType: string
  data?: Record<string, unknown>
}

export async function appendAuditEvent(
  serviceClient: SupabaseClient<Database>,
  input: AuditEventInput,
): Promise<void> {
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  await (serviceClient as any)
    .from('agent_audit_events')
    .insert({
      organization_id: input.organizationId,
      task_id: input.taskId ?? null,
      run_id: input.runId ?? null,
      actor_type: input.actorType,
      actor_id: input.actorId ?? null,
      event_type: input.eventType,
      payload_json: input.data ?? {},
    })
}

interface TransitionInput {
  organizationId: number
  runId: number
  taskId: number
  nextRunStatus: InspectRunStatus
  runPatch?: Record<string, unknown>
  taskPatch?: Record<string, unknown>
}

type TransitionResult = { ok: true } | { ok: false; error: string }

export async function transitionRunAndTaskStatus(
  serviceClient: SupabaseClient<Database>,
  input: TransitionInput,
): Promise<TransitionResult> {
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  const { data: run, error: runError } = await (serviceClient as any)
    .from('agent_runs')
    .select('id, status')
    .eq('id', input.runId)
    .eq('organization_id', input.organizationId)
    .single()

  if (runError || !run) {
    return { ok: false, error: 'Run not found for transition' }
  }

  const currentStatus = normalizeRunStatus(run.status)
  if (!currentStatus) {
    return { ok: false, error: `Unsupported run status '${run.status}'` }
  }

  const check = ensureRunTransition(currentStatus, input.nextRunStatus)
  if (!check.ok) {
    return { ok: false, error: check.error }
  }

  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  const { error: runUpdateError } = await (serviceClient as any)
    .from('agent_runs')
    .update({
      status: input.nextRunStatus,
      ...(input.runPatch ?? {}),
    })
    .eq('id', input.runId)
    .eq('organization_id', input.organizationId)

  if (runUpdateError) {
    return { ok: false, error: 'Failed to update run status' }
  }

  const nextTaskStatus = mapRunStatusToTaskStatus(input.nextRunStatus)

  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  const { error: taskUpdateError } = await (serviceClient as any)
    .from('agent_tasks')
    .update({
      status: nextTaskStatus,
      latest_run_id: input.runId,
      ...(input.taskPatch ?? {}),
    })
    .eq('id', input.taskId)
    .eq('organization_id', input.organizationId)

  if (taskUpdateError) {
    return { ok: false, error: 'Failed to update task status' }
  }

  return { ok: true }
}

interface CreateRunInput {
  serviceClient: SupabaseClient<Database>
  context: InspectUserContext
  taskId: number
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

interface CreateRunSuccess {
  run: Record<string, unknown>
  approvalsRequired: number
  riskFlags: string[]
  riskScore: number
  policyVersion: string
  executionCaps: PolicyExecutionCaps
}

type CreateRunResult =
  | { ok: true; value: CreateRunSuccess }
  | { ok: false; error: string; status: number }

interface RunRoutingDecision {
  modelProfile: string
  verificationProfile: string
  runnerProvider: string
  freshEyesProfile: string
  executionMode: 'inline' | 'hook_launch'
  loopMaxPasses: number
}

function getDefaultRunTimeoutMinutes(): number {
  const parsed = Number(process.env.INSPECT_DEFAULT_TIMEOUT_MINUTES || 45)
  if (!Number.isFinite(parsed) || parsed <= 0) return 45
  return Math.min(240, Math.floor(parsed))
}

function computeTimeoutAtIso(timeoutMinutes: number): string {
  return new Date(Date.now() + timeoutMinutes * 60_000).toISOString()
}

function normalizeLoopMaxPasses(value: number | undefined, fallback: number): number {
  const parsed = Number(value)
  if (!Number.isInteger(parsed) || parsed < 1) return fallback
  return Math.min(10, parsed)
}

function normalizeExecutionMode(
  value: string | undefined,
  fallback: 'inline' | 'hook_launch' = 'inline',
): 'inline' | 'hook_launch' {
  const normalized = (value ?? '').trim().toLowerCase()
  if (normalized === 'hook_launch') return 'hook_launch'
  if (normalized === 'inline') return 'inline'
  return fallback
}

function getDefaultExecutionMode(): 'inline' | 'hook_launch' {
  const inferredDefault = process.env.INSPECT_HOOK_ON_RUN_STARTED?.trim() ? 'hook_launch' : 'inline'
  return normalizeExecutionMode(process.env.INSPECT_DEFAULT_EXECUTION_MODE, inferredDefault)
}

function deriveRunRouting(
  task: { intent_type?: string | null; source_type?: string | null },
  policy: { riskFlags: string[]; executionCaps: PolicyExecutionCaps },
): RunRoutingDecision {
  const intent = (task.intent_type ?? 'general').trim().toLowerCase()
  const riskFlags = new Set(policy.riskFlags)

  let modelProfile = 'gpt-5-codex'
  let verificationProfile = 'default'
  let freshEyesProfile = 'default'
  let runnerProvider = 'modal'
  let executionMode: 'inline' | 'hook_launch' = getDefaultExecutionMode()

  if (intent === 'security' || riskFlags.has('security')) {
    modelProfile = 'gpt-5-codex-secure'
    verificationProfile = 'security-strict'
    freshEyesProfile = 'security'
  } else if (intent === 'qa_fix' || riskFlags.has('customer_visible')) {
    verificationProfile = 'ui-heavy'
    freshEyesProfile = 'ui'
  } else if (intent === 'ops') {
    verificationProfile = 'ops-hardened'
    freshEyesProfile = 'ops'
    runnerProvider = 'modal'
  }

  const rawLoopMaxPasses = Number(policy.executionCaps.maxPassesOverride ?? 3)
  const loopMaxPasses = Number.isInteger(rawLoopMaxPasses)
    ? Math.max(1, Math.min(10, rawLoopMaxPasses))
    : 3

  return {
    modelProfile,
    verificationProfile,
    runnerProvider,
    freshEyesProfile,
    executionMode,
    loopMaxPasses,
  }
}

export async function createRunForTask(input: CreateRunInput): Promise<CreateRunResult> {
  const { serviceClient, context, taskId } = input

  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  const { data: task, error: taskError } = await (serviceClient as any)
    .from('agent_tasks')
    .select('id, title, prompt, intent_type, requested_by_persona, source_type, organization_id')
    .eq('id', taskId)
    .eq('organization_id', context.organizationId)
    .single()

  if (taskError || !task) {
    return { ok: false, error: 'Task not found', status: 404 }
  }

  const idempotencyKey = input.idempotencyKey?.trim() || null

  if (idempotencyKey) {
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    const { data: existingRun } = await (serviceClient as any)
      .from('agent_runs')
      .select('*')
      .eq('task_id', taskId)
      .eq('idempotency_key', idempotencyKey)
      .eq('organization_id', context.organizationId)
      .single()

    if (existingRun) {
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      const { count: pendingCount } = await (serviceClient as any)
        .from('agent_approvals')
        .select('id', { count: 'exact', head: true })
        .eq('run_id', existingRun.id)
        .eq('organization_id', context.organizationId)
        .eq('status', 'pending')

      const policy = evaluateTaskPolicy({
        title: task.title,
        prompt: task.prompt,
        intentType: task.intent_type ?? undefined,
        requestedByPersona: task.requested_by_persona ?? undefined,
        sourceType: task.source_type ?? undefined,
      })

      return {
        ok: true,
        value: {
          run: existingRun,
          approvalsRequired: pendingCount ?? 0,
          riskFlags: policy.riskFlags,
          riskScore: policy.riskScore,
          policyVersion: policy.policyVersion,
          executionCaps: policy.executionCaps,
        },
      }
    }
  }

  // Prevent duplicate active runs per task.
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  const { data: activeRuns, error: activeRunError } = await (serviceClient as any)
    .from('agent_runs')
    .select('id, status')
    .eq('task_id', taskId)
    .eq('organization_id', context.organizationId)
    .in('status', RUN_ACTIVE_STATUSES)
    .limit(1)

  if (activeRunError) {
    return { ok: false, error: 'Failed to check active runs', status: 500 }
  }

  if ((activeRuns ?? []).length > 0) {
    return { ok: false, error: 'Task already has an active run', status: 409 }
  }

  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  const { data: previousRuns } = await (serviceClient as any)
    .from('agent_runs')
    .select('attempt')
    .eq('task_id', taskId)
    .eq('organization_id', context.organizationId)
    .order('attempt', { ascending: false })
    .limit(1)

  const attempt = Math.max(1, Number(previousRuns?.[0]?.attempt ?? 0) + 1)
  const maxAttempts = Math.max(1, input.maxAttempts ?? 3)

  const policy = evaluateTaskPolicy({
    title: task.title,
    prompt: task.prompt,
    intentType: task.intent_type ?? undefined,
    requestedByPersona: task.requested_by_persona ?? undefined,
    sourceType: task.source_type ?? undefined,
  })
  const routing = deriveRunRouting(task, policy)

  const initialStatus: InspectRunStatus = policy.requiresApproval ? 'waiting_approval' : 'queued'

  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  const { data: run, error: runInsertError } = await (serviceClient as any)
    .from('agent_runs')
    .insert({
      organization_id: context.organizationId,
      task_id: taskId,
      status: initialStatus,
      attempt,
      max_attempts: maxAttempts,
      loop_max_passes: normalizeLoopMaxPasses(input.loopMaxPasses, routing.loopMaxPasses),
      allow_auto_pr: policy.executionCaps.allowAutoPr,
      base_branch: input.baseBranch ?? 'main',
      work_branch: `inspect/task-${taskId}-attempt-${attempt}-${Date.now()}`,
      model_profile: input.modelProfile ?? routing.modelProfile,
      verification_profile: input.verificationProfile ?? routing.verificationProfile,
      fresh_eyes_profile: input.freshEyesProfile ?? routing.freshEyesProfile,
      runner_provider: input.runnerProvider ?? routing.runnerProvider,
      execution_mode: normalizeExecutionMode(input.executionMode, routing.executionMode),
      created_by: context.userId,
      idempotency_key: idempotencyKey,
      protocol_version: 1,
      timeout_at: computeTimeoutAtIso(getDefaultRunTimeoutMinutes()),
      convergence_status: 'not_applicable',
      pr_eligibility_status: 'unknown',
      session_status: 'none',
      cleanup_status: 'pending',
      runtime_metadata_json: {},
    })
    .select('*')
    .single()

  if (runInsertError || !run) {
    if (String(runInsertError?.code ?? '') === '23505' && idempotencyKey) {
      return { ok: false, error: 'Duplicate idempotency key for this task', status: 409 }
    }
    return { ok: false, error: 'Failed to create run', status: 500 }
  }

  const taskStatus = mapRunStatusToTaskStatus(initialStatus)
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  const { error: taskUpdateError } = await (serviceClient as any)
    .from('agent_tasks')
    .update({
      status: taskStatus,
      latest_run_id: run.id,
    })
    .eq('id', taskId)
    .eq('organization_id', context.organizationId)

  if (taskUpdateError) {
    return { ok: false, error: 'Failed to update task status', status: 500 }
  }

  let approvalsRequired = 0

  if (policy.requiresApproval && policy.gates.length > 0) {
    const approvalRows = policy.gates.map((gate) => ({
      organization_id: context.organizationId,
      run_id: run.id,
      gate_type: gate.gateType,
      required_role: gate.requiredRole,
      comment: gate.reason,
      status: 'pending',
    }))

    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    const { error: approvalError } = await (serviceClient as any)
      .from('agent_approvals')
      .insert(approvalRows)

    if (approvalError) {
      return { ok: false, error: 'Failed to insert approval gates', status: 500 }
    }

    approvalsRequired = approvalRows.length
  }

  await appendAuditEvent(serviceClient, {
    organizationId: context.organizationId,
    taskId,
    runId: Number(run.id),
    actorType: 'user',
    actorId: context.userId,
    eventType: 'run.created',
    data: {
      run_status: initialStatus,
      risk_flags: policy.riskFlags,
      risk_score: policy.riskScore,
      policy_version: policy.policyVersion,
      approvals_required: approvalsRequired,
      execution_caps: policy.executionCaps,
      routing: {
        model_profile: input.modelProfile ?? routing.modelProfile,
        verification_profile: input.verificationProfile ?? routing.verificationProfile,
        fresh_eyes_profile: input.freshEyesProfile ?? routing.freshEyesProfile,
        runner_provider: input.runnerProvider ?? routing.runnerProvider,
        execution_mode: normalizeExecutionMode(input.executionMode, routing.executionMode),
        loop_max_passes: normalizeLoopMaxPasses(input.loopMaxPasses, routing.loopMaxPasses),
      },
    },
  })

  return {
    ok: true,
    value: {
      run,
      approvalsRequired,
      riskFlags: policy.riskFlags,
      riskScore: policy.riskScore,
      policyVersion: policy.policyVersion,
      executionCaps: policy.executionCaps,
    },
  }
}
