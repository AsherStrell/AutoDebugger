-- Migration 067: Add runtime/session lifecycle fields for autonomous hook execution.

BEGIN;

ALTER TABLE agent_runs
  ADD COLUMN IF NOT EXISTS execution_mode TEXT NOT NULL DEFAULT 'inline',
  ADD COLUMN IF NOT EXISTS worktree_path TEXT,
  ADD COLUMN IF NOT EXISTS worktree_base_ref TEXT,
  ADD COLUMN IF NOT EXISTS session_backend TEXT,
  ADD COLUMN IF NOT EXISTS session_id TEXT,
  ADD COLUMN IF NOT EXISTS session_status TEXT NOT NULL DEFAULT 'none',
  ADD COLUMN IF NOT EXISTS launched_at TIMESTAMPTZ,
  ADD COLUMN IF NOT EXISTS last_heartbeat_at TIMESTAMPTZ,
  ADD COLUMN IF NOT EXISTS cleanup_after TIMESTAMPTZ,
  ADD COLUMN IF NOT EXISTS cleanup_status TEXT NOT NULL DEFAULT 'pending',
  ADD COLUMN IF NOT EXISTS runtime_metadata_json JSONB NOT NULL DEFAULT '{}'::jsonb;

ALTER TABLE agent_runs
  DROP CONSTRAINT IF EXISTS agent_runs_execution_mode_check;

ALTER TABLE agent_runs
  ADD CONSTRAINT agent_runs_execution_mode_check
  CHECK (execution_mode IN ('inline', 'hook_launch'));

ALTER TABLE agent_runs
  DROP CONSTRAINT IF EXISTS agent_runs_session_backend_check;

ALTER TABLE agent_runs
  ADD CONSTRAINT agent_runs_session_backend_check
  CHECK (session_backend IS NULL OR session_backend IN ('tmux', 'direct'));

ALTER TABLE agent_runs
  DROP CONSTRAINT IF EXISTS agent_runs_session_status_check;

ALTER TABLE agent_runs
  ADD CONSTRAINT agent_runs_session_status_check
  CHECK (session_status IN ('none', 'starting', 'active', 'exited', 'failed', 'cleaned'));

ALTER TABLE agent_runs
  DROP CONSTRAINT IF EXISTS agent_runs_cleanup_status_check;

ALTER TABLE agent_runs
  ADD CONSTRAINT agent_runs_cleanup_status_check
  CHECK (cleanup_status IN ('pending', 'cleaned', 'failed', 'skipped'));

CREATE INDEX IF NOT EXISTS idx_agent_runs_session_status_created
  ON agent_runs (organization_id, session_status, created_at DESC);

CREATE INDEX IF NOT EXISTS idx_agent_runs_cleanup_due
  ON agent_runs (organization_id, cleanup_status, cleanup_after);

CREATE INDEX IF NOT EXISTS idx_agent_runs_heartbeat
  ON agent_runs (organization_id, last_heartbeat_at DESC);

COMMIT;
