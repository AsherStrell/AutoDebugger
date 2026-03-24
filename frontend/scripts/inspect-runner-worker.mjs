#!/usr/bin/env node

import { spawn } from 'node:child_process'
import { createHash, createSign } from 'node:crypto'
import fs from 'node:fs/promises'
import path from 'node:path'
import process from 'node:process'
import os from 'node:os'
import { fileURLToPath } from 'node:url'
import { createClient } from '@supabase/supabase-js'

const __filename = fileURLToPath(import.meta.url)
const __dirname = path.dirname(__filename)
const FRONTEND_ROOT = path.resolve(__dirname, '..')
const REPO_ROOT = path.resolve(FRONTEND_ROOT, '..')
const LOG_ROOT = path.join(os.tmpdir(), 'inspect-runner-logs')
const WORKSPACE_ROOT = path.join(os.tmpdir(), 'inspect-run-workspaces')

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
const ENABLE_MULTIPASS = parseBooleanFlag(process.env.INSPECT_ENABLE_MULTIPASS, false)
const DEFAULT_MAX_PASSES = parsePositiveInt(process.env.INSPECT_MAX_PASSES, 1, 1, 10)
const STAGNATION_LIMIT = parsePositiveInt(process.env.INSPECT_STAGNATION_LIMIT, 2, 1, 10)
const ENABLE_FRESH_EYES = parseBooleanFlag(process.env.INSPECT_ENABLE_FRESH_EYES, false)
const FRESH_EYES_COMMAND = process.env.INSPECT_FRESH_EYES_COMMAND?.trim() || ''
const FRESH_EYES_PROFILE = process.env.INSPECT_FRESH_EYES_PROFILE?.trim() || 'default'
const FINDINGS_MAX = parsePositiveInt(process.env.INSPECT_FINDINGS_MAX, 2000, 1, 20000)
const IMPLEMENT_COMMAND = process.env.INSPECT_IMPLEMENT_COMMAND?.trim() || ''
const AGENT_COMMAND = process.env.INSPECT_AGENT_COMMAND?.trim() || ''
const GIT_USER_NAME = process.env.INSPECT_GIT_USER_NAME?.trim() || 'Inspect Bot'
const GIT_USER_EMAIL = process.env.INSPECT_GIT_USER_EMAIL?.trim() || 'inspect-bot@example.com'
const GITHUB_API_BASE = (process.env.GITHUB_API_BASE_URL?.trim() || 'https://api.github.com').replace(/\/$/, '')
const ENABLE_HOOKS = parseBooleanFlag(process.env.INSPECT_ENABLE_HOOKS, true)
const HOOK_ON_RUN_STARTED = process.env.INSPECT_HOOK_ON_RUN_STARTED?.trim() || ''
const HOOK_TIMEOUT_SECONDS = parsePositiveInt(process.env.INSPECT_HOOK_TIMEOUT_SECONDS, 120, 5, 1800)
const WORKTREE_ROOT = path.resolve(process.env.INSPECT_WORKTREE_ROOT || path.join(REPO_ROOT, '.autodebugger', 'worktrees'))
const WORKTREE_BASE_REF = process.env.INSPECT_WORKTREE_BASE_REF?.trim() || ''
const TMUX_MODE = normalizeTmuxMode(process.env.INSPECT_TMUX_MODE || 'prefer')
const SESSION_HEARTBEAT_SECONDS = parsePositiveInt(process.env.INSPECT_SESSION_HEARTBEAT_SECONDS, 30, 10, 300)
const ENABLE_AUTOCLEANUP = parseBooleanFlag(process.env.INSPECT_ENABLE_AUTOCLEANUP, true)
const CLEANUP_TTL_HOURS = parsePositiveInt(process.env.INSPECT_CLEANUP_TTL_HOURS, 24, 1, 168)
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

function parsePositiveInt(value, fallback, min = 1, max = Number.MAX_SAFE_INTEGER) {
  const parsed = Number(value)
  if (!Number.isInteger(parsed) || parsed < min) return fallback
  return Math.min(max, parsed)
}

function parseBooleanFlag(value, fallback) {
  if (typeof value !== 'string') return fallback
  const normalized = value.trim().toLowerCase()
  if (['1', 'true', 'yes', 'on'].includes(normalized)) return true
  if (['0', 'false', 'no', 'off'].includes(normalized)) return false
  return fallback
}

function normalizeTmuxMode(value) {
  const normalized = (value || '').trim().toLowerCase()
  if (normalized === 'off') return 'off'
  if (normalized === 'require') return 'require'
  return 'prefer'
}

function normalizeExecutionMode(value) {
  const normalized = (value || '').trim().toLowerCase()
  return normalized === 'hook_launch' ? 'hook_launch' : 'inline'
}

function computeCleanupAfterIso() {
  return new Date(Date.now() + CLEANUP_TTL_HOURS * 60 * 60 * 1000).toISOString()
}

function normalizeSessionBackend(value) {
  const normalized = (value || '').trim().toLowerCase()
  if (normalized === 'tmux' || normalized === 'direct') return normalized
  return null
}

function normalizeSessionStatus(value) {
  const normalized = (value || '').trim().toLowerCase()
  if (['none', 'starting', 'active', 'exited', 'failed', 'cleaned'].includes(normalized)) return normalized
  return null
}

function normalizeCleanupStatus(value) {
  const normalized = (value || '').trim().toLowerCase()
  if (['pending', 'cleaned', 'failed', 'skipped'].includes(normalized)) return normalized
  return null
}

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

function getImplementStep() {
  if (!IMPLEMENT_COMMAND) return null
  return {
    name: 'implement_patch',
    command: IMPLEMENT_COMMAND,
  }
}

function getRunPassLimit(run) {
  const runScoped = parsePositiveInt(run.loop_max_passes, DEFAULT_MAX_PASSES, 1, 10)
  return ENABLE_MULTIPASS ? runScoped : 1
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

function runCommand(command, options = {}) {
  const extraEnv = options.env ?? {}
  const timeoutMs = Number.isFinite(options.timeoutMs) ? Math.max(1000, Math.floor(options.timeoutMs)) : null
  const cwd = typeof options.cwd === 'string' && options.cwd.trim() ? options.cwd : FRONTEND_ROOT

  return new Promise((resolve) => {
    const child = spawn('zsh', ['-lc', command], {
      cwd,
      env: {
        ...process.env,
        ...extraEnv,
      },
      stdio: ['ignore', 'pipe', 'pipe'],
    })

    let stdout = ''
    let stderr = ''
    let timedOut = false
    let timeoutId = null

    child.stdout.on('data', (chunk) => {
      stdout += chunk.toString()
    })

    child.stderr.on('data', (chunk) => {
      stderr += chunk.toString()
    })

    if (timeoutMs) {
      timeoutId = setTimeout(() => {
        timedOut = true
        child.kill('SIGTERM')
        setTimeout(() => child.kill('SIGKILL'), 5000)
      }, timeoutMs)
    }

    child.on('close', (code) => {
      if (timeoutId) clearTimeout(timeoutId)
      resolve({
        code: typeof code === 'number' ? code : 1,
        stdout,
        stderr,
        timedOut,
      })
    })
  })
}

function hashText(value) {
  return createHash('sha256').update(value, 'utf8').digest('hex')
}

function stableStringify(value) {
  if (Array.isArray(value)) {
    return `[${value.map((entry) => stableStringify(entry)).join(',')}]`
  }
  if (value && typeof value === 'object') {
    const entries = Object.keys(value)
      .sort()
      .map((key) => `${JSON.stringify(key)}:${stableStringify(value[key])}`)
    return `{${entries.join(',')}}`
  }
  return JSON.stringify(value)
}

let githubTokenCache = {
  token: '',
  expiresAtMs: 0,
}

function base64UrlEncode(value) {
  return Buffer.from(value, 'utf8').toString('base64').replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/g, '')
}

function parseRepoFullName(value) {
  const raw = typeof value === 'string' ? value.trim() : ''
  if (!raw) return null
  const parts = raw.split('/')
  if (parts.length !== 2) return null
  const owner = parts[0].trim()
  const repo = parts[1].trim()
  if (!owner || !repo) return null
  if (!/^[A-Za-z0-9_.-]+$/.test(owner) || !/^[A-Za-z0-9_.-]+$/.test(repo)) return null
  return `${owner}/${repo}`
}

function getTaskMetadata(task) {
  if (!task || typeof task !== 'object') return {}
  const metadata = task.metadata_json
  return metadata && typeof metadata === 'object' ? metadata : {}
}

function getSlackResponseUrl(task) {
  const metadata = getTaskMetadata(task)
  const value = typeof metadata.slack_response_url === 'string' ? metadata.slack_response_url.trim() : ''
  return value || null
}

