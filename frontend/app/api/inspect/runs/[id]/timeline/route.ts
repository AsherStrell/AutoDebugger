import { NextRequest, NextResponse } from 'next/server'
import { parsePositiveInt, requireInspectAccess } from '@/lib/inspect/server'

interface TimelineEntry {
  id: string
  source: 'audit' | 'runner'
  eventType: string
  occurredAt: string
  actorType: string | null
  payload: Record<string, unknown>
}

function toDateValue(value: string): number {
  const timestamp = Date.parse(value)
  return Number.isFinite(timestamp) ? timestamp : 0
}

export const dynamic = 'force-dynamic'

export async function GET(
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

  const url = new URL(request.url)
  const before = url.searchParams.get('before')
  const limit = Math.min(parsePositiveInt(url.searchParams.get('limit') ?? '100') ?? 100, 200)

  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  const { data: run, error: runError } = await (serviceClient as any)
    .from('agent_runs')
    .select('id')
    .eq('id', runId)
    .eq('organization_id', context.organizationId)
    .single()

  if (runError || !run) {
    return NextResponse.json({ error: 'Run not found' }, { status: 404 })
  }

  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  let auditQuery = (serviceClient as any)
    .from('agent_audit_events')
    .select('id, actor_type, event_type, payload_json, created_at')
    .eq('organization_id', context.organizationId)
    .eq('run_id', runId)
    .order('created_at', { ascending: false })
    .limit(limit)

  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  let runnerQuery = (serviceClient as any)
    .from('agent_runner_events')
    .select('id, event_type, payload_json, occurred_at, received_at')
    .eq('organization_id', context.organizationId)
    .eq('run_id', runId)
    .order('received_at', { ascending: false })
    .limit(limit)

  if (before) {
    auditQuery = auditQuery.lt('created_at', before)
    runnerQuery = runnerQuery.lt('received_at', before)
  }

  const [auditResult, runnerResult] = await Promise.all([auditQuery, runnerQuery])

  if (auditResult.error) {
    return NextResponse.json({ error: 'Failed to load audit timeline' }, { status: 500 })
  }

  if (runnerResult.error) {
    return NextResponse.json({ error: 'Failed to load runner timeline' }, { status: 500 })
  }

  const auditEntries: TimelineEntry[] = (auditResult.data ?? []).map(
    (event: {
      id: number
      actor_type: string
      event_type: string
      payload_json: Record<string, unknown>
      created_at: string
    }) => ({
      id: `audit:${event.id}`,
      source: 'audit',
      eventType: event.event_type,
      occurredAt: event.created_at,
      actorType: event.actor_type,
      payload: event.payload_json ?? {},
    }),
  )

  const runnerEntries: TimelineEntry[] = (runnerResult.data ?? []).map(
    (event: {
      id: number
      event_type: string
      payload_json: Record<string, unknown>
      occurred_at: string | null
      received_at: string
    }) => ({
      id: `runner:${event.id}`,
      source: 'runner',
      eventType: event.event_type,
      occurredAt: event.occurred_at ?? event.received_at,
      actorType: 'runner',
      payload: event.payload_json ?? {},
    }),
  )

  const merged = [...auditEntries, ...runnerEntries]
    .sort((a, b) => toDateValue(b.occurredAt) - toDateValue(a.occurredAt))
    .slice(0, limit)

  const nextCursor = merged.length > 0 ? merged[merged.length - 1].occurredAt : before

  return NextResponse.json({
    runId,
    events: merged,
    nextCursor,
  })
}
