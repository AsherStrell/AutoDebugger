import { NextResponse } from 'next/server'
import { createRunForTask } from '@/lib/inspect/run-service'
import { parsePositiveInt, requireInspectAccess } from '@/lib/inspect/server'

export const dynamic = 'force-dynamic'

export async function POST(
  request: Request,
  { params }: { params: Promise<{ id: string }> },
) {
  const access = await requireInspectAccess()
  if (!access.ok) return access.response

  const { context, serviceClient } = access

  const resolvedParams = await params
  const taskId = parsePositiveInt(resolvedParams.id)
  if (!taskId) {
    return NextResponse.json({ error: 'Invalid task id' }, { status: 400 })
  }

  let body: {
    idempotencyKey?: string
    maxAttempts?: number
    modelProfile?: string
    verificationProfile?: string
    freshEyesProfile?: string
    runnerProvider?: string
    executionMode?: 'inline' | 'hook_launch'
    loopMaxPasses?: number
  } = {}

  try {
    if (request.headers.get('content-type')?.includes('application/json')) {
      body = await request.json()
    }
  } catch {
    return NextResponse.json({ error: 'Invalid JSON payload' }, { status: 400 })
  }

  const runResult = await createRunForTask({
    serviceClient,
    context,
    taskId,
    idempotencyKey: body.idempotencyKey,
    maxAttempts: body.maxAttempts,
    modelProfile: body.modelProfile,
    verificationProfile: body.verificationProfile,
    freshEyesProfile: body.freshEyesProfile,
    runnerProvider: body.runnerProvider,
    executionMode: body.executionMode,
    loopMaxPasses: body.loopMaxPasses,
  })

  if (!runResult.ok) {
    return NextResponse.json({ error: runResult.error }, { status: runResult.status })
  }

  return NextResponse.json({
    run: runResult.value.run,
    approvalsRequired: runResult.value.approvalsRequired,
    riskFlags: runResult.value.riskFlags,
    riskScore: runResult.value.riskScore,
    policyVersion: runResult.value.policyVersion,
    executionCaps: runResult.value.executionCaps,
  })
}