function getTaskRepoAndBase(task, run) {
  const metadata = getTaskMetadata(task)
  const repoFromMeta = parseRepoFullName(metadata.github_repo)
  const repoFromSource = parseRepoFullName(task.source_ref)
  const repo = repoFromMeta || repoFromSource
  const baseFromMeta = typeof metadata.github_base_branch === 'string' && metadata.github_base_branch.trim()
    ? metadata.github_base_branch.trim()
    : null
  const baseBranch = baseFromMeta || (typeof run.base_branch === 'string' && run.base_branch.trim() ? run.base_branch.trim() : 'main')
  return { repo, baseBranch }
}

function buildOneShotAgentPrompt(task, run, repo, baseBranch, workBranch) {
  return [
    '# Objective',
    task.prompt || 'Implement the requested code change.',
    '',
    '# Repo Context',
    `- Repository: ${repo}`,
    `- Base branch: ${baseBranch}`,
    `- Working branch: ${workBranch}`,
    '',
    '# Requirements',
    '- Implement the requested change completely.',
    '- Keep the change focused and minimal.',
    '- Run verification commands and fix failures.',
    '- Leave the repo in a PR-ready state.',
    '',
    '# Verification Commands',
    '- npm run lint',
    '- npx tsc --noEmit',
    '- npm run test:run',
    '- npm run build',
    '',
    '# Output',
    '- Apply changes directly in the working tree.',
    '- Do not open a PR yourself; the harness will open it.',
    '',
    '# Task',
    task.title || `Inspect task #${run.task_id}`,
  ].join('\n')
}

