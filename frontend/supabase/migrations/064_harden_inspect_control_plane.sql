-- Migration 064: Harden Inspect control plane for production orchestration.
-- Adds FSM/retry/lease/idempotency fields, protocol event inbox, and product scaffolding tables.

BEGIN;

-- -----------------------------------------------------------------------------
-- agent_tasks hardening
-- -----------------------------------------------------------------------------
ALTER TABLE agent_tasks
  ADD COLUMN IF NOT EXISTS intent_type TEXT NOT NULL DEFAULT 'general',
  ADD COLUMN IF NOT EXISTS acceptance_criteria TEXT,
  ADD COLUMN IF NOT EXISTS requested_by_persona TEXT NOT NULL DEFAULT 'engineering',
  ADD COLUMN IF NOT EXISTS metadata_json JSONB NOT NULL DEFAULT '{}'::jsonb;

ALTER TABLE agent_tasks
  DROP CONSTRAINT IF EXISTS agent_tasks_status_check;

ALTER TABLE agent_tasks
  ADD CONSTRAINT agent_tasks_status_check
  CHECK (status IN ('draft', 'queued', 'running', 'waiting_approval', 'completed', 'failed', 'cancelled', 'timed_out'));

ALTER TABLE agent_tasks
  DROP CONSTRAINT IF EXISTS agent_tasks_intent_type_check;

ALTER TABLE agent_tasks
  ADD CONSTRAINT agent_tasks_intent_type_check
  CHECK (intent_type IN ('general', 'bugfix', 'feature', 'refactor', 'qa_fix', 'ops', 'security'));

ALTER TABLE agent_tasks
  DROP CONSTRAINT IF EXISTS agent_tasks_requested_by_persona_check;

ALTER TABLE agent_tasks
  ADD CONSTRAINT agent_tasks_requested_by_persona_check
  CHECK (
    requested_by_persona IN (
      'engineering',
      'pm',
      'design',
      'qa',
      'operations',
      'security',
      'finance',
      'support',
      'other'
    )
  );

CREATE INDEX IF NOT EXISTS idx_agent_tasks_org_status_created ON agent_tasks (organization_id, status, created_at DESC);

-- -----------------------------------------------------------------------------
-- agent_runs hardening
-- -----------------------------------------------------------------------------
ALTER TABLE agent_runs
  ADD COLUMN IF NOT EXISTS attempt INTEGER NOT NULL DEFAULT 1,
  ADD COLUMN IF NOT EXISTS max_attempts INTEGER NOT NULL DEFAULT 3,
  ADD COLUMN IF NOT EXISTS lease_owner TEXT,
  ADD COLUMN IF NOT EXISTS lease_expires_at TIMESTAMPTZ,
  ADD COLUMN IF NOT EXISTS idempotency_key TEXT,
  ADD COLUMN IF NOT EXISTS protocol_version INTEGER NOT NULL DEFAULT 1,
  ADD COLUMN IF NOT EXISTS timeout_at TIMESTAMPTZ;

ALTER TABLE agent_runs
  DROP CONSTRAINT IF EXISTS agent_runs_attempt_check;

ALTER TABLE agent_runs
  ADD CONSTRAINT agent_runs_attempt_check
  CHECK (attempt >= 1);

ALTER TABLE agent_runs
  DROP CONSTRAINT IF EXISTS agent_runs_max_attempts_check;

ALTER TABLE agent_runs
  ADD CONSTRAINT agent_runs_max_attempts_check
  CHECK (max_attempts >= 1);

ALTER TABLE agent_runs
  DROP CONSTRAINT IF EXISTS agent_runs_protocol_version_check;

ALTER TABLE agent_runs
  ADD CONSTRAINT agent_runs_protocol_version_check
  CHECK (protocol_version >= 1);

ALTER TABLE agent_runs
  DROP CONSTRAINT IF EXISTS agent_runs_status_check;

ALTER TABLE agent_runs
  ADD CONSTRAINT agent_runs_status_check
  CHECK (
    status IN (
      'draft',
      'queued',
      'leasing',
      'running',
      'verifying',
      'waiting_approval',
      'pr_open',
      'completed',
      'failed_retryable',
      'failed_terminal',
      'cancelled',
      'timed_out'
    )
  );

