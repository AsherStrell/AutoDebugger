#!/usr/bin/env node

import { spawn } from 'node:child_process'
import fs from 'node:fs/promises'
import path from 'node:path'
import process from 'node:process'
import os from 'node:os'
import { fileURLToPath } from 'node:url'
import { createClient } from '@supabase/supabase-js'

const __filename = fileURLToPath(import.meta.url)
const __dirname = path.dirname(__filename)
const FRONTEND_ROOT = path.resolve(__dirname, '..')
const LOG_ROOT = path.join(os.tmpdir(), 'inspect-runner-logs')

const REQUIRED_ENV = ['NEXT_PUBLIC_SUPABASE_URL', 'SUPABASE_SERVICE_ROLE_KEY']
for (const key of REQUIRED_ENV) {
  if (!process.env[key]) {
    console.error(`[inspect-runner] Missing required env var: ${key}`)
    process.exit(1)
  }
}

const INSPECT_ORG_ID = process.env.INSPECT_ORG_ID ? Number(process.env.INSPECT_ORG_ID) : null
const POLL_INTERVAL_MS = Number(process.env.INSPECT_POLL_INTERVAL_MS || 10000)
const LEASE_SECONDS = Number(process.env.INSPECT_RUNNER_LEASE_SECONDS || 120)
const RUNNER_ID = process.env.INSPECT_RUNNER_ID || `${os.hostname()}-${process.pid}`
const ONCE = process.argv.includes('--once')

const supabase = createClient(
  process.env.NEXT_PUBLIC_SUPABASE_URL,
  process.env.SUPABASE_SERVICE_ROLE_KEY,
  {
    auth: {
      autoRefreshToken: false,
      persistSession: false,
    },
  },
)

function getVerificationSteps() {
  const steps = [
    { name: 'lint', command: 'npm run lint' },
    { name: 'typecheck', command: 'npx tsc --noEmit' },
    { name: 'unit_tests', command: 'npm run test:run' },
    { name: 'build', command: 'npm run build' },
  ]

  if (process.env.INSPECT_ENABLE_SMOKE === '1') {
    steps.push({ name: 'playwright_smoke', command: 'npx playwright test smoke.spec.ts' })
  }

  return steps
}

function nowIso() {
  return new Date().toISOString()
}

function leaseExpiryIso() {
  const ttl = Number.isFinite(LEASE_SECONDS) ? Math.max(15, Math.min(3600, Math.floor(LEASE_SECONDS))) : 120
  return new Date(Date.now() + ttl * 1000).toISOString()
}

function hasTimedOut(timeoutAt) {
  if (!timeoutAt) return false
  const parsed = Date.parse(timeoutAt)
  if (!Number.isFinite(parsed)) return false
  return parsed <= Date.now()
}

async function ensureLogDir(runId) {
  const dir = path.join(LOG_ROOT, String(runId))
  await fs.mkdir(dir, { recursive: true })
  return dir
}

function runCommand(command) {
  return new Promise((resolve) => {
    const child = spawn('zsh', ['-lc', command], {
      cwd: FRONTEND_ROOT,
      env: process.env,
      stdio: ['ignore', 'pipe', 'pipe'],
    })

    let stdout = ''
    let stderr = ''

    child.stdout.on('data', (chunk) => {
      stdout += chunk.toString()
    })

    child.stderr.on('data', (chunk) => {
      stderr += chunk.toString()
    })

    child.on('close', (code) => {
      resolve({
        code: typeof code === 'number' ? code : 1,
        stdout,
        stderr,
      })
    })
  })
}

async function appendAuditEvent(run, eventType, payload = {}) {
  await supabase.from('agent_audit_events').insert({
    organization_id: run.organization_id,
    task_id: run.task_id,
    run_id: run.id,
    actor_type: 'runner',
    event_type: eventType,
    payload_json: payload,
  })
}

