-- Scheduled HR jobs: one append-only row per attempt. A partial unique index
-- permits only one SUCCESS per job/scope/period, so rerunning a completed job
-- is a no-op while a FAILED attempt can be retried and leaves its history.
CREATE TABLE IF NOT EXISTS hr_job_runs (
  id VARCHAR(60) PRIMARY KEY,
  job_key VARCHAR(60) NOT NULL,
  scope_key VARCHAR(60) NOT NULL,
  period_key VARCHAR(20) NOT NULL,
  status VARCHAR(10) NOT NULL CHECK (status IN ('SUCCESS', 'FAILED')),
  summary TEXT,
  error_message TEXT,
  duration_ms INTEGER NOT NULL DEFAULT 0 CHECK (duration_ms >= 0),
  triggered_by VARCHAR(150),
  created_at TIMESTAMP WITH TIME ZONE NOT NULL DEFAULT CURRENT_TIMESTAMP
);

CREATE UNIQUE INDEX IF NOT EXISTS ux_hr_job_runs_success
  ON hr_job_runs(job_key, scope_key, period_key)
  WHERE status = 'SUCCESS';
CREATE INDEX IF NOT EXISTS idx_hr_job_runs_recent
  ON hr_job_runs(created_at DESC, id DESC);
CREATE INDEX IF NOT EXISTS idx_hr_job_runs_job
  ON hr_job_runs(job_key, created_at DESC);

DROP TRIGGER IF EXISTS trg_hr_job_runs_append_only ON hr_job_runs;
CREATE TRIGGER trg_hr_job_runs_append_only
  BEFORE UPDATE OR DELETE ON hr_job_runs
  FOR EACH ROW EXECUTE FUNCTION reject_audit_log_mutation();
