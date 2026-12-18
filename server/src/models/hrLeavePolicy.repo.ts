/**
 * SQL for the P2-1 leave policy engine: monthly accrual, year-end
 * carry-forward, encashment records and approval delegations.
 *
 * The balance math keeps the Phase 1 rule: used days are derived from APPROVED
 * requests, so cancel or reject returns the days without a second counter.
 * Accrual and carry-forward are stored grants on the balance row; an expired
 * carry-forward grant stops counting in the balance projection and in the
 * approval check.
 */
import { hrLeaveUsedDaysSql } from './hrLeave.repo';

export const HR_LEAVE_ENCASHMENT_COLUMNS = `x.id,
  x.employee_id AS "employeeId",
  e.employee_code AS "employeeCode",
  e.name AS "employeeName",
  x.branch_id AS "branchId",
  br.name AS "branchName",
  x.leave_type_id AS "leaveTypeId",
  t.code AS "leaveTypeCode",
  t.name AS "leaveTypeName",
  x.encash_year AS "encashYear",
  x.days::numeric AS "days",
  x.notes,
  x.created_by AS "createdBy",
  x.created_at AS "createdAt",
  x.updated_at AS "updatedAt"`;

const HR_LEAVE_ENCASHMENT_FROM = `FROM hr_leave_encashments x
JOIN employees e ON e.id = x.employee_id
JOIN branches br ON br.id = x.branch_id
JOIN hr_leave_types t ON t.id = x.leave_type_id`;

export const HR_LEAVE_ENCASHMENT_LIST_SQL = `SELECT ${HR_LEAVE_ENCASHMENT_COLUMNS}
${HR_LEAVE_ENCASHMENT_FROM}
WHERE ($1::varchar IS NULL OR x.branch_id = $1)
  AND ($2::varchar[] IS NULL OR x.branch_id = ANY($2::varchar[]))
  AND ($3::integer IS NULL OR x.encash_year = $3)
  AND ($4::varchar IS NULL OR x.employee_id = $4)
  AND ($5::varchar IS NULL OR x.leave_type_id = $5)
ORDER BY x.encash_year DESC, e.employee_code ASC, x.id ASC
LIMIT 2000`;

export const HR_LEAVE_ENCASHMENT_BY_ID_SQL = `SELECT ${HR_LEAVE_ENCASHMENT_COLUMNS}
${HR_LEAVE_ENCASHMENT_FROM}
WHERE x.id = $1
LIMIT 1`;

export const HR_LEAVE_ENCASHMENT_INSERT_SQL = `INSERT INTO hr_leave_encashments (
  id, employee_id, branch_id, leave_type_id, encash_year, days, notes,
  is_demo, created_by
) VALUES ($1, $2, $3, $4, $5, $6, $7, FALSE, $8)
RETURNING id`;

export const HR_LEAVE_ENCASHMENT_DELETE_SQL = `DELETE FROM hr_leave_encashments
WHERE id = $1
RETURNING id`;

export const HR_LEAVE_DELEGATION_COLUMNS = `d.id,
  d.branch_id AS "branchId",
  br.name AS "branchName",
  d.delegator_employee_id AS "delegatorEmployeeId",
  de.employee_code AS "delegatorEmployeeCode",
  de.name AS "delegatorEmployeeName",
  d.delegate_employee_id AS "delegateEmployeeId",
  dl.employee_code AS "delegateEmployeeCode",
  dl.name AS "delegateEmployeeName",
  d.start_date_ad::text AS "startDateAD",
  d.end_date_ad::text AS "endDateAD",
  d.is_active AS "isActive",
  d.notes,
  d.created_by AS "createdBy",
  d.updated_by AS "updatedBy",
  d.created_at AS "createdAt",
  d.updated_at AS "updatedAt"`;

const HR_LEAVE_DELEGATION_FROM = `FROM hr_leave_delegations d
JOIN branches br ON br.id = d.branch_id
JOIN employees de ON de.id = d.delegator_employee_id
JOIN employees dl ON dl.id = d.delegate_employee_id`;

export const HR_LEAVE_DELEGATION_LIST_SQL = `SELECT ${HR_LEAVE_DELEGATION_COLUMNS}
${HR_LEAVE_DELEGATION_FROM}
WHERE ($1::varchar IS NULL OR d.branch_id = $1)
  AND ($2::varchar[] IS NULL OR d.branch_id = ANY($2::varchar[]))
  AND ($3::boolean = FALSE OR d.is_active = TRUE)
ORDER BY d.start_date_ad DESC, d.id ASC
LIMIT 1000`;