async function updateTaskStatus(taskId, status) {
  await supabase
    .from('agent_tasks')
    .update({ status })
    .eq('id', taskId)
}

async function refreshLease(runId) {
  await supabase
    .from('agent_runs')
    .update({
      lease_owner: RUNNER_ID,
      lease_expires_at: leaseExpiryIso(),
    })
    .eq('id', runId)
    .eq('lease_owner', RUNNER_ID)
}

async function fetchRunState(runId) {
  const { data, error } = await supabase
    .from('agent_runs')
    .select('id, task_id, organization_id, status, attempt, max_attempts, timeout_at, lease_owner')
    .eq('id', runId)
    .single()

  if (error || !data) return null
  return data
}

function classifyFailure(result) {
  const combined = `${result.stdout}\n${result.stderr}`
  const networkLike = /(ECONNRESET|ENOTFOUND|ETIMEDOUT|EAI_AGAIN|network error|socket hang up|connection reset)/i

  if (result.code === 130 || result.code === 137) {
    return {
      retryable: true,
      retryClass: 'infrastructure',
    }
  }

  if (networkLike.test(combined)) {
    return {
      retryable: true,
      retryClass: 'transient',
    }
  }

  return {
    retryable: false,
    retryClass: 'deterministic',
  }
}

async function markRunFailed(run, failureReason, options = {}) {
  const endedAt = nowIso()
  const retryable = Boolean(options.retryable) && run.attempt < run.max_attempts
  const status = retryable ? 'failed_retryable' : 'failed_terminal'

  await supabase
    .from('agent_runs')
    .update({
      status,
      ended_at: endedAt,
      failure_reason: failureReason,
      lease_owner: null,
      lease_expires_at: null,
    })
    .eq('id', run.id)

  await updateTaskStatus(run.task_id, 'failed')

  await appendAuditEvent(run, 'run.failed', {
    failure_reason: failureReason,
    retry_class: options.retryClass || null,
    retryable,
    runner_id: RUNNER_ID,
  })
}

async function markRunCompleted(run) {
  const endedAt = nowIso()

  await supabase
    .from('agent_runs')
    .update({
      status: 'completed',
      ended_at: endedAt,
      lease_owner: null,
      lease_expires_at: null,
    })
    .eq('id', run.id)

  await updateTaskStatus(run.task_id, 'completed')

  await appendAuditEvent(run, 'run.completed', {
    runner_id: RUNNER_ID,
  })
}

async function markRunTimedOut(run, reason) {
  const endedAt = nowIso()

  await supabase
    .from('agent_runs')
    .update({
      status: 'timed_out',
      ended_at: endedAt,
      failure_reason: reason,
      lease_owner: null,
      lease_expires_at: null,
    })
    .eq('id', run.id)

  await updateTaskStatus(run.task_id, 'timed_out')

  await appendAuditEvent(run, 'run.timed_out', {
    failure_reason: reason,
    runner_id: RUNNER_ID,
  })
}

async function claimNextRun() {
  let query = supabase
    .from('agent_runs')
    .select('id, task_id, organization_id, status, work_branch, timeout_at, attempt, max_attempts')
    .eq('status', 'queued')
    .order('created_at', { ascending: true })
    .limit(10)

  if (INSPECT_ORG_ID) {
    query = query.eq('organization_id', INSPECT_ORG_ID)
  }

  const { data: candidates, error } = await query

  if (error) {
    console.error('[inspect-runner] Failed to query queued runs:', error)
    return null
  }

  for (const candidate of candidates ?? []) {
    if (hasTimedOut(candidate.timeout_at)) {
      await markRunTimedOut(candidate, 'Run timed out before execution start.')
      continue
    }

    const { data: leased, error: leaseError } = await supabase
      .from('agent_runs')
      .update({
        status: 'leasing',
        lease_owner: RUNNER_ID,
        lease_expires_at: leaseExpiryIso(),
      })
      .eq('id', candidate.id)
      .eq('status', 'queued')
      .select('id, task_id, organization_id, status, work_branch, timeout_at, attempt, max_attempts')
      .single()

    if (leaseError || !leased) continue

    const { data: running, error: runningError } = await supabase
      .from('agent_runs')
      .update({
        status: 'running',
        started_at: nowIso(),
        lease_owner: RUNNER_ID,
        lease_expires_at: leaseExpiryIso(),
      })
      .eq('id', leased.id)
      .eq('status', 'leasing')
      .eq('lease_owner', RUNNER_ID)
      .select('id, task_id, organization_id, status, work_branch, timeout_at, attempt, max_attempts')
      .single()

    if (runningError || !running) continue

    await updateTaskStatus(running.task_id, 'running')
    return running
  }

  return null
}

