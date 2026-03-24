'use client'

import Link from 'next/link'
import { useCallback, useEffect, useMemo, useState } from 'react'
import { Badge } from '@/components/ui/badge'
import { Button } from '@/components/ui/button'
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from '@/components/ui/card'
import { Input } from '@/components/ui/input'
import { Textarea } from '@/components/ui/textarea'
import { cn } from '@/lib/utils'

interface InspectRunSummary {
  id: number
  status: string
  created_at: string
  started_at: string | null
  ended_at: string | null
  pass_count: number | null
  latest_findings_count: number | null
  convergence_status: string | null
  pr_eligibility_status: string | null
  execution_mode: string | null
  session_backend: string | null
  session_status: string | null
  cleanup_status: string | null
  pr_number: number | null
  pr_url: string | null
  failure_reason: string | null
}

interface InspectTask {
  id: number
  title: string
  prompt: string
  status: string
  priority: string
  source_type: string
  source_ref: string | null
  created_at: string
  updated_at: string
  latest_run_id: number | null
  latest_run: InspectRunSummary | null
  pending_approvals: number
}

interface CreateTaskPayload {
  title: string
  prompt: string
  priority: string
  sourceType: string
  autoStart: boolean
}

function formatDate(value: string | null | undefined): string {
  if (!value) return '-'
  return new Date(value).toLocaleString()
}

function statusBadgeVariant(status: string): 'default' | 'secondary' | 'destructive' | 'outline' {
  if (status === 'completed' || status === 'passed') return 'default'
  if (status === 'failed' || status === 'failed_terminal' || status === 'timed_out' || status === 'rejected' || status === 'cancelled') return 'destructive'
  if (status === 'running' || status === 'queued' || status === 'leasing' || status === 'verifying') return 'secondary'
  return 'outline'
}

