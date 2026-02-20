import { redirect } from 'next/navigation'
import { createServerSupabaseClient } from '@/lib/supabase-server'
import { InspectDashboardClient } from '@/components/inspect/inspect-dashboard-client'

export default async function InspectPage() {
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

  return <InspectDashboardClient />
}
