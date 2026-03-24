'use client'

import Link from 'next/link'
import { useCallback, useEffect, useMemo, useState } from 'react'
import { Badge } from '@/components/ui/badge'
import { Button } from '@/components/ui/button'
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from '@/components/ui/card'
import { Input } from '@/components/ui/input'

interface InspectRun {
  id: number
  status: string
  task_id: number
  attempt: number
  max_attempts: number
  work_branch: string | null
  base_branch: string
  runner_provider: string
  model_profile: string
  verification_profile: string
  fresh_eyes_profile: string | null
  loop_max_passes: number | null
  pass_count: number | null
  convergence_status: string | null
  latest_findings_count: number | null
  findings_fingerprint: string | null
  diff_fingerprint: string | null
  allow_auto_pr: boolean | null
  pr_eligibility_status: string | null
  pr_gate_failure_reason: string | null
  execution_mode: string | null
  worktree_path: string | null
  worktree_base_ref: string | null
  session_backend: string | null
  session_id: string | null
  session_status: string | null
  launched_at: string | null
  last_heartbeat_at: string | null
  cleanup_after: string | null
  cleanup_status: string | null
  runtime_metadata_json: Record<string, unknown> | null
  pr_number: number | null
  pr_url: string | null
  commit_sha: string | null
  started_at: string | null
  ended_at: string | null
  failure_reason: string | null
  lease_expires_at: string | null
  timeout_at: string | null
  created_at: string
}

interface InspectTask {
  id: number
  title: string
  prompt: string
  status: string
  priority: string
  source_type: string
  source_ref: string | null
}

interface InspectStep {
  id: number
  step_name: string
  pass_index?: number | null
  status: string
  started_at: string | null
  ended_at: string | null
  summary: string | null
  raw_log_path: string | null
}

interface InspectArtifact {
  id: number
  artifact_type: string
  storage_path: string
  created_at: string
}

interface InspectApproval {
  id: number
  gate_type: string
  required_role: string
  status: string
  comment: string | null
  resolved_at: string | null
}

interface InspectEvent {
  id: number
  actor_type: string
  event_type: string
  payload_json: Record<string, unknown>
  created_at: string
}

interface RunDetailsPayload {
  run: InspectRun
  task: InspectTask | null
  steps: InspectStep[]
  artifacts: InspectArtifact[]
  approvals: InspectApproval[]
  events: InspectEvent[]
}

function formatDate(value: string | null | undefined): string {
  if (!value) return '-'
  return new Date(value).toLocaleString()
}

function statusBadgeVariant(status: string): 'default' | 'secondary' | 'destructive' | 'outline' {
  if (status === 'completed' || status === 'passed' || status === 'approved') return 'default'
  if (status === 'failed' || status === 'failed_terminal' || status === 'timed_out' || status === 'rejected' || status === 'cancelled') return 'destructive'
  if (status === 'running' || status === 'queued' || status === 'leasing' || status === 'verifying' || status === 'pending') return 'secondary'
  return 'outline'
}