CREATE INDEX IF NOT EXISTS idx_agent_runs_status_lease_expiry ON agent_runs (status, lease_expires_at);
CREATE INDEX IF NOT EXISTS idx_agent_runs_status_timeout ON agent_runs (status, timeout_at);
CREATE UNIQUE INDEX IF NOT EXISTS idx_agent_runs_task_idempotency
  ON agent_runs (task_id, idempotency_key)
  WHERE idempotency_key IS NOT NULL;

-- -----------------------------------------------------------------------------
-- agent_run_steps hardening
-- -----------------------------------------------------------------------------
ALTER TABLE agent_run_steps
  ADD COLUMN IF NOT EXISTS attempt INTEGER NOT NULL DEFAULT 1,
  ADD COLUMN IF NOT EXISTS retry_class TEXT NOT NULL DEFAULT 'none',
  ADD COLUMN IF NOT EXISTS started_by_runner_id TEXT;

ALTER TABLE agent_run_steps
  DROP CONSTRAINT IF EXISTS agent_run_steps_attempt_check;

ALTER TABLE agent_run_steps
  ADD CONSTRAINT agent_run_steps_attempt_check
  CHECK (attempt >= 1);

ALTER TABLE agent_run_steps
  DROP CONSTRAINT IF EXISTS agent_run_steps_retry_class_check;

ALTER TABLE agent_run_steps
  ADD CONSTRAINT agent_run_steps_retry_class_check
  CHECK (retry_class IN ('none', 'transient', 'infrastructure', 'deterministic', 'policy', 'security'));

-- -----------------------------------------------------------------------------
-- agent_artifacts hardening
-- -----------------------------------------------------------------------------
ALTER TABLE agent_artifacts
  ADD COLUMN IF NOT EXISTS checksum_sha256 TEXT,
  ADD COLUMN IF NOT EXISTS size_bytes BIGINT,
  ADD COLUMN IF NOT EXISTS content_type TEXT;

ALTER TABLE agent_artifacts
  DROP CONSTRAINT IF EXISTS agent_artifacts_size_bytes_check;

ALTER TABLE agent_artifacts
  ADD CONSTRAINT agent_artifacts_size_bytes_check
  CHECK (size_bytes IS NULL OR size_bytes >= 0);

-- -----------------------------------------------------------------------------
-- agent_policies hardening
-- -----------------------------------------------------------------------------
ALTER TABLE agent_policies
  ADD COLUMN IF NOT EXISTS policy_type TEXT NOT NULL DEFAULT 'risk_rules',
  ADD COLUMN IF NOT EXISTS compiled_hash TEXT,
  ADD COLUMN IF NOT EXISTS effective_from TIMESTAMPTZ NOT NULL DEFAULT NOW();

ALTER TABLE agent_policies
  DROP CONSTRAINT IF EXISTS agent_policies_policy_type_check;

ALTER TABLE agent_policies
  ADD CONSTRAINT agent_policies_policy_type_check
  CHECK (policy_type IN ('risk_rules', 'approval_rules', 'execution_caps', 'routing_rules', 'other'));

CREATE INDEX IF NOT EXISTS idx_agent_policies_org_effective ON agent_policies (organization_id, is_active, effective_from DESC);

-- -----------------------------------------------------------------------------
-- Runner event protocol inbox (idempotent webhook ingest)
-- -----------------------------------------------------------------------------
CREATE TABLE IF NOT EXISTS agent_runner_events (
  id BIGINT GENERATED BY DEFAULT AS IDENTITY PRIMARY KEY,
  organization_id INTEGER NOT NULL REFERENCES organizations(id) ON DELETE CASCADE,
  run_id BIGINT NOT NULL REFERENCES agent_runs(id) ON DELETE CASCADE,
  event_id TEXT NOT NULL,
  event_type TEXT NOT NULL,
  sequence INTEGER NOT NULL CHECK (sequence >= 1),
  protocol_version INTEGER NOT NULL DEFAULT 1 CHECK (protocol_version >= 1),
  occurred_at TIMESTAMPTZ,
  payload_json JSONB NOT NULL DEFAULT '{}'::jsonb,
  received_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  processed_at TIMESTAMPTZ,
  processing_error TEXT
);

