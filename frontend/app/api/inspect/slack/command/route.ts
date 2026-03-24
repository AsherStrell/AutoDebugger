import { createHmac, createHash, timingSafeEqual } from 'node:crypto'
import { NextRequest, NextResponse } from 'next/server'
import type { InspectUserContext } from '@/lib/inspect/server'
import { createInspectServiceClient, parsePositiveInt } from '@/lib/inspect/server'
import { appendAuditEvent, createRunForTask, transitionRunAndTaskStatus } from '@/lib/inspect/run-service'

export const dynamic = 'force-dynamic'

const DEDUPE_WINDOW_MS = 15 * 60 * 1000
const REPO_PATTERN = /^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/

function getSlackSigningSecret(): string | null {
  return process.env.SLACK_SIGNING_SECRET?.trim() || null
}

function getSlackOrgId(): number | null {
  return parsePositiveInt(process.env.INSPECT_SLACK_ORG_ID ?? '')
}

function getSlackUserId(): number | null {
  return parsePositiveInt(process.env.INSPECT_SLACK_USER_ID ?? '')
}

function parseAllowedSet(value: string | undefined): Set<string> {
  const items = (value ?? '')
    .split(',')
    .map((entry) => entry.trim())
    .filter(Boolean)
  return new Set(items)
}

function buildSlackSigBase(timestamp: string, rawBody: string): string {
  return `v0:${timestamp}:${rawBody}`
}

function secureCompare(left: string, right: string): boolean {
  const a = Buffer.from(left, 'utf8')
  const b = Buffer.from(right, 'utf8')
  if (a.length !== b.length) return false
  try {
    return timingSafeEqual(a, b)
  } catch {
    return false
  }
}

function verifySlackSignature(request: NextRequest, rawBody: string, signingSecret: string): boolean {
  const timestamp = request.headers.get('x-slack-request-timestamp')
  const signature = request.headers.get('x-slack-signature')
  if (!timestamp || !signature) return false

  const parsedTs = Number(timestamp)
  if (!Number.isFinite(parsedTs) || parsedTs <= 0) return false

  const now = Math.floor(Date.now() / 1000)
  if (Math.abs(now - parsedTs) > 300) return false

  const expected = `v0=${createHmac('sha256', signingSecret).update(buildSlackSigBase(timestamp, rawBody)).digest('hex')}`
  return secureCompare(signature, expected)
}

function normalizeInputText(rawText: string): {
  ok: true
  repo: string
  title: string
  prompt: string
  baseBranch: string
} | {
  ok: false
  error: string
} {
  const parts = rawText.split('|').map((segment) => segment.trim())
  if (parts.length < 3) {
    return {
      ok: false,
      error: 'Usage: /autopr <owner/repo> | <title> | <task prompt>',
    }
  }

  const repo = parts[0]
  const title = parts[1]
  const prompt = parts.slice(2).join(' | ')
  const baseBranch = process.env.INSPECT_DEFAULT_BASE_BRANCH?.trim() || 'main'

  if (!REPO_PATTERN.test(repo)) {
    return {
      ok: false,
      error: 'Repository must be in owner/repo format.',
    }
  }
  if (!title) {
    return {
      ok: false,
      error: 'Title is required.',
    }
  }
  if (!prompt) {
    return {
      ok: false,
      error: 'Task prompt is required.',
    }
  }

  return {
    ok: true,
    repo,
    title,
    prompt,
    baseBranch,
  }
}

function computeDedupeKey(teamId: string, channelId: string, userId: string, repo: string, title: string, prompt: string): string {
  const hash = createHash('sha256').update(`${repo}|${title}|${prompt}`, 'utf8').digest('hex').slice(0, 24)
  return `${teamId}:${channelId}:${userId}:${hash}`
}

function buildIdempotencyKey(triggerId: string, dedupeKey: string): string {
  const source = triggerId.trim() || `${Date.now()}`
  const hash = createHash('sha256').update(`${source}:${dedupeKey}`, 'utf8').digest('hex')
  return `slack:${hash}`.slice(0, 120)
}

async function findRecentDuplicateTask(
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  serviceClient: any,
  organizationId: number,
  dedupeKey: string,
): Promise<{ id: number; latest_run_id: number | null } | null> {
  const since = new Date(Date.now() - DEDUPE_WINDOW_MS).toISOString()
  const { data } = await serviceClient
    .from('agent_tasks')
    .select('id, latest_run_id')
    .eq('organization_id', organizationId)
    .eq('source_type', 'chatops')
    .gte('created_at', since)
    .contains('metadata_json', { slack_dedupe_key: dedupeKey })
    .order('created_at', { ascending: false })
    .limit(1)

  const match = (data ?? [])[0]
  if (!match) return null
  return {
    id: Number(match.id),
    latest_run_id: match.latest_run_id ? Number(match.latest_run_id) : null,
  }
}