function sanitizeSlackMessage(text) {
  if (!text) return 'No details available.'
  return String(text).replace(/[`\r]/g, '').slice(0, 500)
}

async function postSlackResponse(task, payload) {
  const url = getSlackResponseUrl(task)
  if (!url) return
  try {
    await fetch(url, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
      },
      body: JSON.stringify(payload),
    })
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error)
    console.error('[inspect-runner] Failed to post Slack callback:', message)
  }
}

async function fetchTaskForRun(run) {
  const { data, error } = await supabase
    .from('agent_tasks')
    .select('id, organization_id, source_type, source_ref, title, prompt, metadata_json')
    .eq('id', run.task_id)
    .eq('organization_id', run.organization_id)
    .single()
  if (error || !data) return null
  return data
}

function createGithubAppJwt(appId, privateKeyPem) {
  const now = Math.floor(Date.now() / 1000)
  const header = base64UrlEncode(JSON.stringify({ alg: 'RS256', typ: 'JWT' }))
  const payload = base64UrlEncode(JSON.stringify({
    iat: now - 60,
    exp: now + 540,
    iss: appId,
  }))
  const signingInput = `${header}.${payload}`
  const signer = createSign('RSA-SHA256')
  signer.update(signingInput)
  signer.end()
  const signature = signer.sign(privateKeyPem).toString('base64').replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/g, '')
  return `${signingInput}.${signature}`
}

async function requestGithubAppInstallationToken() {
  const appId = process.env.GITHUB_APP_ID?.trim()
  const privateKey = process.env.GITHUB_APP_PRIVATE_KEY?.replace(/\\n/g, '\n')
  const installationId = process.env.GITHUB_APP_INSTALLATION_ID?.trim()
  if (!appId || !privateKey || !installationId) {
    throw new Error('Missing GitHub App credentials and GITHUB_TOKEN is not configured.')
  }

  const appJwt = createGithubAppJwt(appId, privateKey)
  const response = await fetch(`${GITHUB_API_BASE}/app/installations/${installationId}/access_tokens`, {
    method: 'POST',
    headers: {
      Authorization: `Bearer ${appJwt}`,
      Accept: 'application/vnd.github+json',
      'X-GitHub-Api-Version': '2022-11-28',
      'User-Agent': 'inspect-runner',
    },
  })

  if (!response.ok) {
    const body = await response.text()
    throw new Error(`GitHub App token request failed (${response.status}): ${body}`)
  }

  const json = await response.json()
  const token = typeof json.token === 'string' ? json.token.trim() : ''
  if (!token) {
    throw new Error('GitHub App token response missing token.')
  }
  const expiresAt = Date.parse(typeof json.expires_at === 'string' ? json.expires_at : '')
  githubTokenCache = {
    token,
    expiresAtMs: Number.isFinite(expiresAt) ? expiresAt : Date.now() + 10 * 60 * 1000,
  }
  return token
}

async function getGithubAuthToken() {
  const directToken = process.env.GITHUB_TOKEN?.trim()
  if (directToken) return directToken

  const now = Date.now()
  if (githubTokenCache.token && githubTokenCache.expiresAtMs > now + 60 * 1000) {
    return githubTokenCache.token
  }
  return requestGithubAppInstallationToken()
}

async function openGithubPullRequest(repoFullName, token, input) {
  const response = await fetch(`${GITHUB_API_BASE}/repos/${repoFullName}/pulls`, {
    method: 'POST',
    headers: {
      Authorization: `Bearer ${token}`,
      Accept: 'application/vnd.github+json',
      'Content-Type': 'application/json',
      'X-GitHub-Api-Version': '2022-11-28',
      'User-Agent': 'inspect-runner',
    },
    body: JSON.stringify({
      title: input.title,
      head: input.head,
      base: input.base,
      body: input.body,
      maintainer_can_modify: true,
    }),
  })

  if (!response.ok) {
    const body = await response.text()
    throw new Error(`GitHub PR create failed (${response.status}): ${body}`)
  }

  const json = await response.json()
  return {
    number: Number(json.number),
    url: typeof json.html_url === 'string' ? json.html_url : '',
  }
}

async function writeGitAskPassScript(logDir) {
  const scriptPath = path.join(logDir, 'git-askpass.sh')
  const script = [
    '#!/bin/sh',
    'case "$1" in',
    '  *Username*) echo "x-access-token" ;;',
    '  *Password*) echo "$GITHUB_TOKEN_FOR_ASKPASS" ;;',
    '  *) echo "" ;;',
    'esac',
    '',
  ].join('\n')
  await fs.writeFile(scriptPath, script, { mode: 0o700 })
  return scriptPath
}

function tryParseJson(text) {
  if (!text) return null
  const trimmed = text.trim()
  if (!trimmed) return null
  try {
    return JSON.parse(trimmed)
  } catch {
    // Fall through and try line-wise parse for noisy commands.
  }

  const lines = trimmed.split('\n').map((line) => line.trim()).filter(Boolean)
  for (let index = lines.length - 1; index >= 0; index -= 1) {
    try {
      return JSON.parse(lines[index])
    } catch {
      // Keep scanning.
    }
  }
  return null
}

function normalizeFinding(entry, index) {
  const raw = entry && typeof entry === 'object' ? entry : {}
  const severityRaw = typeof raw.severity === 'string' ? raw.severity.trim().toLowerCase() : 'medium'
  const categoryRaw = typeof raw.category === 'string' ? raw.category.trim().toLowerCase() : 'bug'

  const severity = ['critical', 'high', 'medium', 'low'].includes(severityRaw) ? severityRaw : 'medium'
  const category = ['bug', 'security', 'perf', 'maintainability', 'test_gap', 'style'].includes(categoryRaw)
    ? categoryRaw
    : 'bug'
  const file = typeof raw.file === 'string' ? raw.file.trim() : ''
  const line = Number.isInteger(raw.line) && raw.line > 0 ? raw.line : null
  const message = typeof raw.message === 'string' && raw.message.trim() ? raw.message.trim() : 'Unspecified finding.'
  const fixHint = typeof raw.fix_hint === 'string' ? raw.fix_hint.trim() : ''
  const confidence = typeof raw.confidence === 'number' && Number.isFinite(raw.confidence)
    ? Math.max(0, Math.min(1, raw.confidence))
    : 0.5

  return {
    id: typeof raw.id === 'string' && raw.id.trim() ? raw.id.trim() : `finding-${index + 1}`,
    severity,
    category,
    file,
    line,
    message,
    fix_hint: fixHint,
    confidence,
  }
}

function normalizeFreshEyesReport(candidate) {
  if (!candidate || typeof candidate !== 'object') {
    return {
      ok: false,
      error: 'fresh-eyes output must be a JSON object.',
    }
  }

  const rawFindings = Array.isArray(candidate.findings) ? candidate.findings : []
  const findings = rawFindings.slice(0, FINDINGS_MAX).map((entry, index) => normalizeFinding(entry, index))
  const summary = typeof candidate.summary === 'string' && candidate.summary.trim()
    ? candidate.summary.trim()
    : findings.length === 0
      ? 'No findings.'
      : `${findings.length} finding(s) reported.`

  return {
    ok: true,
    report: {
      schema_version: 'inspect-fresh-eyes-v1',
      summary,
      finding_count: findings.length,
      findings,
    },
  }
}

async function readFreshEyesOutput(outputPath, stdout) {
  try {
    const fileContents = await fs.readFile(outputPath, 'utf8')
    if (fileContents.trim()) {
      return fileContents
    }
  } catch {
    // Falls back to stdout.
  }
  return stdout
}

async function writeJsonArtifact(logDir, fileName, value) {
  const filePath = path.join(logDir, fileName)
  await fs.writeFile(filePath, `${JSON.stringify(value, null, 2)}\n`, 'utf8')
  return filePath
}

function findingsFingerprint(report) {
  return hashText(stableStringify(report.findings))
}

function isPathInside(baseDir, candidatePath) {
  const relative = path.relative(baseDir, candidatePath)
  return relative === '' || (!relative.startsWith('..') && !path.isAbsolute(relative))
}

function getRunWorktreePath(run) {
  if (typeof run.worktree_path === 'string' && run.worktree_path.trim()) {
    return path.resolve(run.worktree_path)
  }
  return path.join(WORKTREE_ROOT, `run-${run.id}-attempt-${run.attempt}`)
}

function getRunBaseRef(run) {
  if (typeof WORKTREE_BASE_REF === 'string' && WORKTREE_BASE_REF.trim()) {
    return WORKTREE_BASE_REF.trim()
  }
  if (typeof run.base_branch === 'string' && run.base_branch.trim()) {
    return run.base_branch.trim()
  }
  return 'main'
}

async function ensureWorktreeRoot() {
  await fs.mkdir(WORKTREE_ROOT, { recursive: true })
}

async function cleanupWorktreePath(worktreePath) {
  if (!worktreePath || !isPathInside(WORKTREE_ROOT, worktreePath)) {
    throw new Error(`Refusing to cleanup worktree outside root: ${worktreePath}`)
  }

  const removeCommand = `git -C ${JSON.stringify(REPO_ROOT)} worktree remove --force ${JSON.stringify(worktreePath)}`
  const removeResult = await runCommand(removeCommand, { cwd: REPO_ROOT })

  if (removeResult.code !== 0) {
    await fs.rm(worktreePath, { recursive: true, force: true })
  }
}

async function provisionRunWorktree(run) {
  const worktreePath = getRunWorktreePath(run)
  const baseRef = getRunBaseRef(run)
  const workBranch = typeof run.work_branch === 'string' && run.work_branch.trim()
    ? run.work_branch.trim()
    : `inspect/run-${run.id}-attempt-${run.attempt}-${Date.now()}`

  await ensureWorktreeRoot()
  if (!isPathInside(WORKTREE_ROOT, worktreePath)) {
    return {
      ok: false,
      error: `Worktree path is outside INSPECT_WORKTREE_ROOT: ${worktreePath}`,
    }
  }

  const cleanupResult = await runCommand(
    `git -C ${JSON.stringify(REPO_ROOT)} worktree remove --force ${JSON.stringify(worktreePath)}`,
    { cwd: REPO_ROOT },
  )

  if (cleanupResult.code !== 0) {
    await fs.rm(worktreePath, { recursive: true, force: true })
  }

  await fs.mkdir(path.dirname(worktreePath), { recursive: true })
  const addCommand = `git -C ${JSON.stringify(REPO_ROOT)} worktree add -B ${JSON.stringify(workBranch)} ${JSON.stringify(worktreePath)} ${JSON.stringify(baseRef)}`
  const addResult = await runCommand(addCommand, { cwd: REPO_ROOT })
  if (addResult.code !== 0) {
    return {
      ok: false,
      error: `Failed to create worktree: ${addResult.stderr || addResult.stdout || 'unknown error'}`,
      commandResult: addResult,
    }
  }

  return {
    ok: true,
    worktreePath,
    baseRef,
    workBranch,
  }
}

async function readHookOutput(outputPath, stdout) {
  if (!outputPath) return stdout
  return readFreshEyesOutput(outputPath, stdout)
}

async function computeDiffFingerprint(cwd) {
  const result = await runCommand('git diff --no-ext-diff --minimal', { cwd: cwd || FRONTEND_ROOT })
  const diffText = `${result.stdout}\n${result.stderr}`
  return hashText(diffText)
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

async function upsertRunStep(row) {
  let response = await supabase
    .from('agent_run_steps')
    .upsert(row, { onConflict: 'run_id,pass_index,step_name' })

  if (!response.error) {
    return
  }

  const message = String(response.error.message ?? '')
  if (!message.includes('pass_index') && !message.includes('run_id,pass_index,step_name')) {
    throw new Error('Failed to upsert run step row')
  }

  const fallbackRow = { ...row }
  delete fallbackRow.pass_index
  response = await supabase
    .from('agent_run_steps')
    .upsert(fallbackRow, { onConflict: 'run_id,step_name' })

  if (response.error) {
    throw new Error('Failed to upsert run step row')
  }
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
    .select('id, task_id, organization_id, status, attempt, max_attempts, timeout_at, lease_owner, loop_max_passes, allow_auto_pr, base_branch, work_branch, execution_mode, worktree_path, worktree_base_ref, session_backend, session_id, session_status, last_heartbeat_at, cleanup_after, cleanup_status, runtime_metadata_json')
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

function buildTerminalRuntimePatch(run, options = {}, defaults = {}) {
  const hasSession = typeof run.session_status === 'string' && run.session_status !== 'none'
  const defaultSession = defaults.sessionStatus || (hasSession ? 'exited' : 'none')
  const sessionStatus = normalizeSessionStatus(options.sessionStatus) || defaultSession
  const cleanupStatus = normalizeCleanupStatus(options.cleanupStatus)
    || (ENABLE_AUTOCLEANUP ? 'pending' : 'skipped')
  const cleanupAfter = cleanupStatus === 'skipped'
    ? null
    : (options.cleanupAfter ?? (ENABLE_AUTOCLEANUP ? computeCleanupAfterIso() : null))

  const patch = {
    session_status: sessionStatus,
    cleanup_status: cleanupStatus,
    cleanup_after: cleanupAfter,
    last_heartbeat_at: options.lastHeartbeatAt || nowIso(),
  }

  if (normalizeSessionBackend(options.sessionBackend)) {
    patch.session_backend = normalizeSessionBackend(options.sessionBackend)
  }
  if (typeof options.sessionId === 'string') {
    patch.session_id = options.sessionId || null
  }
  if (options.runtimeMetadata && typeof options.runtimeMetadata === 'object') {
    patch.runtime_metadata_json = options.runtimeMetadata
  }

  return patch
}

async function markRunFailed(run, failureReason, options = {}) {
  const endedAt = nowIso()
  const retryable = Boolean(options.retryable) && run.attempt < run.max_attempts
  const status = retryable ? 'failed_retryable' : 'failed_terminal'
  const runtimePatch = buildTerminalRuntimePatch(run, options, { sessionStatus: 'failed' })

  await supabase
    .from('agent_runs')
    .update({
      status,
      ended_at: endedAt,
      failure_reason: failureReason,
      lease_owner: null,
      lease_expires_at: null,
      pass_count: options.passCount ?? null,
      convergence_status: options.convergenceStatus ?? 'blocked',
      latest_findings_count: options.latestFindingsCount ?? 0,
      findings_fingerprint: options.findingsFingerprint ?? null,
      diff_fingerprint: options.diffFingerprint ?? null,
      pr_eligibility_status: 'blocked',
      pr_gate_failure_reason: options.prGateFailureReason ?? failureReason,
      ...runtimePatch,
    })
    .eq('id', run.id)

  await updateTaskStatus(run.task_id, 'failed')

  await appendAuditEvent(run, 'run.failed', {
    failure_reason: failureReason,
    retry_class: options.retryClass || null,
    retryable,
    runner_id: RUNNER_ID,
    pass_count: options.passCount ?? null,
    convergence_status: options.convergenceStatus ?? null,
    latest_findings_count: options.latestFindingsCount ?? null,
    findings_fingerprint: options.findingsFingerprint ?? null,
    diff_fingerprint: options.diffFingerprint ?? null,
    pr_gate_failure_reason: options.prGateFailureReason ?? null,
    session_status: runtimePatch.session_status,
    cleanup_status: runtimePatch.cleanup_status,
    cleanup_after: runtimePatch.cleanup_after,
  })
}

async function markRunCompleted(run, options = {}) {
  const endedAt = nowIso()
  const runtimePatch = buildTerminalRuntimePatch(run, options, { sessionStatus: 'exited' })
  const completionPatch = {
    status: 'completed',
    ended_at: endedAt,
    lease_owner: null,
    lease_expires_at: null,
    pass_count: options.passCount ?? null,
    convergence_status: 'converged',
    latest_findings_count: 0,
    findings_fingerprint: options.findingsFingerprint ?? null,
    diff_fingerprint: options.diffFingerprint ?? null,
    pr_eligibility_status: 'eligible',
    pr_gate_failure_reason: null,
    ...runtimePatch,
  }

  if (typeof options.prNumber === 'number' && Number.isInteger(options.prNumber) && options.prNumber > 0) {
    completionPatch.pr_number = options.prNumber
  }
  if (typeof options.prUrl === 'string' && options.prUrl.trim()) {
    completionPatch.pr_url = options.prUrl.trim()
  }
  if (typeof options.commitSha === 'string' && options.commitSha.trim()) {
    completionPatch.commit_sha = options.commitSha.trim()
  }
  if (typeof options.workBranch === 'string' && options.workBranch.trim()) {
    completionPatch.work_branch = options.workBranch.trim()
  }

  await supabase
    .from('agent_runs')
    .update(completionPatch)
    .eq('id', run.id)

  await updateTaskStatus(run.task_id, 'completed')

  await appendAuditEvent(run, 'run.completed', {
    runner_id: RUNNER_ID,
    pass_count: options.passCount ?? null,
    findings_fingerprint: options.findingsFingerprint ?? null,
    diff_fingerprint: options.diffFingerprint ?? null,
    pr_number: options.prNumber ?? null,
    pr_url: options.prUrl ?? null,
    commit_sha: options.commitSha ?? null,
    work_branch: options.workBranch ?? null,
    session_status: runtimePatch.session_status,
    cleanup_status: runtimePatch.cleanup_status,
    cleanup_after: runtimePatch.cleanup_after,
  })
}

async function markRunTimedOut(run, reason, options = {}) {
  const endedAt = nowIso()
  const runtimePatch = buildTerminalRuntimePatch(run, options, { sessionStatus: 'exited' })

  await supabase
    .from('agent_runs')
    .update({
      status: 'timed_out',
      ended_at: endedAt,
      failure_reason: reason,
      lease_owner: null,
      lease_expires_at: null,
      pass_count: options.passCount ?? null,
      convergence_status: options.convergenceStatus ?? 'timed_out',
      latest_findings_count: options.latestFindingsCount ?? 0,
      findings_fingerprint: options.findingsFingerprint ?? null,
      diff_fingerprint: options.diffFingerprint ?? null,
      pr_eligibility_status: 'blocked',
      pr_gate_failure_reason: reason,
      ...runtimePatch,
    })
    .eq('id', run.id)

  await updateTaskStatus(run.task_id, 'timed_out')

  await appendAuditEvent(run, 'run.timed_out', {
    failure_reason: reason,
    runner_id: RUNNER_ID,
    pass_count: options.passCount ?? null,
    session_status: runtimePatch.session_status,
    cleanup_status: runtimePatch.cleanup_status,
    cleanup_after: runtimePatch.cleanup_after,
  })
}

async function claimNextRun() {
  let query = supabase
    .from('agent_runs')
    .select('id, task_id, organization_id, status, base_branch, work_branch, timeout_at, attempt, max_attempts, loop_max_passes, allow_auto_pr, execution_mode, worktree_path, worktree_base_ref, session_backend, session_id, session_status, cleanup_status, runtime_metadata_json')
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
        convergence_status: 'in_progress',
        pr_eligibility_status: 'unknown',
        session_status: normalizeSessionStatus(candidate.session_status) || 'none',
      })
      .eq('id', candidate.id)
      .eq('status', 'queued')
      .select('id, task_id, organization_id, status, base_branch, work_branch, timeout_at, attempt, max_attempts, loop_max_passes, allow_auto_pr, execution_mode, worktree_path, worktree_base_ref, session_backend, session_id, session_status, cleanup_status, runtime_metadata_json')
      .single()

    if (leaseError || !leased) continue

    const { data: running, error: runningError } = await supabase
      .from('agent_runs')
      .update({
        status: 'running',
        started_at: nowIso(),
        lease_owner: RUNNER_ID,
        lease_expires_at: leaseExpiryIso(),
        pass_count: 0,
        latest_findings_count: 0,
        findings_fingerprint: null,
        diff_fingerprint: null,
        pr_gate_failure_reason: null,
        cleanup_status: normalizeCleanupStatus(leased.cleanup_status) || 'pending',
      })
      .eq('id', leased.id)
      .eq('status', 'leasing')
      .eq('lease_owner', RUNNER_ID)
      .select('id, task_id, organization_id, status, base_branch, work_branch, timeout_at, attempt, max_attempts, loop_max_passes, allow_auto_pr, execution_mode, worktree_path, worktree_base_ref, session_backend, session_id, session_status, cleanup_status, runtime_metadata_json')
      .single()

    if (runningError || !running) continue

    await updateTaskStatus(running.task_id, 'running')
    return running
  }

  return null
}

function buildStepLogPayload(step, result) {
  return [`# ${step.command}`, '', '## STDOUT', result.stdout, '', '## STDERR', result.stderr].join('\n')
}

function getFreshEyesOutputPath(logDir, passIndex) {
  return path.join(logDir, `fresh_eyes_output_pass_${passIndex}.json`)
}

async function runStep(run, step, passIndex, logDir, extraEnv = {}, options = {}) {
  const startedAt = nowIso()
  await upsertRunStep({
    organization_id: run.organization_id,
    run_id: run.id,
    step_name: step.name,
    status: 'running',
    started_at: startedAt,
    attempt: run.attempt,
    retry_class: 'none',
    started_by_runner_id: RUNNER_ID,
    pass_index: passIndex,
  })

  await appendAuditEvent(run, 'pass.step.started', {
    pass_index: passIndex,
    step_name: step.name,
    command: step.command,
    attempt: run.attempt,
    runner_id: RUNNER_ID,
  })

  const result = await runCommand(step.command, {
    env: extraEnv,
    cwd: options.cwd || FRONTEND_ROOT,
  })
  const logPath = path.join(logDir, `pass-${passIndex}-${step.name}.log`)
  const logPayload = buildStepLogPayload(step, result)
  await fs.writeFile(logPath, logPayload, 'utf8')
  const stepStatus = result.code === 0 ? 'passed' : 'failed'

  await upsertRunStep({
    organization_id: run.organization_id,
    run_id: run.id,
    step_name: step.name,
    status: stepStatus,
    started_at: startedAt,
    ended_at: nowIso(),
    summary: result.code === 0 ? 'Step passed' : `Step failed with exit code ${result.code}`,
    raw_log_path: logPath,
    metadata_json: {
      exit_code: result.code,
      command: step.command,
      pass_index: passIndex,
    },
    attempt: run.attempt,
    retry_class: 'none',
    started_by_runner_id: RUNNER_ID,
    pass_index: passIndex,
  })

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
      pass_index: passIndex,
    },
  })

  await appendAuditEvent(run, 'pass.step.completed', {
    pass_index: passIndex,
    step_name: step.name,
    status: stepStatus,
    exit_code: result.code,
    log_path: logPath,
    runner_id: RUNNER_ID,
  })

  return {
    ok: result.code === 0,
    result,
    logPath,
    stepStatus,
  }
}