CREATE UNIQUE INDEX IF NOT EXISTS idx_agent_runner_events_run_event_id ON agent_runner_events (run_id, event_id);
CREATE UNIQUE INDEX IF NOT EXISTS idx_agent_runner_events_run_sequence ON agent_runner_events (run_id, sequence);
CREATE INDEX IF NOT EXISTS idx_agent_runner_events_run_received ON agent_runner_events (run_id, received_at DESC);

-- -----------------------------------------------------------------------------
-- Connector and productization scaffolding
-- -----------------------------------------------------------------------------
CREATE TABLE IF NOT EXISTS agent_connectors (
  id BIGINT GENERATED BY DEFAULT AS IDENTITY PRIMARY KEY,
  organization_id INTEGER NOT NULL REFERENCES organizations(id) ON DELETE CASCADE,
  connector_type TEXT NOT NULL,
  display_name TEXT NOT NULL,
  status TEXT NOT NULL DEFAULT 'not_configured',
  config_json JSONB NOT NULL DEFAULT '{}'::jsonb,
  last_checked_at TIMESTAMPTZ,
  last_error TEXT,
  created_by INTEGER REFERENCES users(id) ON DELETE SET NULL,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  UNIQUE (organization_id, connector_type, display_name)
);

ALTER TABLE agent_connectors
  DROP CONSTRAINT IF EXISTS agent_connectors_connector_type_check;

ALTER TABLE agent_connectors
  ADD CONSTRAINT agent_connectors_connector_type_check
  CHECK (connector_type IN ('github', 'ci', 'sentry', 'datadog', 'feature_flags', 'other'));

ALTER TABLE agent_connectors
  DROP CONSTRAINT IF EXISTS agent_connectors_status_check;

ALTER TABLE agent_connectors
  ADD CONSTRAINT agent_connectors_status_check
  CHECK (status IN ('not_configured', 'connected', 'degraded', 'error', 'disabled'));

CREATE INDEX IF NOT EXISTS idx_agent_connectors_org_status ON agent_connectors (organization_id, status);

CREATE TABLE IF NOT EXISTS agent_connector_secrets_ref (
  id BIGINT GENERATED BY DEFAULT AS IDENTITY PRIMARY KEY,
  organization_id INTEGER NOT NULL REFERENCES organizations(id) ON DELETE CASCADE,
  connector_id BIGINT NOT NULL REFERENCES agent_connectors(id) ON DELETE CASCADE,
  secret_ref TEXT NOT NULL,
  scopes_json JSONB NOT NULL DEFAULT '[]'::jsonb,
  rotated_at TIMESTAMPTZ,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  UNIQUE (connector_id, secret_ref)
);

CREATE INDEX IF NOT EXISTS idx_agent_connector_secrets_org ON agent_connector_secrets_ref (organization_id, connector_id);

