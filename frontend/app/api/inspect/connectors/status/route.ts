import { NextResponse } from 'next/server'
import { requireInspectAccess } from '@/lib/inspect/server'

export const dynamic = 'force-dynamic'

export async function GET() {
  const access = await requireInspectAccess()
  if (!access.ok) return access.response

  const { context, serviceClient } = access

  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  const { data: connectors, error } = await (serviceClient as any)
    .from('agent_connectors')
    .select('id, connector_type, display_name, status, last_checked_at, last_error, updated_at')
    .eq('organization_id', context.organizationId)
    .order('connector_type', { ascending: true })
    .order('display_name', { ascending: true })

  if (error) {
    return NextResponse.json({ error: 'Failed to load connector status' }, { status: 500 })
  }

  const rows = connectors ?? []
  const summary = {
    total: rows.length,
    connected: rows.filter((row: { status: string }) => row.status === 'connected').length,
    degraded: rows.filter((row: { status: string }) => row.status === 'degraded').length,
    error: rows.filter((row: { status: string }) => row.status === 'error').length,
    notConfigured: rows.filter((row: { status: string }) => row.status === 'not_configured').length,
    disabled: rows.filter((row: { status: string }) => row.status === 'disabled').length,
  }

  return NextResponse.json({
    connectors: rows,
    summary,
  })
}
