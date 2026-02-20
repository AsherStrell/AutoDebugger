import { NextRequest, NextResponse } from 'next/server'
import { simulatePolicy } from '@/lib/inspect/policy'
import { requireInspectAccess } from '@/lib/inspect/server'

export async function POST(request: NextRequest) {
  const access = await requireInspectAccess()
  if (!access.ok) return access.response

  let body: {
    title?: string
    prompt?: string
    changedPaths?: string[]
    intentType?: string
    requestedByPersona?: string
    sourceType?: string
  }

  try {
    body = await request.json()
  } catch {
    return NextResponse.json({ error: 'Invalid JSON payload' }, { status: 400 })
  }

  const title = body.title?.trim()
  const prompt = body.prompt?.trim()
  const changedPaths = Array.isArray(body.changedPaths)
    ? body.changedPaths.filter((entry): entry is string => typeof entry === 'string').slice(0, 200)
    : []

  if (!title || !prompt) {
    return NextResponse.json({ error: 'title and prompt are required' }, { status: 400 })
  }

  const evaluation = simulatePolicy({
    title,
    prompt,
    changedPaths,
    intentType: body.intentType?.trim() || 'general',
    requestedByPersona: body.requestedByPersona?.trim() || 'engineering',
    sourceType: body.sourceType?.trim() || 'manual',
  })

  return NextResponse.json({
    evaluation,
  })
}