CREATE TABLE IF NOT EXISTS agent_usage_meter (
  id BIGINT GENERATED BY DEFAULT AS IDENTITY PRIMARY KEY,
  organization_id INTEGER NOT NULL REFERENCES organizations(id) ON DELETE CASCADE,
  run_id BIGINT REFERENCES agent_runs(id) ON DELETE SET NULL,
  usage_date DATE NOT NULL DEFAULT CURRENT_DATE,
  meter_type TEXT NOT NULL,
  quantity BIGINT NOT NULL DEFAULT 0 CHECK (quantity >= 0),
  metadata_json JSONB NOT NULL DEFAULT '{}'::jsonb,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

ALTER TABLE agent_usage_meter
  DROP CONSTRAINT IF EXISTS agent_usage_meter_meter_type_check;

ALTER TABLE agent_usage_meter
  ADD CONSTRAINT agent_usage_meter_meter_type_check
  CHECK (meter_type IN ('runner_minutes', 'model_tokens_in', 'model_tokens_out', 'storage_bytes', 'artifacts_count'));

CREATE INDEX IF NOT EXISTS idx_agent_usage_meter_org_date ON agent_usage_meter (organization_id, usage_date DESC);
CREATE INDEX IF NOT EXISTS idx_agent_usage_meter_run ON agent_usage_meter (run_id);

CREATE TABLE IF NOT EXISTS agent_notifications (
  id BIGINT GENERATED BY DEFAULT AS IDENTITY PRIMARY KEY,
  organization_id INTEGER NOT NULL REFERENCES organizations(id) ON DELETE CASCADE,
  run_id BIGINT REFERENCES agent_runs(id) ON DELETE SET NULL,
  task_id BIGINT REFERENCES agent_tasks(id) ON DELETE SET NULL,
  notification_type TEXT NOT NULL,
  status TEXT NOT NULL DEFAULT 'pending',
  recipient_role TEXT,
  recipient_user_id INTEGER REFERENCES users(id) ON DELETE SET NULL,
  title TEXT NOT NULL,
  body TEXT,
  metadata_json JSONB NOT NULL DEFAULT '{}'::jsonb,
  sent_at TIMESTAMPTZ,
  acknowledged_at TIMESTAMPTZ,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

ALTER TABLE agent_notifications
  DROP CONSTRAINT IF EXISTS agent_notifications_notification_type_check;

ALTER TABLE agent_notifications
  ADD CONSTRAINT agent_notifications_notification_type_check
  CHECK (notification_type IN ('approval_required', 'run_failed', 'run_completed', 'connector_degraded', 'policy_blocked', 'other'));

ALTER TABLE agent_notifications
  DROP CONSTRAINT IF EXISTS agent_notifications_status_check;

ALTER TABLE agent_notifications
  ADD CONSTRAINT agent_notifications_status_check
  CHECK (status IN ('pending', 'sent', 'acknowledged', 'failed'));

CREATE INDEX IF NOT EXISTS idx_agent_notifications_org_status ON agent_notifications (organization_id, status, created_at DESC);
CREATE INDEX IF NOT EXISTS idx_agent_notifications_run ON agent_notifications (run_id, created_at DESC);

-- -----------------------------------------------------------------------------
-- Triggers
-- -----------------------------------------------------------------------------
DROP TRIGGER IF EXISTS update_agent_connectors_updated_at ON agent_connectors;
CREATE TRIGGER update_agent_connectors_updated_at
  BEFORE UPDATE ON agent_connectors
  FOR EACH ROW
  EXECUTE FUNCTION update_updated_at_column();

-- -----------------------------------------------------------------------------
-- RLS policies
-- -----------------------------------------------------------------------------
ALTER TABLE agent_runner_events ENABLE ROW LEVEL SECURITY;
ALTER TABLE agent_connectors ENABLE ROW LEVEL SECURITY;
ALTER TABLE agent_connector_secrets_ref ENABLE ROW LEVEL SECURITY;
ALTER TABLE agent_usage_meter ENABLE ROW LEVEL SECURITY;
ALTER TABLE agent_notifications ENABLE ROW LEVEL SECURITY;

DROP POLICY IF EXISTS agent_runner_events_select ON agent_runner_events;
CREATE POLICY agent_runner_events_select ON agent_runner_events
  FOR SELECT TO authenticated
  USING (organization_id = public.get_my_organization_id() AND has_inspect_access());

DROP POLICY IF EXISTS agent_connectors_select ON agent_connectors;
CREATE POLICY agent_connectors_select ON agent_connectors
  FOR SELECT TO authenticated
  USING (organization_id = public.get_my_organization_id() AND has_inspect_access());

DROP POLICY IF EXISTS agent_connector_secrets_ref_select ON agent_connector_secrets_ref;
CREATE POLICY agent_connector_secrets_ref_select ON agent_connector_secrets_ref
  FOR SELECT TO authenticated
  USING (organization_id = public.get_my_organization_id() AND has_inspect_access());

DROP POLICY IF EXISTS agent_usage_meter_select ON agent_usage_meter;
CREATE POLICY agent_usage_meter_select ON agent_usage_meter
  FOR SELECT TO authenticated
  USING (organization_id = public.get_my_organization_id() AND has_inspect_access());

DROP POLICY IF EXISTS agent_notifications_select ON agent_notifications;
CREATE POLICY agent_notifications_select ON agent_notifications
  FOR SELECT TO authenticated
  USING (organization_id = public.get_my_organization_id() AND has_inspect_access());

GRANT SELECT ON agent_runner_events, agent_connectors, agent_connector_secrets_ref, agent_usage_meter, agent_notifications TO authenticated;

COMMIT;