async function runFreshEyesStep(run, passIndex, logDir, options = {}) {
  if (!ENABLE_FRESH_EYES) {
    return {
      ok: true,
      report: {
        schema_version: 'inspect-fresh-eyes-v1',
        summary: 'Fresh-eyes disabled by configuration.',
        finding_count: 0,
        findings: [],
      },
      artifactPath: null,
      findingsFingerprint: hashText('[]'),
    }
  }

  if (!FRESH_EYES_COMMAND) {
    return {
      ok: false,
      error: 'INSPECT_FRESH_EYES_COMMAND is required when INSPECT_ENABLE_FRESH_EYES=1.',
      retryClass: 'deterministic',
    }
  }

  const outputPath = getFreshEyesOutputPath(logDir, passIndex)
  const step = {
    name: 'fresh_eyes',
    command: FRESH_EYES_COMMAND,
  }

  const stepRun = await runStep(run, step, passIndex, logDir, {
    INSPECT_RUN_ID: String(run.id),
    INSPECT_TASK_ID: String(run.task_id),
    INSPECT_PASS_INDEX: String(passIndex),
    INSPECT_FRESH_EYES_OUTPUT_PATH: outputPath,
  }, {
    cwd: options.cwd || FRONTEND_ROOT,
  })

  if (!stepRun.ok) {
    return {
      ok: false,
      error: `fresh-eyes command failed with exit code ${stepRun.result.code}.`,
      retryClass: classifyFailure(stepRun.result).retryClass,
    }
  }

  const rawOutput = await readFreshEyesOutput(outputPath, stepRun.result.stdout)
  const parsed = tryParseJson(rawOutput)
  const normalized = normalizeFreshEyesReport(parsed)
  if (!normalized.ok) {
    return {
      ok: false,
      error: `fresh-eyes output contract invalid: ${normalized.error}`,
      retryClass: 'deterministic',
    }
  }

  const report = normalized.report
  const reportPath = await writeJsonArtifact(logDir, `fresh_eyes_findings_pass_${passIndex}.json`, report)
  const fingerprint = findingsFingerprint(report)

  await appendAuditEvent(run, 'fresh_eyes.completed', {
    pass_index: passIndex,
    findings_count: report.finding_count,
    findings_fingerprint: fingerprint,
    findings_path: reportPath,
    summary: report.summary,
    profile: FRESH_EYES_PROFILE,
  })

  return {
    ok: true,
    report,
    artifactPath: reportPath,
    findingsFingerprint: fingerprint,
  }
}