export function InspectDashboardClient() {
  const [tasks, setTasks] = useState<InspectTask[]>([])
  const [loading, setLoading] = useState(true)
  const [submitting, setSubmitting] = useState(false)
  const [errorMessage, setErrorMessage] = useState<string | null>(null)

  const [title, setTitle] = useState('')
  const [prompt, setPrompt] = useState('')
  const [priority, setPriority] = useState('normal')
  const [sourceType, setSourceType] = useState('manual')

  const fetchTasks = useCallback(async () => {
    setLoading(true)
    setErrorMessage(null)

    try {
      const response = await fetch('/api/inspect/tasks', { cache: 'no-store' })
      const body = await response.json()

      if (!response.ok) {
        throw new Error(body.error || 'Failed to load Inspect tasks')
      }

      setTasks(body.tasks ?? [])
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error)
      setErrorMessage(message)
    } finally {
      setLoading(false)
    }
  }, [])

  useEffect(() => {
    void fetchTasks()
  }, [fetchTasks])

  const activeRuns = useMemo(
    () => tasks.filter((task) => task.latest_run && ['queued', 'leasing', 'running', 'verifying', 'waiting_approval', 'pr_open'].includes(task.latest_run.status)).length,
    [tasks],
  )

  const handleCreateTask = useCallback(async (autoStart: boolean) => {
    if (!title.trim() || !prompt.trim()) {
      setErrorMessage('Title and prompt are required.')
      return
    }

    setSubmitting(true)
    setErrorMessage(null)

    const payload: CreateTaskPayload = {
      title: title.trim(),
      prompt: prompt.trim(),
      priority,
      sourceType,
      autoStart,
    }

    try {
      const response = await fetch('/api/inspect/tasks', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(payload),
      })

      const body = await response.json()

      if (!response.ok) {
        throw new Error(body.error || 'Failed to create task')
      }

      setTitle('')
      setPrompt('')
      await fetchTasks()
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error)
      setErrorMessage(message)
    } finally {
      setSubmitting(false)
    }
  }, [fetchTasks, priority, prompt, sourceType, title])

  const handleStartTask = useCallback(async (taskId: number) => {
    setSubmitting(true)
    setErrorMessage(null)

    try {
      const response = await fetch(`/api/inspect/tasks/${taskId}/start`, {
        method: 'POST',
      })

      const body = await response.json()
      if (!response.ok) {
        throw new Error(body.error || 'Failed to start run')
      }

      await fetchTasks()
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error)
      setErrorMessage(message)
    } finally {
      setSubmitting(false)
    }
  }, [fetchTasks])

  return (
    <div className="space-y-6">
      <div className="flex flex-col gap-2 md:flex-row md:items-end md:justify-between">
        <div>
          <h1 className="text-2xl font-semibold tracking-tight">Inspect</h1>
          <p className="text-sm text-muted-foreground">
            Background-agent task orchestration for implementation and verification.
          </p>
        </div>

        <Button variant="outline" onClick={() => void fetchTasks()} disabled={loading || submitting}>
          Refresh
        </Button>
      </div>

      <div className="grid gap-4 md:grid-cols-3">
        <Card>
          <CardHeader>
            <CardDescription>Total tasks</CardDescription>
            <CardTitle>{tasks.length}</CardTitle>
          </CardHeader>
        </Card>
        <Card>
          <CardHeader>
            <CardDescription>Active runs</CardDescription>
            <CardTitle>{activeRuns}</CardTitle>
          </CardHeader>
        </Card>
        <Card>
          <CardHeader>
            <CardDescription>Pending approvals</CardDescription>
            <CardTitle>{tasks.reduce((count, task) => count + task.pending_approvals, 0)}</CardTitle>
          </CardHeader>
        </Card>
      </div>

      <Card>
        <CardHeader>
          <CardTitle>Create Inspect Task</CardTitle>
          <CardDescription>
            Describe the change, and optionally auto-start a background run.
          </CardDescription>
        </CardHeader>
        <CardContent className="space-y-4">
          <div className="grid gap-4 md:grid-cols-2">
            <div className="space-y-2">
              <label className="text-sm font-medium">Title</label>
              <Input
                placeholder="Fix task assignment filter in dashboard"
                value={title}
                onChange={(event) => setTitle(event.target.value)}
              />
            </div>
            <div className="space-y-2">
              <label className="text-sm font-medium">Priority</label>
              <select
                className={cn(
                  'h-10 w-full rounded-md border border-input bg-background px-3 text-sm shadow-sm',
                  'focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring',
                )}
                value={priority}
                onChange={(event) => setPriority(event.target.value)}
              >
                <option value="low">Low</option>
                <option value="normal">Normal</option>
                <option value="high">High</option>
                <option value="urgent">Urgent</option>
              </select>
            </div>
          </div>

          <div className="space-y-2">
            <label className="text-sm font-medium">Prompt</label>
            <Textarea
              rows={6}
              placeholder="Implement the change, run lint/typecheck/unit tests/build, and prepare a PR-ready branch."
              value={prompt}
              onChange={(event) => setPrompt(event.target.value)}
            />
          </div>

          <div className="grid gap-4 md:grid-cols-2">
            <div className="space-y-2">
              <label className="text-sm font-medium">Source</label>
              <select
                className={cn(
                  'h-10 w-full rounded-md border border-input bg-background px-3 text-sm shadow-sm',
                  'focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring',
                )}
                value={sourceType}
                onChange={(event) => setSourceType(event.target.value)}
              >
                <option value="manual">Manual</option>
                <option value="issue">Issue</option>
                <option value="qa_fix">QA Fix</option>
                <option value="api">API</option>
                <option value="chatops">ChatOps</option>
              </select>
            </div>

            <div className="flex items-end justify-end gap-2">
              <Button
                variant="outline"
                onClick={() => void handleCreateTask(false)}
                disabled={submitting || loading}
              >
                Create Task
              </Button>
              <Button onClick={() => void handleCreateTask(true)} disabled={submitting || loading}>
                Create + Start
              </Button>
            </div>
          </div>

          {errorMessage && (
            <p className="text-sm text-destructive">{errorMessage}</p>
          )}
        </CardContent>
      </Card>

      <Card>
        <CardHeader>
          <CardTitle>Task Queue</CardTitle>
          <CardDescription>
            Latest Inspect tasks and run status.
          </CardDescription>
        </CardHeader>
        <CardContent>
          {loading ? (
            <p className="text-sm text-muted-foreground">Loading tasks...</p>
          ) : tasks.length === 0 ? (
            <p className="text-sm text-muted-foreground">No Inspect tasks yet.</p>
          ) : (
            <div className="overflow-x-auto">
              <table className="w-full min-w-[720px] text-sm">
                <thead>
                  <tr className="border-b text-left text-muted-foreground">
                    <th className="py-2 pr-4 font-medium">Task</th>
                    <th className="py-2 pr-4 font-medium">Status</th>
                    <th className="py-2 pr-4 font-medium">Latest Run</th>
                    <th className="py-2 pr-4 font-medium">Approvals</th>
                    <th className="py-2 pr-4 font-medium">Created</th>
                    <th className="py-2 pr-4 font-medium">Actions</th>
                  </tr>
                </thead>
                <tbody>
                  {tasks.map((task) => {
                    const hasActiveRun = task.latest_run && ['queued', 'leasing', 'running', 'verifying', 'waiting_approval', 'pr_open'].includes(task.latest_run.status)

                    return (
                      <tr key={task.id} className="border-b align-top">
                        <td className="py-3 pr-4">
                          <div className="font-medium">{task.title}</div>
                          <div className="text-xs text-muted-foreground line-clamp-2">{task.prompt}</div>
                        </td>
                        <td className="py-3 pr-4">
                          <Badge variant={statusBadgeVariant(task.status)}>{task.status}</Badge>
                        </td>
                        <td className="py-3 pr-4">
                          {task.latest_run ? (
                            <div className="space-y-1">
                              <Link
                                className="text-primary hover:underline"
                                href={`/dashboard/inspect/runs/${task.latest_run.id}`}
                              >
                                Run #{task.latest_run.id}
                              </Link>
                              <div>
                                <Badge variant={statusBadgeVariant(task.latest_run.status)}>{task.latest_run.status}</Badge>
                              </div>
                              <div className="text-xs text-muted-foreground">
                                Passes: {task.latest_run.pass_count ?? 0} | Findings: {task.latest_run.latest_findings_count ?? 0}
                              </div>
                              <div className="text-xs text-muted-foreground">
                                {task.latest_run.convergence_status ?? '-'} / {task.latest_run.pr_eligibility_status ?? '-'}
                              </div>
                              <div className="text-xs text-muted-foreground">
                                {task.latest_run.execution_mode ?? 'inline'} / {task.latest_run.session_backend ?? '-'} / {task.latest_run.session_status ?? '-'}
                              </div>
                            </div>
                          ) : (
                            <span className="text-muted-foreground">-</span>
                          )}
                        </td>
                        <td className="py-3 pr-4">
                          {task.pending_approvals > 0 ? (
                            <Badge variant="outline">{task.pending_approvals} pending</Badge>
                          ) : (
                            <span className="text-muted-foreground">0</span>
                          )}
                        </td>
                        <td className="py-3 pr-4 text-xs text-muted-foreground">
                          {formatDate(task.created_at)}
                        </td>
                        <td className="py-3 pr-4">
                          <div className="flex items-center gap-2">
                            <Button
                              variant="outline"
                              size="sm"
                              disabled={Boolean(hasActiveRun) || submitting}
                              onClick={() => void handleStartTask(task.id)}
                            >
                              Start Run
                            </Button>
                            {task.latest_run ? (
                              <Button asChild variant="ghost" size="sm">
                                <Link href={`/dashboard/inspect/runs/${task.latest_run.id}`}>View</Link>
                              </Button>
                            ) : null}
                          </div>
                        </td>
                      </tr>
                    )
                  })}
                </tbody>
              </table>
            </div>
          )}
        </CardContent>
      </Card>
    </div>
  )
}