export async function POST(request: NextRequest) {
  const signingSecret = getSlackSigningSecret()
  if (!signingSecret) {
    return NextResponse.json({ error: 'SLACK_SIGNING_SECRET is not configured' }, { status: 503 })
  }

  const orgId = getSlackOrgId()
  const botUserId = getSlackUserId()
  if (!orgId || !botUserId) {
    return NextResponse.json({ error: 'INSPECT_SLACK_ORG_ID and INSPECT_SLACK_USER_ID are required' }, { status: 503 })
  }

  const rawBody = await request.text()
  if (!verifySlackSignature(request, rawBody, signingSecret)) {
    return NextResponse.json({ response_type: 'ephemeral', text: 'Unauthorized request.' }, { status: 401 })
  }

  let serviceClient
  try {
    serviceClient = createInspectServiceClient()
  } catch {
    return NextResponse.json({ response_type: 'ephemeral', text: 'Server configuration error.' }, { status: 500 })
  }

  const params = new URLSearchParams(rawBody)
  const teamId = params.get('team_id')?.trim() || 'unknown-team'
  const channelId = params.get('channel_id')?.trim() || 'unknown-channel'
  const slackUserId = params.get('user_id')?.trim() || 'unknown-user'
  const triggerId = params.get('trigger_id')?.trim() || ''
  const responseUrl = params.get('response_url')?.trim() || ''
  const text = params.get('text')?.trim() || ''

  const allowedChannels = parseAllowedSet(process.env.SLACK_ALLOWED_CHANNEL_IDS)
  if (allowedChannels.size > 0 && !allowedChannels.has(channelId)) {
    return NextResponse.json({
      response_type: 'ephemeral',
      text: 'This channel is not allowed for /autopr.',
    }, { status: 200 })
  }

  const allowedUsers = parseAllowedSet(process.env.SLACK_ALLOWED_USER_IDS)
  if (allowedUsers.size > 0 && !allowedUsers.has(slackUserId)) {
    return NextResponse.json({
      response_type: 'ephemeral',
      text: 'You are not allowed to use /autopr.',
    }, { status: 200 })
  }

  const parsed = normalizeInputText(text)
  if (!parsed.ok) {
    return NextResponse.json({
      response_type: 'ephemeral',
      text: parsed.error,
    }, { status: 200 })
  }

  const dedupeKey = computeDedupeKey(teamId, channelId, slackUserId, parsed.repo, parsed.title, parsed.prompt)
  const duplicate = await findRecentDuplicateTask(serviceClient, orgId, dedupeKey)
  if (duplicate) {
    const runHint = duplicate.latest_run_id ? `run #${duplicate.latest_run_id}` : `task #${duplicate.id}`
    return NextResponse.json({
      response_type: 'ephemeral',
      text: `Duplicate request detected in last 15 minutes. Reusing ${runHint}.`,
    }, { status: 200 })
  }

  const metadata = {
    slack_team_id: teamId,
    slack_channel_id: channelId,
    slack_user_id: slackUserId,
    slack_response_url: responseUrl || null,
    slack_trigger_id: triggerId || null,
    slack_dedupe_key: dedupeKey,
    github_repo: parsed.repo,
    github_base_branch: parsed.baseBranch,
  }

  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  const { data: task, error: taskError } = await (serviceClient as any)
    .from('agent_tasks')
    .insert({
      organization_id: orgId,
      source_type: 'chatops',
      source_ref: parsed.repo,
      title: parsed.title,
      prompt: parsed.prompt,
      priority: 'normal',
      intent_type: 'general',
      requested_by_persona: 'operations',
      metadata_json: metadata,
      status: 'queued',
      requested_by: botUserId,
    })
    .select('*')
    .single()

  if (taskError || !task) {
    return NextResponse.json({
      response_type: 'ephemeral',
      text: 'Failed to queue task.',
    }, { status: 500 })
  }

  await appendAuditEvent(serviceClient, {
    organizationId: orgId,
    taskId: Number(task.id),
    actorType: 'system',
    actorId: botUserId,
    eventType: 'task.created_from_slack',
    data: {
      source: 'slack',
      github_repo: parsed.repo,
      github_base_branch: parsed.baseBranch,
      slack_channel_id: channelId,
      slack_user_id: slackUserId,
      dedupe_key: dedupeKey,
    },
  })

  const context: InspectUserContext = {
    authUserId: 'slack-bot',
    userId: botUserId,
    role: 'operations',
    organizationId: orgId,
    email: null,
  }

  const runResult = await createRunForTask({
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    serviceClient: serviceClient as any,
    context,
    taskId: Number(task.id),
    baseBranch: parsed.baseBranch,
    executionMode: 'inline',
    idempotencyKey: buildIdempotencyKey(triggerId, dedupeKey),
    maxAttempts: 1,
    loopMaxPasses: 1,
  })

  if (!runResult.ok) {
    return NextResponse.json({
      response_type: 'ephemeral',
      text: `Task queued but run creation failed: ${runResult.error}`,
    }, { status: 200 })
  }

  const runId = Number(runResult.value.run.id)
  const runStatus = String(runResult.value.run.status ?? '')

  if (runStatus === 'waiting_approval') {
    const nowIso = new Date().toISOString()
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    await (serviceClient as any)
      .from('agent_approvals')
      .update({
        status: 'approved',
        approved_by: botUserId,
        comment: 'Auto-approved for Slack MVP one-shot execution.',
        resolved_at: nowIso,
      })
      .eq('organization_id', orgId)
      .eq('run_id', runId)
      .eq('status', 'pending')

    await transitionRunAndTaskStatus(serviceClient, {
      organizationId: orgId,
      runId,
      taskId: Number(task.id),
      nextRunStatus: 'queued',
    })

    await appendAuditEvent(serviceClient, {
      organizationId: orgId,
      taskId: Number(task.id),
      runId,
      actorType: 'system',
      actorId: botUserId,
      eventType: 'run.auto_approved_for_chatops',
      data: {
        source: 'slack',
      },
    })
  }

  const appBase = process.env.INSPECT_APP_BASE_URL?.trim()
  const runLink = appBase ? `${appBase.replace(/\/$/, '')}/dashboard/inspect/runs/${runId}` : null

  return NextResponse.json({
    response_type: 'ephemeral',
    text: runLink
      ? `Queued run #${runId}. Track progress: ${runLink}`
      : `Queued run #${runId}.`,
  }, { status: 200 })
}
