/**
 * HR compliance alert reads (P2-7).
 *
 * This is a read-only projection over the existing employee master, document
 * vault and probation/contract dates. It writes nothing and stores nothing.
 * The controller supplies the session branch scope and the alert window; the
 * SQL only filters and shapes rows.
 */
export const HR_ALERTS_SQL = `WITH scoped AS (
  SELECT
    e.id AS employee_id,
    e.employee_code,
    e.name AS employee_name,
    e.branch_id,
    COALESCE(b.name, e.branch_id) AS branch_name,
    e.contract_expiry_ad,
    e.probation_end_ad,
    e.bank_name,
    e.bank_account,
    e.pan_number,
    e.ssf_eligible,
    e.ssf_number
  FROM employees e
  LEFT JOIN branches b ON b.id = e.branch_id
  WHERE e.is_active = TRUE
    AND ($3::varchar[] IS NULL OR e.branch_id = ANY($3::varchar[]))
),
raw_alerts AS (
  SELECT
    'DOCUMENT_EXPIRY:' || d.id AS id,
    'DOCUMENT_EXPIRY'::varchar AS category,
    s.employee_id,
    s.employee_code,
    s.employee_name,
    s.branch_id,
    s.branch_name,
    d.doc_type AS reference_type,
    d.id AS reference_id,
    d.original_name AS reference_name,
    d.expires_on_ad AS due_date_ad,
    (d.expires_on_ad - $1::date)::int AS days_remaining
  FROM hr_employee_documents d
  JOIN scoped s ON s.employee_id = d.employee_id
  WHERE d.expires_on_ad IS NOT NULL
    AND d.expires_on_ad <= $1::date + $2::int
  UNION ALL
  SELECT
    'CONTRACT_EXPIRY:' || s.employee_id,
    'CONTRACT_EXPIRY'::varchar,
    s.employee_id,
    s.employee_code,
    s.employee_name,
    s.branch_id,
    s.branch_name,
    NULL::varchar,
    NULL::varchar,
    NULL::varchar,
    s.contract_expiry_ad,
    (s.contract_expiry_ad - $1::date)::int
  FROM scoped s
  WHERE s.contract_expiry_ad IS NOT NULL
    AND s.contract_expiry_ad <= $1::date + $2::int
  UNION ALL
  SELECT
    'PROBATION_END:' || s.employee_id,
    'PROBATION_END'::varchar,
    s.employee_id,
    s.employee_code,
    s.employee_name,
    s.branch_id,
    s.branch_name,
    NULL::varchar,
    NULL::varchar,
    NULL::varchar,
    s.probation_end_ad,
    (s.probation_end_ad - $1::date)::int
  FROM scoped s
  WHERE s.probation_end_ad IS NOT NULL
    AND s.probation_end_ad <= $1::date + $2::int
  UNION ALL
  SELECT
    'MISSING_BANK:' || s.employee_id,
    'MISSING_BANK'::varchar,
    s.employee_id,
    s.employee_code,
    s.employee_name,
    s.branch_id,
    s.branch_name,
    NULL::varchar,
    NULL::varchar,
    NULL::varchar,
    NULL::date,
    NULL::int
  FROM scoped s
  WHERE NULLIF(BTRIM(COALESCE(s.bank_name, '')), '') IS NULL
     OR NULLIF(BTRIM(COALESCE(s.bank_account, '')), '') IS NULL
  UNION ALL
  SELECT
    'MISSING_PAN:' || s.employee_id,
    'MISSING_PAN'::varchar,
    s.employee_id,
    s.employee_code,
    s.employee_name,
    s.branch_id,
    s.branch_name,
    NULL::varchar,
    NULL::varchar,
    NULL::varchar,
    NULL::date,
    NULL::int
  FROM scoped s
  WHERE NULLIF(BTRIM(COALESCE(s.pan_number, '')), '') IS NULL
  UNION ALL
  SELECT
    'MISSING_SSF:' || s.employee_id,
    'MISSING_SSF'::varchar,
    s.employee_id,
    s.employee_code,
    s.employee_name,
    s.branch_id,
    s.branch_name,
    NULL::varchar,
    NULL::varchar,
    NULL::varchar,
    NULL::date,
    NULL::int
  FROM scoped s
  WHERE s.ssf_eligible = TRUE
    AND NULLIF(BTRIM(COALESCE(s.ssf_number, '')), '') IS NULL
)
SELECT
  id,
  category,
  employee_id AS "employeeId",
  employee_code AS "employeeCode",
  employee_name AS "employeeName",
  branch_id AS "branchId",
  branch_name AS "branchName",
  reference_type AS "referenceType",
  reference_id AS "referenceId",
  reference_name AS "referenceName",
  due_date_ad::text AS "dueDateAD",
  days_remaining AS "daysRemaining"
FROM raw_alerts
WHERE ($4::varchar IS NULL OR category = $4)
ORDER BY
  CASE
    WHEN days_remaining IS NULL THEN 1
    WHEN days_remaining < 0 THEN 0
    ELSE 1
  END,
  due_date_ad ASC NULLS LAST,
  category ASC,
  employee_code ASC,
  id ASC`;