async function executeChatopsRun(run, task) {
  const passIndex = 1
  const logDir = await ensureLogDir(run.id)
  const workspacePath = path.join(WORKSPACE_ROOT, `run-${run.id}-attempt-${run.attempt}-${Date.now()}`)
  let askPassPath = null

  const failAndNotify = async (reason, options = {}) => {
    await markRunFailed(run, reason, {
      retryable: false,
      retryClass: options.retryClass ?? 'deterministic',
      passCount: passIndex,
      convergenceStatus: 'step_failed',
      prGateFailureReason: reason,
      cleanupStatus: 'skipped',
      ...options,
    })
    await postSlackResponse(task, {
      response_type: 'ephemeral',
      text: `AutoPR failed for run #${run.id}: ${sanitizeSlackMessage(reason)}`,
    })
  }

  const repoInfo = getTaskRepoAndBase(task, run)
  if (!repoInfo.repo) {
    await failAndNotify('Missing github_repo in task metadata (expected owner/repo).')
    return
  }
  if (!AGENT_COMMAND) {
    await failAndNotify('INSPECT_AGENT_COMMAND is not configured.')
    return
  }

  const runUrlBase = process.env.INSPECT_APP_BASE_URL?.trim() || ''
  const runUrl = runUrlBase ? `${runUrlBase.replace(/\/$/, '')}/dashboard/inspect/runs/${run.id}` : null
  const workBranch = typeof run.work_branch === 'string' && run.work_branch.trim()
    ? run.work_branch.trim()
    : `inspect/task-${run.task_id}-run-${run.id}`

  let githubToken = ''
  try {
    githubToken = await getGithubAuthToken()
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error)
    await failAndNotify(`GitHub authentication failed: ${message}`, { retryClass: 'infrastructure' })
    return
  }

  await fs.mkdir(WORKSPACE_ROOT, { recursive: true })
  askPassPath = await writeGitAskPassScript(logDir)
  const gitEnv = {
    GIT_ASKPASS: askPassPath,
    GIT_TERMINAL_PROMPT: '0',
    GITHUB_TOKEN_FOR_ASKPASS: githubToken,
  }

  await supabase
    .from('agent_runs')
    .update({
      status: 'verifying',
      lease_owner: RUNNER_ID,
      lease_expires_at: leaseExpiryIso(),
      execution_mode: 'inline',
      pass_count: 0,
      latest_findings_count: 0,
      findings_fingerprint: null,
      diff_fingerprint: null,
      convergence_status: 'in_progress',
      work_branch: workBranch,
      worktree_path: null,
      worktree_base_ref: null,
      session_status: 'active',
      session_backend: 'direct',
      session_id: `inline-${run.id}`,
      launched_at: nowIso(),
      last_heartbeat_at: nowIso(),
      cleanup_status: 'skipped',
      runtime_metadata_json: {
        source: 'chatops',
        github_repo: repoInfo.repo,
        github_base_branch: repoInfo.baseBranch,
        workspace_path: workspacePath,
      },
    })
    .eq('id', run.id)

  await appendAuditEvent(run, 'chatops.started', {
    repo: repoInfo.repo,
    base_branch: repoInfo.baseBranch,
    work_branch: workBranch,
    workspace_path: workspacePath,
    runner_id: RUNNER_ID,
  })

  try {
    const cloneStep = await runStep(run, {
      name: 'clone_repo',
      command: `git clone --depth 1 --branch ${JSON.stringify(repoInfo.baseBranch)} ${JSON.stringify(`https://github.com/${repoInfo.repo}.git`)} ${JSON.stringify(workspacePath)}`,
    }, passIndex, logDir, gitEnv)
    if (!cloneStep.ok) {
      await failAndNotify(`Failed cloning repository ${repoInfo.repo}.`, { retryClass: 'infrastructure' })
      return
    }

    const branchStep = await runStep(run, {
      name: 'create_branch',
      command: `git -C ${JSON.stringify(workspacePath)} checkout -B ${JSON.stringify(workBranch)}`,
    }, passIndex, logDir)
    if (!branchStep.ok) {
      await failAndNotify(`Failed creating branch ${workBranch}.`)
      return
    }

    const gitConfigStep = await runStep(run, {
      name: 'git_config',
      command: `git -C ${JSON.stringify(workspacePath)} config user.name ${JSON.stringify(GIT_USER_NAME)} && git -C ${JSON.stringify(workspacePath)} config user.email ${JSON.stringify(GIT_USER_EMAIL)}`,
    }, passIndex, logDir)
    if (!gitConfigStep.ok) {
      await failAndNotify('Failed configuring git author.')
      return
    }

    const promptPath = path.join(workspacePath, 'INSPECT_TASK_PROMPT.md')
    const promptText = buildOneShotAgentPrompt(task, run, repoInfo.repo, repoInfo.baseBranch, workBranch)
    await fs.writeFile(promptPath, `${promptText}\n`, 'utf8')

    const implementStep = await runStep(run, {
      name: 'agent_implement',
      command: AGENT_COMMAND,
    }, passIndex, logDir, {
      INSPECT_RUN_ID: String(run.id),
      INSPECT_TASK_ID: String(run.task_id),
      INSPECT_TASK_TITLE: task.title || '',
      INSPECT_TASK_PROMPT: task.prompt || '',
      INSPECT_TASK_PROMPT_FILE: promptPath,
      INSPECT_GITHUB_REPO: repoInfo.repo,
      INSPECT_BASE_BRANCH: repoInfo.baseBranch,
      INSPECT_WORK_BRANCH: workBranch,
      INSPECT_WORKSPACE_PATH: workspacePath,
    }, {
      cwd: workspacePath,
    })
    if (!implementStep.ok) {
      await failAndNotify('Agent implementation command failed.')
      return
    }

    const checks = getVerificationSteps()
    for (const checkStep of checks) {
      const result = await runStep(run, checkStep, passIndex, logDir, {}, { cwd: workspacePath })
      if (!result.ok) {
        await failAndNotify(`Verification failed at step '${checkStep.name}'.`)
        return
      }
    }

    const statusResult = await runCommand('git status --porcelain', { cwd: workspacePath })
    if (statusResult.code !== 0) {
      await failAndNotify('Failed checking git status after implementation.', { retryClass: 'infrastructure' })
      return
    }
    if (!statusResult.stdout.trim()) {
      await failAndNotify('No code changes were produced by the agent.')
      return
    }

    const commitMessage = `feat(inspect): ${task.title || `task-${run.task_id}`} (run ${run.id})`
    const commitStep = await runStep(run, {
      name: 'git_commit',
      command: `git add -A && git commit -m ${JSON.stringify(commitMessage)}`,
    }, passIndex, logDir, {}, { cwd: workspacePath })
    if (!commitStep.ok) {
      await failAndNotify('Failed creating git commit.')
      return
    }

    const pushStep = await runStep(run, {
      name: 'git_push',
      command: `git push -u origin ${JSON.stringify(workBranch)}`,
    }, passIndex, logDir, gitEnv, { cwd: workspacePath })
    if (!pushStep.ok) {
      await failAndNotify('Failed pushing branch to origin.')
      return
    }

    const shaResult = await runCommand('git rev-parse HEAD', { cwd: workspacePath })
    const commitSha = shaResult.code === 0 ? shaResult.stdout.trim() : null

    let pr
    try {
      pr = await openGithubPullRequest(repoInfo.repo, githubToken, {
        title: task.title || `Inspect run ${run.id}`,
        head: workBranch,
        base: repoInfo.baseBranch,
        body: [
          `Automated by Inspect run #${run.id}.`,
          '',
          `Task: ${task.prompt || ''}`,
          runUrl ? `Run details: ${runUrl}` : '',
          '',
          'Verification checks executed:',
          '- npm run lint',
          '- npx tsc --noEmit',
          '- npm run test:run',
          '- npm run build',
        ].filter(Boolean).join('\n'),
      })
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error)
      await failAndNotify(`Failed opening GitHub PR: ${message}`, { retryClass: 'infrastructure' })
      return
    }

    await supabase
      .from('agent_runs')
      .update({
        status: 'pr_open',
        pr_number: pr.number,
        pr_url: pr.url,
        commit_sha: commitSha,
        work_branch: workBranch,
      })
      .eq('id', run.id)

    await markRunCompleted(run, {
      passCount: passIndex,
      prNumber: pr.number,
      prUrl: pr.url,
      commitSha,
      workBranch,
      findingsFingerprint: hashText('[]'),
      diffFingerprint: hashText(''),
      cleanupStatus: 'skipped',
    })

    await appendAuditEvent(run, 'chatops.pr_opened', {
      repo: repoInfo.repo,
      base_branch: repoInfo.baseBranch,
      work_branch: workBranch,
      pr_number: pr.number,
      pr_url: pr.url,
      commit_sha: commitSha,
    })

    await postSlackResponse(task, {
      response_type: 'in_channel',
      text: `AutoPR complete for run #${run.id}. PR: ${pr.url}`,
    })
  } finally {
    try {
      if (workspacePath) {
        await fs.rm(workspacePath, { recursive: true, force: true })
      }
    } catch {
      // Best effort cleanup.
    }
    try {
      if (askPassPath) {
        await fs.rm(askPassPath, { force: true })
      }
    } catch {
      // Best effort cleanup.
    }
  }
}