export function InspectRunDetailClient({ runId }: { runId: number }) {
  const [details, setDetails] = useState<RunDetailsPayload | null>(null)
  const [loading, setLoading] = useState(true)
  const [errorMessage, setErrorMessage] = useState<string | null>(null)
  const [approvalComment, setApprovalComment] = useState('')
  const [approving, setApproving] = useState(false)
  const [runActionPending, setRunActionPending] = useState(false)

  const loadRun = useCallback(async () => {
    setErrorMessage(null)

    try {
      const response = await fetch(`/api/inspect/runs/${runId}`, { cache: 'no-store' })
      const body = await response.json()

      if (!response.ok) {
        throw new Error(body.error || 'Failed to load run details')
      }

      setDetails(body)
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error)
      setErrorMessage(message)
    } finally {
      setLoading(false)
    }
  }, [runId])

  useEffect(() => {
    void loadRun()
  }, [loadRun])

  const isActiveRun = useMemo(
    () => Boolean(details?.run && ['queued', 'leasing', 'running', 'verifying', 'waiting_approval', 'pr_open'].includes(details.run.status)),
    [details],
  )

  const canCancelRun = useMemo(
    () => Boolean(details?.run && ['queued', 'leasing', 'running', 'verifying', 'waiting_approval', 'pr_open'].includes(details.run.status)),
    [details],
  )

  const canRetryRun = useMemo(
    () => Boolean(details?.run && ['failed_retryable', 'timed_out'].includes(details.run.status)),
    [details],
  )

  useEffect(() => {
    if (!isActiveRun) return

    const interval = setInterval(() => {
      void loadRun()
    }, 5000)

    return () => clearInterval(interval)
  }, [isActiveRun, loadRun])

  const resolveApproval = useCallback(async (approvalId: number, action: 'approve' | 'reject') => {
    setApproving(true)
    setErrorMessage(null)

    try {
      const response = await fetch(`/api/inspect/runs/${runId}/approve`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          approvalId,
          action,
          comment: approvalComment.trim() || null,
        }),
      })

      const body = await response.json()

      if (!response.ok) {
        throw new Error(body.error || 'Failed to update approval')
      }

      setApprovalComment('')
      await loadRun()
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error)
      setErrorMessage(message)
    } finally {
      setApproving(false)
    }
  }, [approvalComment, loadRun, runId])

  const cancelRun = useCallback(async () => {
    setRunActionPending(true)
    setErrorMessage(null)

    try {
      const response = await fetch(`/api/inspect/runs/${runId}/cancel`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          reason: 'Cancelled from Inspect dashboard.',
        }),
      })

      const body = await response.json()
      if (!response.ok) {
        throw new Error(body.error || 'Failed to cancel run')
      }

      await loadRun()
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error)
      setErrorMessage(message)
    } finally {
      setRunActionPending(false)
    }
  }, [loadRun, runId])

  const retryRun = useCallback(async () => {
    setRunActionPending(true)
    setErrorMessage(null)

    try {
      const response = await fetch(`/api/inspect/runs/${runId}/retry`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
      })

      const body = await response.json()
      if (!response.ok) {
        throw new Error(body.error || 'Failed to retry run')
      }

      const newRunId = Number(body?.run?.id ?? 0)
      if (Number.isInteger(newRunId) && newRunId > 0) {
        window.location.href = `/dashboard/inspect/runs/${newRunId}`
        return
      }

      await loadRun()
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error)
      setErrorMessage(message)
    } finally {
      setRunActionPending(false)
    }
  }, [loadRun, runId])

  if (loading) {
    return <p className="text-sm text-muted-foreground">Loading run details...</p>
  }

  if (!details) {
    return (
      <div className="space-y-4">
        <p className="text-sm text-destructive">{errorMessage || 'Run details are unavailable.'}</p>
        <Button asChild variant="outline">
          <Link href="/dashboard/inspect">Back to Inspect</Link>
        </Button>
      </div>
    )
  }

  return (
    <div className="space-y-6">
      <div className="flex flex-col gap-2 md:flex-row md:items-end md:justify-between">
        <div>
          <p className="text-xs uppercase tracking-wide text-muted-foreground">Inspect Run</p>
          <h1 className="text-2xl font-semibold tracking-tight">Run #{details.run.id}</h1>
          <p className="text-sm text-muted-foreground">{details.task?.title ?? 'Task unavailable'}</p>
        </div>

        <div className="flex items-center gap-2">
          <Badge variant={statusBadgeVariant(details.run.status)}>{details.run.status}</Badge>
          {canCancelRun ? (
            <Button variant="destructive" onClick={() => void cancelRun()} disabled={runActionPending || approving}>
              Cancel
            </Button>
          ) : null}
          {canRetryRun ? (
            <Button variant="outline" onClick={() => void retryRun()} disabled={runActionPending || approving}>
              Retry
            </Button>
          ) : null}
          <Button variant="outline" onClick={() => void loadRun()}>Refresh</Button>
          <Button asChild variant="ghost">
            <Link href="/dashboard/inspect">Back</Link>
          </Button>
        </div>
      </div>

      {errorMessage ? <p className="text-sm text-destructive">{errorMessage}</p> : null}

      <div className="grid gap-4 md:grid-cols-2 xl:grid-cols-4">
        <Card>
          <CardHeader>
            <CardDescription>Runner</CardDescription>
            <CardTitle>{details.run.runner_provider}</CardTitle>
          </CardHeader>
        </Card>
        <Card>
          <CardHeader>
            <CardDescription>Model</CardDescription>
            <CardTitle>{details.run.model_profile}</CardTitle>
          </CardHeader>
        </Card>
        <Card>
          <CardHeader>
            <CardDescription>Attempt</CardDescription>
            <CardTitle className="text-sm font-medium">{details.run.attempt} / {details.run.max_attempts}</CardTitle>
          </CardHeader>
        </Card>
        <Card>
          <CardHeader>
            <CardDescription>Timeout</CardDescription>
            <CardTitle className="text-sm font-medium">{formatDate(details.run.timeout_at)}</CardTitle>
          </CardHeader>
        </Card>
      </div>

      <Card>
        <CardHeader>
          <CardTitle>Run Metadata</CardTitle>
        </CardHeader>
        <CardContent className="space-y-2 text-sm">
          <div><span className="text-muted-foreground">Started:</span> {formatDate(details.run.started_at || details.run.created_at)}</div>
          <div><span className="text-muted-foreground">Ended:</span> {formatDate(details.run.ended_at)}</div>
          <div><span className="text-muted-foreground">Lease expiry:</span> {formatDate(details.run.lease_expires_at)}</div>
          <div><span className="text-muted-foreground">Base branch:</span> {details.run.base_branch}</div>
          <div><span className="text-muted-foreground">Work branch:</span> {details.run.work_branch || '-'}</div>
          <div><span className="text-muted-foreground">Execution mode:</span> {details.run.execution_mode || 'inline'}</div>
          <div><span className="text-muted-foreground">Worktree:</span> {details.run.worktree_path || '-'}</div>
          <div><span className="text-muted-foreground">Worktree base ref:</span> {details.run.worktree_base_ref || details.run.base_branch}</div>
          <div><span className="text-muted-foreground">Session backend:</span> {details.run.session_backend || '-'}</div>
          <div><span className="text-muted-foreground">Session id:</span> {details.run.session_id || '-'}</div>
          <div><span className="text-muted-foreground">Session status:</span> {details.run.session_status || '-'}</div>
          <div><span className="text-muted-foreground">Launched:</span> {formatDate(details.run.launched_at)}</div>
          <div><span className="text-muted-foreground">Last heartbeat:</span> {formatDate(details.run.last_heartbeat_at)}</div>
          <div><span className="text-muted-foreground">Cleanup after:</span> {formatDate(details.run.cleanup_after)}</div>
          <div><span className="text-muted-foreground">Cleanup status:</span> {details.run.cleanup_status || '-'}</div>
          <div><span className="text-muted-foreground">Verification profile:</span> {details.run.verification_profile}</div>
          <div><span className="text-muted-foreground">Fresh-eyes profile:</span> {details.run.fresh_eyes_profile || '-'}</div>
          <div><span className="text-muted-foreground">Passes:</span> {details.run.pass_count ?? 0} / {details.run.loop_max_passes ?? '-'}</div>
          <div><span className="text-muted-foreground">Convergence:</span> {details.run.convergence_status || '-'}</div>
          <div><span className="text-muted-foreground">Latest findings:</span> {details.run.latest_findings_count ?? 0}</div>
          <div><span className="text-muted-foreground">Auto PR allowed:</span> {details.run.allow_auto_pr ? 'yes' : 'no'}</div>
          <div><span className="text-muted-foreground">PR eligibility:</span> {details.run.pr_eligibility_status || '-'}</div>
          {details.run.pr_url ? (
            <div>
              <span className="text-muted-foreground">PR:</span>{' '}
              <a href={details.run.pr_url} target="_blank" rel="noreferrer" className="text-primary hover:underline">
                {details.run.pr_url}
              </a>
            </div>
          ) : (
            <div><span className="text-muted-foreground">PR:</span> -</div>
          )}
          {details.run.pr_gate_failure_reason ? (
            <div className="text-destructive"><span className="text-muted-foreground">PR gate:</span> {details.run.pr_gate_failure_reason}</div>
          ) : null}
          {details.run.failure_reason ? (
            <div className="text-destructive"><span className="text-muted-foreground">Failure:</span> {details.run.failure_reason}</div>
          ) : null}
        </CardContent>
      </Card>

      <Card>
        <CardHeader>
          <CardTitle>Approval Gates</CardTitle>
          <CardDescription>
            Pending approval gates must be resolved before queued execution can continue.
          </CardDescription>
        </CardHeader>
        <CardContent className="space-y-4">
          {details.approvals.length === 0 ? (
            <p className="text-sm text-muted-foreground">No approval gates for this run.</p>
          ) : (
            <>
              <div className="space-y-2">
                <label className="text-sm font-medium">Approval comment (optional)</label>
                <Input
                  placeholder="Reason or context"
                  value={approvalComment}
                  onChange={(event) => setApprovalComment(event.target.value)}
                />
              </div>

              <div className="space-y-3">
                {details.approvals.map((approval) => (
                  <div key={approval.id} className="rounded-lg border border-border/60 p-3">
                    <div className="flex flex-wrap items-center justify-between gap-2">
                      <div>
                        <div className="font-medium">{approval.gate_type}</div>
                        <div className="text-xs text-muted-foreground">Required role: {approval.required_role}</div>
                      </div>
                      <Badge variant={statusBadgeVariant(approval.status)}>{approval.status}</Badge>
                    </div>
                    {approval.comment ? (
                      <p className="mt-2 text-xs text-muted-foreground">{approval.comment}</p>
                    ) : null}

                    {approval.status === 'pending' ? (
                      <div className="mt-3 flex items-center gap-2">
                        <Button
                          size="sm"
                          disabled={approving}
                          onClick={() => void resolveApproval(approval.id, 'approve')}
                        >
                          Approve
                        </Button>
                        <Button
                          variant="destructive"
                          size="sm"
                          disabled={approving}
                          onClick={() => void resolveApproval(approval.id, 'reject')}
                        >
                          Reject
                        </Button>
                      </div>
                    ) : (
                      <p className="mt-3 text-xs text-muted-foreground">Resolved at {formatDate(approval.resolved_at)}</p>
                    )}
                  </div>
                ))}
              </div>
            </>
          )}
        </CardContent>
      </Card>

      <Card>
        <CardHeader>
          <CardTitle>Verification Steps</CardTitle>
        </CardHeader>
        <CardContent>
          {details.steps.length === 0 ? (
            <p className="text-sm text-muted-foreground">No step execution records yet.</p>
          ) : (
            <div className="space-y-3">
              {details.steps.map((step) => (
                <div key={step.id} className="rounded-lg border border-border/60 p-3">
                  <div className="flex flex-wrap items-center justify-between gap-2">
                    <div className="font-medium">
                      {step.step_name}
                      {typeof step.pass_index === 'number' ? ` (pass ${step.pass_index})` : ''}
                    </div>
                    <Badge variant={statusBadgeVariant(step.status)}>{step.status}</Badge>
                  </div>
                  <div className="mt-2 text-xs text-muted-foreground">
                    Started: {formatDate(step.started_at)} | Ended: {formatDate(step.ended_at)}
                  </div>
                  {step.summary ? <p className="mt-2 text-xs">{step.summary}</p> : null}
                  {step.raw_log_path ? (
                    <p className="mt-1 text-xs text-muted-foreground">Log: {step.raw_log_path}</p>
                  ) : null}
                </div>
              ))}
            </div>
          )}
        </CardContent>
      </Card>

      <Card>
        <CardHeader>
          <CardTitle>Artifacts</CardTitle>
        </CardHeader>
        <CardContent>
          {details.artifacts.length === 0 ? (
            <p className="text-sm text-muted-foreground">No artifacts uploaded.</p>
          ) : (
            <div className="space-y-2 text-sm">
              {details.artifacts.map((artifact) => (
                <div key={artifact.id} className="rounded-lg border border-border/60 p-3">
                  <div className="font-medium">{artifact.artifact_type}</div>
                  <div className="text-xs text-muted-foreground break-all">{artifact.storage_path}</div>
                  <div className="text-xs text-muted-foreground">{formatDate(artifact.created_at)}</div>
                </div>
              ))}
            </div>
          )}
        </CardContent>
      </Card>

      <Card>
        <CardHeader>
          <CardTitle>Audit Events</CardTitle>
        </CardHeader>
        <CardContent>
          {details.events.length === 0 ? (
            <p className="text-sm text-muted-foreground">No audit events recorded.</p>
          ) : (
            <div className="space-y-2 text-sm">
              {details.events.map((event) => (
                <div key={event.id} className="rounded-lg border border-border/60 p-3">
                  <div className="flex flex-wrap items-center justify-between gap-2">
                    <div className="font-medium">{event.event_type}</div>
                    <Badge variant="outline">{event.actor_type}</Badge>
                  </div>
                  <div className="mt-1 text-xs text-muted-foreground">{formatDate(event.created_at)}</div>
                </div>
              ))}
            </div>
          )}
        </CardContent>
      </Card>
    </div>
  )
}
