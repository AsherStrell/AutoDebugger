import { redirect } from 'next/navigation'
import { createServerSupabaseClient } from '@/lib/supabase-server'
import { InspectRunDetailClient } from '@/components/inspect/inspect-run-detail-client'

export default async function InspectRunPage({
  params,
}: {
  params: Promise<{ id: string }>
}) {
  const { id } = await params
  const runId = Number(id)

  if (!Number.isInteger(runId) || runId <= 0) {
    redirect('/dashboard/inspect')
  }

  const supabase = await createServerSupabaseClient()

  const {
    data: { user },
  } = await supabase.auth.getUser()

  if (!user) {
    redirect('/login')
  }

  const { data: userProfile } = await supabase
    .from('users')
    .select('role')
    .eq('auth_user_id', user.id)
    .single()

  if (!userProfile || !['full_access', 'operations'].includes(userProfile.role)) {
    redirect('/dashboard')
  }

  return <InspectRunDetailClient runId={runId} />
}
