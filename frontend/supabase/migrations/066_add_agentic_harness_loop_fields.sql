-- Migration 066: Add multi-pass harness and PR hard-gate fields for Inspect runs.

BEGIN;

-- -----------------------------------------------------------------------------
-- agent_runs: loop/convergence/PR-gate fields
-- -----------------------------------------------------------------------------
ALTER TABLE agent_runs
  ADD COLUMN IF NOT EXISTS loop_max_passes INTEGER NOT NULL DEFAULT 3,
  ADD COLUMN IF NOT EXISTS allow_auto_pr BOOLEAN NOT NULL DEFAULT TRUE,
  ADD COLUMN IF NOT EXISTS pass_count INTEGER NOT NULL DEFAULT 0,
  ADD COLUMN IF NOT EXISTS convergence_status TEXT NOT NULL DEFAULT 'not_applicable',
  ADD COLUMN IF NOT EXISTS latest_findings_count INTEGER NOT NULL DEFAULT 0,
  ADD COLUMN IF NOT EXISTS findings_fingerprint TEXT,
  ADD COLUMN IF NOT EXISTS diff_fingerprint TEXT,
  ADD COLUMN IF NOT EXISTS fresh_eyes_profile TEXT NOT NULL DEFAULT 'default',
  ADD COLUMN IF NOT EXISTS pr_eligibility_status TEXT NOT NULL DEFAULT 'unknown',
  ADD COLUMN IF NOT EXISTS pr_gate_failure_reason TEXT;

ALTER TABLE agent_runs
  DROP CONSTRAINT IF EXISTS agent_runs_loop_max_passes_check;

ALTER TABLE agent_runs
  ADD CONSTRAINT agent_runs_loop_max_passes_check
  CHECK (loop_max_passes >= 1 AND loop_max_passes <= 10);

ALTER TABLE agent_runs
  DROP CONSTRAINT IF EXISTS agent_runs_pass_count_check;

ALTER TABLE agent_runs
  ADD CONSTRAINT agent_runs_pass_count_check
  CHECK (pass_count >= 0);

ALTER TABLE agent_runs
  DROP CONSTRAINT IF EXISTS agent_runs_latest_findings_count_check;

ALTER TABLE agent_runs
  ADD CONSTRAINT agent_runs_latest_findings_count_check
  CHECK (latest_findings_count >= 0);

ALTER TABLE agent_runs
  DROP CONSTRAINT IF EXISTS agent_runs_convergence_status_check;

ALTER TABLE agent_runs
  ADD CONSTRAINT agent_runs_convergence_status_check
  CHECK (
    convergence_status IN (
      'not_applicable',
      'in_progress',
      'converged',
      'stagnated',
      'max_passes_exceeded',
      'step_failed',
      'fresh_eyes_contract_invalid',
      'blocked',
      'lease_expired',
      'timed_out'
    )
  );

ALTER TABLE agent_runs
  DROP CONSTRAINT IF EXISTS agent_runs_pr_eligibility_status_check;

ALTER TABLE agent_runs
  ADD CONSTRAINT agent_runs_pr_eligibility_status_check
  CHECK (pr_eligibility_status IN ('unknown', 'eligible', 'blocked'));

ALTER TABLE agent_runs
  DROP CONSTRAINT IF EXISTS agent_runs_fresh_eyes_profile_check;

ALTER TABLE agent_runs
  ADD CONSTRAINT agent_runs_fresh_eyes_profile_check
  CHECK (char_length(fresh_eyes_profile) > 0);

CREATE INDEX IF NOT EXISTS idx_agent_runs_convergence_status ON agent_runs (organization_id, convergence_status, created_at DESC);
CREATE INDEX IF NOT EXISTS idx_agent_runs_pr_eligibility_status ON agent_runs (organization_id, pr_eligibility_status, created_at DESC);

-- -----------------------------------------------------------------------------
-- agent_run_steps: pass-indexed step rows
-- -----------------------------------------------------------------------------
ALTER TABLE agent_run_steps
  ADD COLUMN IF NOT EXISTS pass_index INTEGER NOT NULL DEFAULT 1;

ALTER TABLE agent_run_steps
  DROP CONSTRAINT IF EXISTS agent_run_steps_pass_index_check;

ALTER TABLE agent_run_steps
  ADD CONSTRAINT agent_run_steps_pass_index_check
  CHECK (pass_index >= 1);

ALTER TABLE agent_run_steps
  DROP CONSTRAINT IF EXISTS agent_run_steps_run_id_step_name_key;

DROP INDEX IF EXISTS idx_agent_run_steps_unique_pass;
CREATE UNIQUE INDEX IF NOT EXISTS idx_agent_run_steps_unique_pass
  ON agent_run_steps (run_id, pass_index, step_name);

CREATE INDEX IF NOT EXISTS idx_agent_run_steps_run_pass_created
  ON agent_run_steps (run_id, pass_index, created_at ASC);

COMMIT;
