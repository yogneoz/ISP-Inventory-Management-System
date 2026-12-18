-- P2-14 privacy controls: sensitive-field access log.
-- Each row records one read that disclosed sensitive employee data, who made
-- it, which employee and branch it covered, the field names and the source
-- endpoint. The table is append-only: UPDATE and DELETE are refused unless the
-- sanctioned purge switch is set, and there are no foreign keys so the log
-- survives deletion of the employee or branch it names.
CREATE TABLE IF NOT EXISTS hr_sensitive_access_logs (
  id VARCHAR(60) PRIMARY KEY,
  user_id VARCHAR(50),
  user_email VARCHAR(150) NOT NULL,
  user_name VARCHAR(150) NOT NULL,
  user_role VARCHAR(50),
  employee_id VARCHAR(50),
  employee_code VARCHAR(50),
  employee_name VARCHAR(200),
  branch_id VARCHAR(50),
  access_scope VARCHAR(10) NOT NULL DEFAULT 'HR'
    CHECK (access_scope IN ('HR', 'SELF')),
  fields_accessed TEXT[] NOT NULL,
  source VARCHAR(120) NOT NULL,
  accessed_at TIMESTAMP WITH TIME ZONE NOT NULL DEFAULT CURRENT_TIMESTAMP,
  is_demo BOOLEAN NOT NULL DEFAULT FALSE
);

CREATE INDEX IF NOT EXISTS idx_hr_sensitive_access_logs_branch
  ON hr_sensitive_access_logs(branch_id, accessed_at DESC, id DESC);
CREATE INDEX IF NOT EXISTS idx_hr_sensitive_access_logs_employee
  ON hr_sensitive_access_logs(employee_id, accessed_at DESC);
CREATE INDEX IF NOT EXISTS idx_hr_sensitive_access_logs_time
  ON hr_sensitive_access_logs(accessed_at DESC, id DESC);

CREATE OR REPLACE TRIGGER trg_hr_sensitive_access_logs_append_only
  BEFORE UPDATE OR DELETE ON hr_sensitive_access_logs
  FOR EACH ROW EXECUTE FUNCTION reject_audit_log_mutation();
