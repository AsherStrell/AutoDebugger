import { createClient, type SupabaseClient } from '@supabase/supabase-js'
import { NextResponse } from 'next/server'
import { createServerSupabaseClient } from '@/lib/supabase-server'
import type { Database } from '@/types/supabase'
import { INSPECT_ALLOWED_ROLES } from '@/lib/inspect/constants'

export interface InspectUserContext {
  authUserId: string
  userId: number
  role: string
  organizationId: number
  email: string | null
}

interface InspectAccessOk {
  ok: true
  context: InspectUserContext
  serviceClient: SupabaseClient<Database>
}

interface InspectAccessError {
  ok: false
  response: NextResponse
}

export type InspectAccessResult = InspectAccessOk | InspectAccessError

function getSupabaseUrl(): string {
  const value = process.env.NEXT_PUBLIC_SUPABASE_URL
  if (!value) {
    throw new Error('NEXT_PUBLIC_SUPABASE_URL is required for Inspect API routes.')
  }
  return value
}

function getServiceRoleKey(): string {
  const value = process.env.SUPABASE_SERVICE_ROLE_KEY
  if (!value) {
    throw new Error('SUPABASE_SERVICE_ROLE_KEY is required for Inspect API routes.')
  }
  return value
}

export function createInspectServiceClient(): SupabaseClient<Database> {
  return createClient<Database>(getSupabaseUrl(), getServiceRoleKey(), {
    auth: {
      persistSession: false,
      autoRefreshToken: false,
    },
  })
}

export async function requireInspectAccess(): Promise<InspectAccessResult> {
  const authClient = await createServerSupabaseClient()
  const {
    data: { user: authUser },
    error: authError,
  } = await authClient.auth.getUser()

  if (authError || !authUser) {
    return {
      ok: false,
      response: NextResponse.json({ error: 'Unauthorized' }, { status: 401 }),
    }
  }

  let serviceClient: SupabaseClient<Database>

  try {
    serviceClient = createInspectServiceClient()
  } catch {
    return {
      ok: false,
      response: NextResponse.json({ error: 'Server configuration error' }, { status: 500 }),
    }
  }

  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  const { data: profile, error: profileError } = await (serviceClient as any)
    .from('users')
    .select('id, role, organization_id, email')
    .eq('auth_user_id', authUser.id)
    .single()

  if (profileError || !profile) {
    return {
      ok: false,
      response: NextResponse.json({ error: 'User profile not found' }, { status: 403 }),
    }
  }

  if (!INSPECT_ALLOWED_ROLES.includes(profile.role)) {
    return {
      ok: false,
      response: NextResponse.json({ error: 'Forbidden' }, { status: 403 }),
    }
  }

  return {
    ok: true,
    context: {
      authUserId: authUser.id,
      userId: profile.id,
      role: profile.role,
      organizationId: profile.organization_id,
      email: profile.email,
    },
    serviceClient,
  }
}

export function parsePositiveInt(value: string | number): number | null {
  const parsed = typeof value === 'number' ? value : Number(value)
  if (!Number.isInteger(parsed) || parsed <= 0) {
    return null
  }
  return parsed
}