async function reapExpiredLeases() {
  let query = supabase
    .from('agent_runs')
    .select('id, task_id, organization_id, status, attempt, max_attempts, lease_expires_at, pass_count, session_status, cleanup_status')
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
      passCount: run.pass_count ?? 0,
      convergenceStatus: 'lease_expired',
      prGateFailureReason: 'Run lease expired before completion.',
    })
  }
}

async function reapTimedOutRuns() {
  let query = supabase
    .from('agent_runs')
    .select('id, task_id, organization_id, status, attempt, max_attempts, timeout_at, pass_count, session_status, cleanup_status')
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
    await markRunTimedOut(run, 'Run exceeded timeout_at.', {
      passCount: run.pass_count ?? 0,
    })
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

function normalizeHookLaunchReport(candidate, fallbackWorktreePath, fallbackBaseRef) {
  if (!candidate || typeof candidate !== 'object') {
    return {
      ok: false,
      error: 'Hook output must be a JSON object.',
    }
  }

  if (candidate.ok === false) {
    return {
      ok: false,
      error: typeof candidate.error === 'string' && candidate.error.trim()
        ? candidate.error.trim()
        : 'Hook reported failure.',
    }
  }

  const worktreePath = typeof candidate.worktree_path === 'string' && candidate.worktree_path.trim()
    ? path.resolve(candidate.worktree_path.trim())
    : fallbackWorktreePath
  const worktreeBaseRef = typeof candidate.worktree_base_ref === 'string' && candidate.worktree_base_ref.trim()
    ? candidate.worktree_base_ref.trim()
    : fallbackBaseRef
  const sessionBackend = normalizeSessionBackend(candidate.session_backend)
    || (TMUX_MODE === 'off' ? 'direct' : 'tmux')
  const sessionId = typeof candidate.session_id === 'string' && candidate.session_id.trim()
    ? candidate.session_id.trim()
    : null
  const sessionStatus = normalizeSessionStatus(candidate.session_status) || 'active'
  const runtimeMetadata = candidate.metadata && typeof candidate.metadata === 'object'
    ? candidate.metadata
    : {}

  return {
    ok: true,
    report: {
      worktreePath,
      worktreeBaseRef,
      sessionBackend,
      sessionId,
      sessionStatus,
      runtimeMetadata,
    },
  }
}

async function launchAutonomousSession(run, logDir) {
  if (!ENABLE_HOOKS) {
    return {
      ok: false,
      error: 'INSPECT_ENABLE_HOOKS is disabled.',
    }
  }

  if (!HOOK_ON_RUN_STARTED) {
    return {
      ok: false,
      error: 'INSPECT_HOOK_ON_RUN_STARTED is required for execution_mode=hook_launch.',
    }
  }

  const worktreeResult = await provisionRunWorktree(run)
  if (!worktreeResult.ok) {
    return {
      ok: false,
      error: worktreeResult.error,
      retryClass: 'deterministic',
    }
  }

  await supabase
    .from('agent_runs')
    .update({
      execution_mode: 'hook_launch',
      work_branch: worktreeResult.workBranch,
      worktree_path: worktreeResult.worktreePath,
      worktree_base_ref: worktreeResult.baseRef,
      session_status: 'starting',
      cleanup_status: ENABLE_AUTOCLEANUP ? 'pending' : 'skipped',
      runtime_metadata_json: {
        tmux_mode: TMUX_MODE,
      },
    })
    .eq('id', run.id)

  await appendAuditEvent(run, 'run.launch_requested', {
    runner_id: RUNNER_ID,
    worktree_path: worktreeResult.worktreePath,
    worktree_base_ref: worktreeResult.baseRef,
    tmux_mode: TMUX_MODE,
  })

  const hookOutputPath = path.join(logDir, 'hook_run_started_output.json')
  const hookLogPath = path.join(logDir, 'hook_run_started.log')
  await appendAuditEvent(run, 'run.launch_started', {
    runner_id: RUNNER_ID,
    command: HOOK_ON_RUN_STARTED,
    timeout_seconds: HOOK_TIMEOUT_SECONDS,
  })

  const hookResult = await runCommand(HOOK_ON_RUN_STARTED, {
    cwd: worktreeResult.worktreePath,
    timeoutMs: HOOK_TIMEOUT_SECONDS * 1000,
    env: {
      INSPECT_RUN_ID: String(run.id),
      INSPECT_TASK_ID: String(run.task_id),
      INSPECT_ORG_ID: String(run.organization_id),
      INSPECT_RUNNER_ID: RUNNER_ID,
      INSPECT_WORKTREE_ROOT: WORKTREE_ROOT,
      INSPECT_WORKTREE_PATH: worktreeResult.worktreePath,
      INSPECT_WORKTREE_BASE_REF: worktreeResult.baseRef,
      INSPECT_WORK_BRANCH: worktreeResult.workBranch,
      INSPECT_BASE_BRANCH: run.base_branch,
      INSPECT_TMUX_MODE: TMUX_MODE,
      INSPECT_HOOK_OUTPUT_PATH: hookOutputPath,
    },
  })

  const hookLogPayload = [
    `# ${HOOK_ON_RUN_STARTED}`,
    '',
    `timed_out=${String(Boolean(hookResult.timedOut))}`,
    `exit_code=${String(hookResult.code)}`,
    '',
    '## STDOUT',
    hookResult.stdout,
    '',
    '## STDERR',
    hookResult.stderr,
  ].join('\n')
  await fs.writeFile(hookLogPath, hookLogPayload, 'utf8')

  await supabase.from('agent_artifacts').insert({
    organization_id: run.organization_id,
    run_id: run.id,
    artifact_type: 'log',
    storage_path: hookLogPath,
    content_type: 'text/plain',
    size_bytes: Buffer.byteLength(hookLogPayload, 'utf8'),
    metadata_json: {
      event_type: 'run.launch_started',
      command: HOOK_ON_RUN_STARTED,
      timed_out: Boolean(hookResult.timedOut),
      exit_code: hookResult.code,
    },
  })

  if (hookResult.timedOut) {
    return {
      ok: false,
      error: `Launch hook timed out after ${HOOK_TIMEOUT_SECONDS}s.`,
      retryClass: 'infrastructure',
      sessionStatus: 'failed',
      worktreePath: worktreeResult.worktreePath,
      baseRef: worktreeResult.baseRef,
    }
  }

  if (hookResult.code !== 0) {
    return {
      ok: false,
      error: `Launch hook exited with code ${hookResult.code}.`,
      retryClass: 'deterministic',
      sessionStatus: 'failed',
      worktreePath: worktreeResult.worktreePath,
      baseRef: worktreeResult.baseRef,
    }
  }

  const rawHookOutput = await readHookOutput(hookOutputPath, hookResult.stdout)
  const hookOutput = tryParseJson(rawHookOutput)
  const normalized = normalizeHookLaunchReport(hookOutput, worktreeResult.worktreePath, worktreeResult.baseRef)
  if (!normalized.ok) {
    return {
      ok: false,
      error: `Launch hook contract invalid: ${normalized.error}`,
      retryClass: 'deterministic',
      sessionStatus: 'failed',
      worktreePath: worktreeResult.worktreePath,
      baseRef: worktreeResult.baseRef,
    }
  }

  const launchReport = normalized.report
  if (!isPathInside(WORKTREE_ROOT, launchReport.worktreePath)) {
    return {
      ok: false,
      error: `Launch hook returned worktree outside INSPECT_WORKTREE_ROOT: ${launchReport.worktreePath}`,
      retryClass: 'deterministic',
      sessionStatus: 'failed',
      worktreePath: worktreeResult.worktreePath,
      baseRef: worktreeResult.baseRef,
    }
  }
  if (TMUX_MODE === 'require' && launchReport.sessionBackend !== 'tmux') {
    return {
      ok: false,
      error: 'tmux is required but launch hook did not provide a tmux session.',
      retryClass: 'deterministic',
      sessionStatus: 'failed',
      worktreePath: worktreeResult.worktreePath,
      baseRef: worktreeResult.baseRef,
    }
  }

  const launchedAt = nowIso()
  await supabase
    .from('agent_runs')
    .update({
      status: 'running',
      execution_mode: 'hook_launch',
      work_branch: worktreeResult.workBranch,
      worktree_path: launchReport.worktreePath,
      worktree_base_ref: launchReport.worktreeBaseRef,
      session_backend: launchReport.sessionBackend,
      session_id: launchReport.sessionId,
      session_status: launchReport.sessionStatus,
      launched_at: launchedAt,
      last_heartbeat_at: launchedAt,
      lease_owner: null,
      lease_expires_at: null,
      runtime_metadata_json: launchReport.runtimeMetadata,
    })
    .eq('id', run.id)

  await appendAuditEvent(run, 'run.launch_completed', {
    runner_id: RUNNER_ID,
    worktree_path: launchReport.worktreePath,
    worktree_base_ref: launchReport.worktreeBaseRef,
    session_backend: launchReport.sessionBackend,
    session_id: launchReport.sessionId,
    session_status: launchReport.sessionStatus,
  })

  return {
    ok: true,
    launchReport,
  }
}

function sessionHeartbeatDue(lastHeartbeatAt) {
  if (!lastHeartbeatAt) return true
  const parsed = Date.parse(lastHeartbeatAt)
  if (!Number.isFinite(parsed)) return true
  return Date.now() - parsed >= SESSION_HEARTBEAT_SECONDS * 1000
}

async function checkSessionAlive(run) {
  const backend = normalizeSessionBackend(run.session_backend)
  if (backend === 'tmux') {
    if (!run.session_id) {
      return {
        alive: false,
        reason: 'tmux session_id missing',
      }
    }
    const result = await runCommand(`tmux has-session -t ${JSON.stringify(run.session_id)}`, { cwd: REPO_ROOT })
    if (result.code === 0) {
      return { alive: true, backend }
    }
    if (TMUX_MODE === 'require') {
      return { alive: false, reason: 'tmux session not found' }
    }
    return { alive: false, reason: 'tmux session not found' }
  }

  if (backend === 'direct') {
    const metadata = run.runtime_metadata_json && typeof run.runtime_metadata_json === 'object'
      ? run.runtime_metadata_json
      : {}
    const pid = Number(metadata.pid)
    if (!Number.isInteger(pid) || pid <= 0) {
      return { alive: true, backend }
    }
    const result = await runCommand(`kill -0 ${pid}`)
    if (result.code === 0) return { alive: true, backend }
    return { alive: false, reason: `direct pid ${pid} not alive` }
  }

  return { alive: true, backend: null }
}

async function monitorHookLaunchRuns() {
  let query = supabase
    .from('agent_runs')
    .select('id, task_id, organization_id, status, attempt, max_attempts, timeout_at, pass_count, session_backend, session_id, session_status, last_heartbeat_at, runtime_metadata_json, worktree_path, worktree_base_ref')
    .eq('execution_mode', 'hook_launch')
    .in('status', ['running', 'verifying', 'pr_open'])
    .in('session_status', ['starting', 'active'])
    .limit(25)

  if (INSPECT_ORG_ID) {
    query = query.eq('organization_id', INSPECT_ORG_ID)
  }

  const { data, error } = await query
  if (error) {
    console.error('[inspect-runner] Failed to monitor hook-launch runs:', error)
    return
  }

  for (const run of data ?? []) {
    if (hasTimedOut(run.timeout_at)) {
      await markRunTimedOut(run, 'Run exceeded timeout while waiting for autonomous session.', {
        passCount: run.pass_count ?? 0,
        convergenceStatus: 'timed_out',
      })
      continue
    }

    if (
      run.session_status === 'starting'
      && !run.session_backend
      && !run.session_id
      && !sessionHeartbeatDue(run.last_heartbeat_at)
    ) {
      continue
    }

    const liveness = await checkSessionAlive(run)
    if (!liveness.alive) {
      const reason = `Autonomous session exited unexpectedly (${liveness.reason || 'unknown'}).`
      await appendAuditEvent(run, 'session.exited', {
        runner_id: RUNNER_ID,
        session_backend: run.session_backend ?? null,
        session_id: run.session_id ?? null,
        reason,
      })
      await markRunFailed(run, reason, {
        retryable: true,
        retryClass: 'infrastructure',
        passCount: run.pass_count ?? 0,
        convergenceStatus: 'blocked',
        prGateFailureReason: reason,
        sessionStatus: 'exited',
      })
      continue
    }

    if (!sessionHeartbeatDue(run.last_heartbeat_at)) {
      continue
    }

    const heartbeatAt = nowIso()
    await supabase
      .from('agent_runs')
      .update({
        last_heartbeat_at: heartbeatAt,
        session_status: 'active',
      })
      .eq('id', run.id)

    await appendAuditEvent(run, 'session.heartbeat', {
      runner_id: RUNNER_ID,
      session_backend: run.session_backend ?? null,
      session_id: run.session_id ?? null,
      occurred_at: heartbeatAt,
    })
  }
}

async function cleanupDueRuns() {
  if (!ENABLE_AUTOCLEANUP) return

  let query = supabase
    .from('agent_runs')
    .select('id, task_id, organization_id, status, attempt, max_attempts, worktree_path, session_backend, session_id, session_status, cleanup_after, cleanup_status')
    .eq('cleanup_status', 'pending')
    .not('cleanup_after', 'is', null)
    .lte('cleanup_after', nowIso())
    .in('status', ['completed', 'failed_retryable', 'failed_terminal', 'cancelled', 'timed_out'])
    .limit(20)

  if (INSPECT_ORG_ID) {
    query = query.eq('organization_id', INSPECT_ORG_ID)
  }

  const { data, error } = await query
  if (error) {
    console.error('[inspect-runner] Failed to scan cleanup queue:', error)
    return
  }

  for (const run of data ?? []) {
    try {
      await appendAuditEvent(run, 'run.cleanup_scheduled', {
        runner_id: RUNNER_ID,
        cleanup_after: run.cleanup_after,
      })

      if (normalizeSessionBackend(run.session_backend) === 'tmux' && run.session_id) {
        await runCommand(`tmux kill-session -t ${JSON.stringify(run.session_id)}`, { cwd: REPO_ROOT })
      }

      if (run.worktree_path) {
        await cleanupWorktreePath(path.resolve(run.worktree_path))
      }

      await supabase
        .from('agent_runs')
        .update({
          cleanup_status: 'cleaned',
          session_status: normalizeSessionStatus(run.session_status) && run.session_status !== 'none' ? 'cleaned' : 'none',
        })
        .eq('id', run.id)

      await appendAuditEvent(run, 'run.cleanup_completed', {
        runner_id: RUNNER_ID,
        worktree_path: run.worktree_path ?? null,
        session_backend: run.session_backend ?? null,
        session_id: run.session_id ?? null,
      })
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error)
      await supabase
        .from('agent_runs')
        .update({
          cleanup_status: 'failed',
        })
        .eq('id', run.id)

      await appendAuditEvent(run, 'run.cleanup_failed', {
        runner_id: RUNNER_ID,
        error: message,
      })
    }
  }
}

