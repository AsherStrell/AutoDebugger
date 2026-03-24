# CLAUDE.md

This file provides guidance to Claude Code (claude.ai/code) when working with code in this repository.

## Project Status

This is an **early scaffold** — all application code exists but project infrastructure is missing. There is no `package.json`, `tsconfig.json`, `next.config.js`, or `.env` file yet. The code compiles conceptually but cannot be built or run until these are created.

### Missing infrastructure needed to run

- `frontend/package.json` — needs: next, react, react-dom, @supabase/supabase-js, typescript, vitest
- `frontend/tsconfig.json` — must configure `@/*` path alias to `frontend/` root
- `frontend/lib/supabase-server.ts` — referenced by `server.ts`, must export `createServerSupabaseClient()`
- `frontend/types/supabase.ts` — generated Supabase types, must export `Database` type
- shadcn/ui components (`badge`, `button`, `card`, `input`, `textarea`) and `lib/utils.ts` (`cn` helper) — used by dashboard components

## Build & Test Commands

These are the commands referenced throughout the codebase (will work once `package.json` exists):

```bash
npm run dev              # Next.js dev server
npm run build            # Production build
npm run lint             # ESLint
npx tsc --noEmit         # Type check
npm run test:run         # Vitest (run once)
```

The runner worker is a standalone ESM script:
```bash
node frontend/scripts/inspect-runner-worker.mjs
```

## Architecture

### System overview

A Next.js app with Supabase backend that orchestrates AI agent runs for automated code fixes, with a background worker that polls for queued work. The flow:

1. **Task created** (via dashboard UI, API, or Slack `/autopr` command)
2. **Policy evaluated** — keyword/path-based risk scoring determines approval gates and execution caps
3. **Run created** — goes to `queued` (low risk) or `waiting_approval` (high risk)
4. **Worker picks up run** — claims via lease, executes agent command, runs verification steps
5. **Multi-pass loop** (optional) — re-runs agent if fresh-eyes review finds issues, detects convergence/stagnation
6. **PR opened** on success, Slack notified on completion/failure

### Key layers

- **API routes** (`frontend/app/api/inspect/`) — all server endpoints, each starts with `requireInspectAccess()` for auth
- **Service layer** (`frontend/lib/inspect/`) — business logic: FSM, policy engine, run lifecycle
- **Worker** (`frontend/scripts/inspect-runner-worker.mjs`) — standalone Node ESM process, polls Supabase, executes runs
- **Dashboard** (`frontend/components/inspect/`) — React client components for task/run management

### Finite state machine (FSM)

Run status transitions are strictly controlled in `lib/inspect/fsm.ts`. Key paths:

```
queued → leasing → running → verifying → pr_open → completed
                                  ↘ waiting_approval (if gates required)
```

Terminal states: `completed`, `failed_terminal`, `cancelled`, `timed_out`. The FSM also maps run statuses to task statuses (`mapRunStatusToTaskStatus`). Legacy `'failed'` normalizes to `'failed_terminal'`.

Always validate transitions with `canTransitionRunStatus(from, to)` before updating.

### Policy engine

`lib/inspect/policy.ts` scores risk based on keyword patterns and file paths. High-risk flags (`database`, `security`, `finance`, `destructive`) trigger approval gates and restrict execution caps (e.g., `allowAutoPr: false`, `maxPassesOverride: 2`). Approval threshold: gates exist OR `riskScore >= 70`.

### Execution modes

- **inline** — worker runs agent CLI directly, then verification steps (lint/typecheck/test/build), with optional multi-pass convergence loop
- **hook_launch** — worker provisions git worktree, calls `INSPECT_HOOK_ON_RUN_STARTED` shell script, monitors session liveness (tmux or direct process)
- **chatops** — Slack `/autopr` creates task+run with auto-approve, worker clones repo to temp workspace, runs agent, commits/pushes/opens PR

### Worker lease system

Prevents concurrent execution: worker claims run by setting `lease_owner` + `lease_expires_at` during `leasing` status. Refreshes lease periodically. Stale leases are reclaimed after expiry.

## Conventions

- **Path aliases**: Always use `@/` prefix (e.g., `@/lib/inspect/policy`), never relative imports
- **Type imports**: Use `import type` for type-only imports
- **Result pattern**: Service functions return `{ ok: true; value } | { ok: false; error; status? }`
- **Supabase queries**: Cast service client with `(serviceClient as any).from(...)` (typed client doesn't know inspect tables)
- **Audit trail**: All state mutations log to `agent_audit_events` via `appendAuditEvent()`
- **API route pattern**: Every mutating route starts with `requireInspectAccess()`, validates input, queries Supabase, logs audit event

## Database

4 migrations in `frontend/supabase/migrations/` define 7 tables: `agent_tasks`, `agent_runs`, `agent_run_steps`, `agent_artifacts`, `agent_approvals`, `agent_audit_events`, `agent_runner_events`. Read the SQL files for schema details.

Key relationships: task has many runs, run has many steps/artifacts/approvals/events. Runs track pass count, convergence status, PR metadata, session lifecycle, and lease ownership.

## Environment Variables

Minimum for the chatops MVP path:
```
NEXT_PUBLIC_SUPABASE_URL, SUPABASE_SERVICE_ROLE_KEY
SLACK_SIGNING_SECRET, INSPECT_SLACK_ORG_ID, INSPECT_SLACK_USER_ID
GITHUB_TOKEN (or GITHUB_APP_ID + GITHUB_APP_PRIVATE_KEY + GITHUB_APP_INSTALLATION_ID)
INSPECT_AGENT_COMMAND
```

See the top of `inspect-runner-worker.mjs` for the full list of worker configuration variables.