async function reapExpiredLeases() {
  let query = supabase
    .from('agent_runs')
    .select('id, task_id, organization_id, status, attempt, max_attempts, lease_expires_at')
    .in('status', ['leasing', 'running', 'verifying', 'pr_open'])
    .lt('lease_expires_at', nowIso())
    .limit(20)

  if (INSPECT_ORG_ID) {
    query = query.eq('organization_id', INSPECT_ORG_ID)
  }

  const { data, error } = await query

  if (error) {
    console.error('[inspect-runner] Failed to scan expired leases:', error)
    return
  }

  for (const run of data ?? []) {
    await markRunFailed(run, 'Run lease expired before completion.', {
      retryable: true,
      retryClass: 'infrastructure',
    })
  }
}

async function reapTimedOutRuns() {
  let query = supabase
    .from('agent_runs')
    .select('id, task_id, organization_id, status, attempt, max_attempts, timeout_at')
    .in('status', ['queued', 'leasing', 'running', 'verifying', 'pr_open'])
    .lt('timeout_at', nowIso())
    .limit(20)

  if (INSPECT_ORG_ID) {
    query = query.eq('organization_id', INSPECT_ORG_ID)
  }

  const { data, error } = await query

  if (error) {
    console.error('[inspect-runner] Failed to scan timed out runs:', error)
    return
  }

  for (const run of data ?? []) {
    await markRunTimedOut(run, 'Run exceeded timeout_at.')
  }
}

async function shouldContinue(run) {
  const state = await fetchRunState(run.id)

  if (!state) {
    return {
      ok: false,
      reason: 'run_missing',
      state: null,
    }
  }

  if (state.status === 'cancelled') {
    return {
      ok: false,
      reason: 'cancelled',
      state,
    }
  }

  if (state.status === 'timed_out') {
    return {
      ok: false,
      reason: 'timed_out',
      state,
    }
  }

  if (hasTimedOut(state.timeout_at)) {
    return {
      ok: false,
      reason: 'timeout_exceeded',
      state,
    }
  }

  return {
    ok: true,
    reason: null,
    state,
  }
}

