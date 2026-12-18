/**
 * SQL for the scheduled HR job log (hr_job_runs).
 *
 * The table is append-only: a run records SUCCESS or FAILED after an attempt,
 * never an intermediate row. A partial unique index allows only one SUCCESS per
 * job/scope/period, which is what makes re-running a completed job safe.
 */
export const HR_JOB_RUN_COLUMNS = `id,
  job_key AS "jobKey",
  scope_key AS "scopeKey",
  period_key AS "periodKey",
  status,
  summary,
  error_message AS "errorMessage",
  duration_ms AS "durationMs",
  triggered_by AS "triggeredBy",
  created_at AS "createdAt"`;

export const HR_JOB_RUN_INSERT_SQL = `INSERT INTO hr_job_runs (
  id, job_key, scope_key, period_key, status, summary, error_message,
  duration_ms, triggered_by
) VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9)
RETURNING ${HR_JOB_RUN_COLUMNS}`;

export const HR_JOB_SUCCESS_EXISTS_SQL = `SELECT ${HR_JOB_RUN_COLUMNS}
FROM hr_job_runs
WHERE job_key = $1
  AND scope_key = $2
  AND period_key = $3
  AND status = 'SUCCESS'
ORDER BY created_at DESC, id DESC
LIMIT 1`;

/** Serialises concurrent attempts for the same job/scope/period. */
export const HR_JOB_ADVISORY_LOCK_SQL = `SELECT pg_advisory_xact_lock(hashtext($1))`;

export const HR_JOB_RUNS_LIST_SQL = `SELECT ${HR_JOB_RUN_COLUMNS}
FROM hr_job_runs
WHERE ($1::varchar[] IS NULL OR scope_key = ANY($1::varchar[]))
ORDER BY created_at DESC, id DESC
LIMIT 200`;