async function executeRun(run) {
  const executionMode = normalizeExecutionMode(run.execution_mode)
  const task = await fetchTaskForRun(run)
  if (!task) {
    await markRunFailed(run, 'Task not found for run.', {
      retryable: false,
      retryClass: 'deterministic',
      passCount: 0,
      convergenceStatus: 'blocked',
    })
    return
  }

  console.log(`[inspect-runner] Starting run ${run.id} (attempt ${run.attempt}/${run.max_attempts})`)
  await appendAuditEvent(run, 'run.started', {
    runner_id: RUNNER_ID,
    lease_expires_at: leaseExpiryIso(),
    max_passes: getRunPassLimit(run),
    fresh_eyes_enabled: ENABLE_FRESH_EYES,
    fresh_eyes_profile: FRESH_EYES_PROFILE,
    execution_mode: executionMode,
    tmux_mode: TMUX_MODE,
    hooks_enabled: ENABLE_HOOKS,
  })

  const startCheck = await shouldContinue(run)
  if (!startCheck.ok) {
    if (startCheck.reason === 'timeout_exceeded' && startCheck.state) {
      await markRunTimedOut(startCheck.state, 'Run timed out before step execution.', {
        passCount: 0,
      })
    }
    return
  }

  const logDir = await ensureLogDir(run.id)

  if (task.source_type === 'chatops') {
    await executeChatopsRun(run, task)
    return
  }

  if (executionMode === 'hook_launch') {
    const launch = await launchAutonomousSession(run, logDir)
    if (!launch.ok) {
      await appendAuditEvent(run, 'run.launch_failed', {
        runner_id: RUNNER_ID,
        reason: launch.error,
      })
      await markRunFailed(run, launch.error, {
        retryable: launch.retryClass === 'infrastructure',
        retryClass: launch.retryClass ?? 'deterministic',
        passCount: run.pass_count ?? 0,
        convergenceStatus: 'blocked',
        prGateFailureReason: launch.error,
        sessionStatus: launch.sessionStatus || 'failed',
        cleanupStatus: ENABLE_AUTOCLEANUP ? 'pending' : 'skipped',
      })
    }
    return
  }

  const executionCwd = FRONTEND_ROOT
  const steps = getVerificationSteps()
  const implementStep = getImplementStep()
  const maxPasses = getRunPassLimit(run)
  let previousFindingsFingerprint = null
  let previousDiffFingerprint = null
  let stagnantPasses = 0

  await supabase
    .from('agent_runs')
    .update({
      status: 'verifying',
      lease_owner: RUNNER_ID,
      lease_expires_at: leaseExpiryIso(),
      convergence_status: 'in_progress',
      fresh_eyes_profile: FRESH_EYES_PROFILE,
      execution_mode: 'inline',
      session_status: 'none',
      cleanup_status: normalizeCleanupStatus(run.cleanup_status) || 'pending',
      last_heartbeat_at: nowIso(),
    })
    .eq('id', run.id)

  await updateTaskStatus(run.task_id, 'running')

  for (let passIndex = 1; passIndex <= maxPasses; passIndex += 1) {
    await refreshLease(run.id)
    await appendAuditEvent(run, 'pass.started', {
      pass_index: passIndex,
      max_passes: maxPasses,
      fresh_eyes_profile: FRESH_EYES_PROFILE,
      runner_id: RUNNER_ID,
    })

    const gateBeforePass = await shouldContinue(run)
    if (!gateBeforePass.ok) {
      if (gateBeforePass.reason === 'cancelled') {
        await appendAuditEvent(run, 'run.cancelled_observed', {
          pass_index: passIndex,
          runner_id: RUNNER_ID,
        })
      } else if (gateBeforePass.reason === 'timeout_exceeded' && gateBeforePass.state) {
        await markRunTimedOut(gateBeforePass.state, `Run timed out before pass ${passIndex}.`, {
          passCount: passIndex - 1,
        })
      }
      return
    }

    const passStepResults = []

    if (implementStep) {
      const implementResult = await runStep(run, implementStep, passIndex, logDir, {}, { cwd: executionCwd })
      passStepResults.push({
        step: implementStep.name,
        ok: implementResult.ok,
        exitCode: implementResult.result.code,
        logPath: implementResult.logPath,
      })
      if (!implementResult.ok) {
        const classification = classifyFailure(implementResult.result)
        await markRunFailed(run, `Step '${implementStep.name}' failed`, {
          ...classification,
          passCount: passIndex,
          convergenceStatus: 'step_failed',
          prGateFailureReason: `Implementation command failed during pass ${passIndex}.`,
        })
        return
      }
    }

    for (const step of steps) {
      const gate = await shouldContinue(run)
      if (!gate.ok) {
        if (gate.reason === 'cancelled') {
          await appendAuditEvent(run, 'run.cancelled_observed', {
            pass_index: passIndex,
            step_name: step.name,
            runner_id: RUNNER_ID,
          })
        } else if (gate.reason === 'timeout_exceeded' && gate.state) {
          await markRunTimedOut(gate.state, `Run timed out during '${step.name}' in pass ${passIndex}.`, {
            passCount: passIndex,
          })
        }
        return
      }

      const stepResult = await runStep(run, step, passIndex, logDir, {}, { cwd: executionCwd })
      passStepResults.push({
        step: step.name,
        ok: stepResult.ok,
        exitCode: stepResult.result.code,
        logPath: stepResult.logPath,
      })
      if (!stepResult.ok) {
        const classification = classifyFailure(stepResult.result)
        await markRunFailed(run, `Step '${step.name}' failed`, {
          ...classification,
          passCount: passIndex,
          convergenceStatus: 'step_failed',
          prGateFailureReason: `Verification step '${step.name}' failed in pass ${passIndex}.`,
        })
        return
      }
    }

    const freshEyes = await runFreshEyesStep(run, passIndex, logDir, { cwd: executionCwd })
    if (!freshEyes.ok) {
      await markRunFailed(run, freshEyes.error, {
        retryable: false,
        retryClass: freshEyes.retryClass ?? 'deterministic',
        passCount: passIndex,
        convergenceStatus: 'fresh_eyes_contract_invalid',
        prGateFailureReason: freshEyes.error,
      })
      return
    }

    const currentFindingsFingerprint = freshEyes.findingsFingerprint
    const currentDiffFingerprint = await computeDiffFingerprint(executionCwd)
    const findingsCount = freshEyes.report.finding_count

    if (
      previousFindingsFingerprint &&
      previousDiffFingerprint &&
      previousFindingsFingerprint === currentFindingsFingerprint &&
      previousDiffFingerprint === currentDiffFingerprint
    ) {
      stagnantPasses += 1
    } else {
      stagnantPasses = 0
    }

    const verificationArtifactPath = await writeJsonArtifact(logDir, `verification_pass_${passIndex}.json`, {
      pass_index: passIndex,
      max_passes: maxPasses,
      steps: passStepResults,
    })

    const convergenceArtifactPath = await writeJsonArtifact(logDir, `convergence_state_pass_${passIndex}.json`, {
      pass_index: passIndex,
      max_passes: maxPasses,
      findings_count: findingsCount,
      findings_fingerprint: currentFindingsFingerprint,
      diff_fingerprint: currentDiffFingerprint,
      stagnant_passes: stagnantPasses,
      stagnation_limit: STAGNATION_LIMIT,
      findings_artifact_path: freshEyes.artifactPath,
      verification_artifact_path: verificationArtifactPath,
    })

    await appendAuditEvent(run, 'pass.completed', {
      pass_index: passIndex,
      max_passes: maxPasses,
      findings_count: findingsCount,
      findings_fingerprint: currentFindingsFingerprint,
      diff_fingerprint: currentDiffFingerprint,
      stagnant_passes: stagnantPasses,
      verification_artifact_path: verificationArtifactPath,
      convergence_artifact_path: convergenceArtifactPath,
      runner_id: RUNNER_ID,
    })

    await supabase
      .from('agent_runs')
      .update({
        pass_count: passIndex,
        latest_findings_count: findingsCount,
        findings_fingerprint: currentFindingsFingerprint,
        diff_fingerprint: currentDiffFingerprint,
      })
      .eq('id', run.id)

    if (findingsCount === 0) {
      if (run.allow_auto_pr === false) {
        const reason = 'Policy execution caps block auto PR for this run.'
        await appendAuditEvent(run, 'run.gate_failed', {
          pass_index: passIndex,
          reason,
          findings_count: 0,
          findings_fingerprint: currentFindingsFingerprint,
          diff_fingerprint: currentDiffFingerprint,
          runner_id: RUNNER_ID,
        })
        await markRunFailed(run, reason, {
          retryable: false,
          retryClass: 'policy',
          passCount: passIndex,
          convergenceStatus: 'blocked',
          latestFindingsCount: 0,
          findingsFingerprint: currentFindingsFingerprint,
          diffFingerprint: currentDiffFingerprint,
          prGateFailureReason: reason,
        })
        return
      }

      await appendAuditEvent(run, 'run.ready_for_pr', {
        pass_index: passIndex,
        findings_count: 0,
        findings_fingerprint: currentFindingsFingerprint,
        diff_fingerprint: currentDiffFingerprint,
        fresh_eyes_profile: FRESH_EYES_PROFILE,
        runner_id: RUNNER_ID,
      })
      await markRunCompleted(run, {
        passCount: passIndex,
        findingsFingerprint: currentFindingsFingerprint,
        diffFingerprint: currentDiffFingerprint,
      })
      return
    }

    if (stagnantPasses >= STAGNATION_LIMIT) {
      const reason = `Convergence stalled after ${passIndex} pass(es): findings and diff are unchanged.`
      await appendAuditEvent(run, 'run.gate_failed', {
        pass_index: passIndex,
        reason,
        findings_count: findingsCount,
        findings_fingerprint: currentFindingsFingerprint,
        diff_fingerprint: currentDiffFingerprint,
        stagnant_passes: stagnantPasses,
        runner_id: RUNNER_ID,
      })
      await markRunFailed(run, reason, {
        retryable: false,
        retryClass: 'deterministic',
        passCount: passIndex,
        convergenceStatus: 'stagnated',
        latestFindingsCount: findingsCount,
        findingsFingerprint: currentFindingsFingerprint,
        diffFingerprint: currentDiffFingerprint,
        prGateFailureReason: reason,
      })
      return
    }

    previousFindingsFingerprint = currentFindingsFingerprint
    previousDiffFingerprint = currentDiffFingerprint
  }

  const reason = `Max pass limit reached (${maxPasses}) with unresolved fresh-eyes findings.`
  await appendAuditEvent(run, 'run.gate_failed', {
    pass_index: maxPasses,
    reason,
    runner_id: RUNNER_ID,
  })
  await markRunFailed(run, reason, {
    retryable: false,
    retryClass: 'deterministic',
    passCount: maxPasses,
    convergenceStatus: 'max_passes_exceeded',
    prGateFailureReason: reason,
  })
}

async function sleep(ms) {
  await new Promise((resolve) => setTimeout(resolve, ms))
}

async function main() {
  while (true) {
    await reapExpiredLeases()
    await reapTimedOutRuns()
    await monitorHookLaunchRuns()
    await cleanupDueRuns()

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
        const task = await fetchTaskForRun(run)
        if (task && task.source_type === 'chatops') {
          await postSlackResponse(task, {
            response_type: 'ephemeral',
            text: `AutoPR failed for run #${run.id}: ${sanitizeSlackMessage(`Worker exception: ${message}`)}`,
          })
        }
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