async function executeRun(run) {
  console.log(`[inspect-runner] Starting run ${run.id} (attempt ${run.attempt}/${run.max_attempts})`)
  await appendAuditEvent(run, 'run.started', {
    runner_id: RUNNER_ID,
    lease_expires_at: leaseExpiryIso(),
  })

  const startCheck = await shouldContinue(run)
  if (!startCheck.ok) {
    if (startCheck.reason === 'timeout_exceeded' && startCheck.state) {
      await markRunTimedOut(startCheck.state, 'Run timed out before step execution.')
    }
    return
  }

  const logDir = await ensureLogDir(run.id)
  const steps = getVerificationSteps()

  await supabase
    .from('agent_runs')
    .update({
      status: 'verifying',
      lease_owner: RUNNER_ID,
      lease_expires_at: leaseExpiryIso(),
    })
    .eq('id', run.id)

  await updateTaskStatus(run.task_id, 'running')

  for (const step of steps) {
    await refreshLease(run.id)

    const gate = await shouldContinue(run)
    if (!gate.ok) {
      if (gate.reason === 'cancelled') {
        await appendAuditEvent(run, 'run.cancelled_observed', {
          step_name: step.name,
          runner_id: RUNNER_ID,
        })
      } else if (gate.reason === 'timeout_exceeded' && gate.state) {
        await markRunTimedOut(gate.state, `Run timed out during '${step.name}'.`)
      }
      return
    }

    const stepStart = nowIso()

    await supabase.from('agent_run_steps').upsert(
      {
        organization_id: run.organization_id,
        run_id: run.id,
        step_name: step.name,
        status: 'running',
        started_at: stepStart,
        attempt: run.attempt,
        retry_class: 'none',
        started_by_runner_id: RUNNER_ID,
      },
      { onConflict: 'run_id,step_name' },
    )

    await appendAuditEvent(run, 'step.started', {
      step_name: step.name,
      command: step.command,
      attempt: run.attempt,
      runner_id: RUNNER_ID,
    })

    const result = await runCommand(step.command)
    const logPath = path.join(logDir, `${step.name}.log`)
    const logPayload = [`# ${step.command}`, '', '## STDOUT', result.stdout, '', '## STDERR', result.stderr].join('\n')

    await fs.writeFile(logPath, logPayload, 'utf8')

    const stepStatus = result.code === 0 ? 'passed' : 'failed'

    await supabase.from('agent_run_steps').upsert(
      {
        organization_id: run.organization_id,
        run_id: run.id,
        step_name: step.name,
        status: stepStatus,
        ended_at: nowIso(),
        summary: result.code === 0 ? 'Step passed' : `Step failed with exit code ${result.code}`,
        raw_log_path: logPath,
        metadata_json: {
          exit_code: result.code,
          command: step.command,
        },
        attempt: run.attempt,
        retry_class: 'none',
        started_by_runner_id: RUNNER_ID,
      },
      { onConflict: 'run_id,step_name' },
    )

    await supabase.from('agent_artifacts').insert({
      organization_id: run.organization_id,
      run_id: run.id,
      artifact_type: 'log',
      storage_path: logPath,
      content_type: 'text/plain',
      size_bytes: Buffer.byteLength(logPayload, 'utf8'),
      metadata_json: {
        step_name: step.name,
        command: step.command,
        attempt: run.attempt,
      },
    })

    await appendAuditEvent(run, 'step.completed', {
      step_name: step.name,
      status: stepStatus,
      exit_code: result.code,
      log_path: logPath,
      runner_id: RUNNER_ID,
    })

    if (result.code !== 0) {
      const classification = classifyFailure(result)
      await markRunFailed(run, `Step '${step.name}' failed`, classification)
      return
    }
  }

  const finalCheck = await shouldContinue(run)
  if (!finalCheck.ok) {
    if (finalCheck.reason === 'timeout_exceeded' && finalCheck.state) {
      await markRunTimedOut(finalCheck.state, 'Run timed out before completion.')
    }
    return
  }

  await markRunCompleted(run)
}

async function sleep(ms) {
  await new Promise((resolve) => setTimeout(resolve, ms))
}

async function main() {
  while (true) {
    await reapExpiredLeases()
    await reapTimedOutRuns()

    const run = await claimNextRun()

    if (run) {
      try {
        await executeRun(run)
      } catch (error) {
        const message = error instanceof Error ? error.message : String(error)
        console.error(`[inspect-runner] Run ${run.id} crashed:`, message)
        await markRunFailed(run, `Worker exception: ${message}`, {
          retryable: true,
          retryClass: 'infrastructure',
        })
      }
    }

    if (ONCE) break

    await sleep(POLL_INTERVAL_MS)
  }
}

main().catch((error) => {
  console.error('[inspect-runner] Fatal error:', error)
  process.exit(1)
})