export const HR_LEAVE_DELEGATION_BY_ID_SQL = `SELECT ${HR_LEAVE_DELEGATION_COLUMNS}
${HR_LEAVE_DELEGATION_FROM}
WHERE d.id = $1
LIMIT 1`;

export const HR_LEAVE_DELEGATION_INSERT_SQL = `INSERT INTO hr_leave_delegations (
  id, branch_id, delegator_employee_id, delegate_employee_id, start_date_ad,
  start_date_bs, end_date_ad, end_date_bs, is_active, notes, is_demo, created_by, updated_by
) VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, FALSE, $11, $11)
RETURNING id`;

export const HR_LEAVE_DELEGATION_UPDATE_SQL = `UPDATE hr_leave_delegations SET
  is_active = $2,
  notes = $3,
  updated_by = $4,
  updated_at = CURRENT_TIMESTAMP
WHERE id = $1
RETURNING id`;

/** True when the signed-in user is an active delegate for this request. */
export const HR_ACTIVE_LEAVE_DELEGATION_FOR_REQUEST_SQL = `SELECT d.id
FROM hr_leave_delegations d
JOIN employees delegate ON delegate.id = d.delegate_employee_id
JOIN hr_leave_requests r ON r.id = $2
JOIN employees requester ON requester.id = r.employee_id
WHERE delegate.user_id = $1
  AND d.is_active = TRUE
  AND CURRENT_DATE >= d.start_date_ad
  AND CURRENT_DATE <= d.end_date_ad
  AND requester.reporting_manager_id = d.delegator_employee_id
LIMIT 1`;

/**
 * Monthly accrual: for every active employee in scope and every active
 * monthly-accrual leave type, store `month * rate` as the year's accrued grant.
 * The upsert makes a repeated run for the same month idempotent.
 */
export const HR_LEAVE_ACCRUAL_UPSERT_SQL = `INSERT INTO hr_leave_balances (
  id, employee_id, branch_id, leave_type_id, balance_year, entitlement_days,
  adjustment_days, accrued_days, is_demo, created_by, updated_by
)
SELECT
  'hr-leave-bal-' || substr(md5(e.id || ':' || t.id || ':' || $1::text), 1, 24),
  e.id,
  e.branch_id,
  t.id,
  $1::int,
  0,
  0,
  ROUND(LEAST($2::int * t.accrual_days_per_month, 366), 2),
  FALSE,
  $3,
  $3
FROM employees e
CROSS JOIN hr_leave_types t
WHERE e.is_active = TRUE
  AND ($4::varchar IS NULL OR e.branch_id = $4)
  AND ($5::varchar[] IS NULL OR e.branch_id = ANY($5::varchar[]))
  AND t.is_active = TRUE
  AND t.accrual_method = 'MONTHLY'
  AND t.accrual_days_per_month > 0
  AND ($2::int BETWEEN 1 AND 12)
ON CONFLICT (employee_id, leave_type_id, balance_year) DO UPDATE SET
  accrued_days = EXCLUDED.accrued_days,
  updated_by = EXCLUDED.updated_by,
  updated_at = CURRENT_TIMESTAMP
RETURNING id`;

/** Clears stale carried-forward grants in the target year before a run. */
export const HR_LEAVE_CARRY_FORWARD_CLEAR_SQL = `UPDATE hr_leave_balances b SET
  carried_forward_days = 0,
  carry_forward_expiry_date = NULL,
  updated_by = $1,
  updated_at = CURRENT_TIMESTAMP
FROM employees emp, hr_leave_types t
WHERE b.employee_id = emp.id
  AND b.leave_type_id = t.id
  AND b.balance_year = $2
  AND emp.is_active = TRUE
  AND t.is_active = TRUE
  AND t.carry_forward_enabled = TRUE
  AND ($3::varchar IS NULL OR b.branch_id = $3)
  AND ($4::varchar[] IS NULL OR b.branch_id = ANY($4::varchar[]))`;

/**
 * Computes the unused days of the source year per employee and carry-forward
 * leave type, capped by the policy. The expiry date is the last day of the
 * configured month in the target year, or null when no expiry is configured.
 */
