import { NextRequest, NextResponse } from 'next/server'
import { parsePositiveInt, requireInspectAccess } from '@/lib/inspect/server'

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

  const afterParam = new URL(request.url).searchParams.get('after')
  const afterId = afterParam ? parsePositiveInt(afterParam) : null

  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  let query = (serviceClient as any)
    .from('agent_audit_events')
    .select('*')
    .eq('organization_id', context.organizationId)
    .eq('run_id', runId)
    .order('id', { ascending: true })
    .limit(200)

  if (afterId) {
    query = query.gt('id', afterId)
  }

  const { data: events, error } = await query

  if (error) {
    return NextResponse.json({ error: 'Failed to load events' }, { status: 500 })
  }

  const nextCursor = (events ?? []).length > 0 ? events[events.length - 1].id : afterId ?? 0

  return NextResponse.json({
    events: events ?? [],
    nextCursor,
  })
}