export const HR_LEAVE_CARRY_FORWARD_CALC_SQL = `WITH used AS (
  SELECT r.employee_id, r.leave_type_id,
    SUM(${hrLeaveUsedDaysSql('$1::int')}) AS used_days
  FROM hr_leave_requests r
  JOIN hr_leave_types t ON t.id = r.leave_type_id
  WHERE r.status = 'APPROVED'
    AND r.start_date_ad <= make_date($1::int, 12, 31)
    AND r.end_date_ad >= make_date($1::int, 1, 1)
  GROUP BY r.employee_id, r.leave_type_id
),
encashed AS (
  SELECT employee_id, leave_type_id, SUM(days) AS encashed_days
  FROM hr_leave_encashments
  WHERE encash_year = $1::int
  GROUP BY employee_id, leave_type_id
),
compoff AS (
  SELECT a.employee_id,
    SUM(CASE WHEN a.status = 'PRESENT' THEN 1 WHEN a.status = 'HALF_DAY' THEN 0.5 ELSE 0 END) AS earned_days
  FROM hr_attendance a
  WHERE a.status IN ('PRESENT', 'HALF_DAY')
    AND a.attendance_date_ad >= make_date($1::int, 1, 1)
    AND a.attendance_date_ad <= make_date($1::int, 12, 31)
    AND (
      EXTRACT(ISODOW FROM a.attendance_date_ad) >= 6
      OR EXISTS (
        SELECT 1 FROM hr_holidays h
        WHERE h.branch_id = a.branch_id AND h.holiday_date_ad = a.attendance_date_ad
      )
    )
  GROUP BY a.employee_id
),
calc AS (
  SELECT b.employee_id, b.branch_id, b.leave_type_id, t.carry_forward_expiry_month,
    LEAST(t.max_carry_forward_days, GREATEST(0,
      b.entitlement_days + b.adjustment_days + b.accrued_days
      + CASE WHEN b.carry_forward_expiry_date IS NULL OR b.carry_forward_expiry_date >= make_date($1::int, 12, 31)
          THEN b.carried_forward_days ELSE 0 END
      + CASE WHEN t.is_comp_off THEN COALESCE(c.earned_days, 0) ELSE 0 END
      - COALESCE(u.used_days, 0) - COALESCE(x.encashed_days, 0)
    ))::numeric(6, 2) AS carry_days
  FROM hr_leave_balances b
  JOIN employees emp ON emp.id = b.employee_id
  JOIN hr_leave_types t ON t.id = b.leave_type_id
  LEFT JOIN used u ON u.employee_id = b.employee_id AND u.leave_type_id = b.leave_type_id
  LEFT JOIN encashed x ON x.employee_id = b.employee_id AND x.leave_type_id = b.leave_type_id
  LEFT JOIN compoff c ON c.employee_id = b.employee_id
  WHERE b.balance_year = $1::int
    AND emp.is_active = TRUE
    AND t.is_active = TRUE
    AND t.carry_forward_enabled = TRUE
    AND t.max_carry_forward_days > 0
    AND ($3::varchar IS NULL OR b.branch_id = $3)
    AND ($4::varchar[] IS NULL OR b.branch_id = ANY($4::varchar[]))
)
SELECT
  employee_id AS "employeeId",
  branch_id AS "branchId",
  leave_type_id AS "leaveTypeId",
  carry_days AS "carryDays",
  CASE
    WHEN carry_forward_expiry_month IS NULL THEN NULL
    ELSE ((make_date($2::int, carry_forward_expiry_month, 1) + interval '1 month' - interval '1 day')::date)::text
  END AS "expiryDate"
FROM calc
ORDER BY branch_id ASC, employee_id ASC, leave_type_id ASC`;

export const HR_LEAVE_CARRY_FORWARD_UPSERT_SQL = `INSERT INTO hr_leave_balances (
  id, employee_id, branch_id, leave_type_id, balance_year, entitlement_days,
  adjustment_days, accrued_days, carried_forward_days,
  carry_forward_expiry_date, carry_forward_expiry_date_bs, is_demo, created_by, updated_by
) VALUES (
  'hr-leave-bal-' || substr(md5($1::varchar || ':' || $2::varchar || ':' || $3::text), 1, 24),
  $1::varchar, $4::varchar, $2::varchar, $3::int, 0, 0, 0, $5, $6::date, $8, FALSE, $7, $7
)
ON CONFLICT (employee_id, leave_type_id, balance_year) DO UPDATE SET
  carried_forward_days = EXCLUDED.carried_forward_days,
  carry_forward_expiry_date = EXCLUDED.carry_forward_expiry_date,
  carry_forward_expiry_date_bs = EXCLUDED.carry_forward_expiry_date_bs,
  updated_by = EXCLUDED.updated_by,
  updated_at = CURRENT_TIMESTAMP
RETURNING id`;
