/**
 * SQL for the leave ledger and the P2-1 leave policy engine.
 *
 * A balance row stores entitlement, adjustment, monthly accrual and the
 * carried-forward grant (with its expiry date) for one employee + leave type +
 * calendar year. Used days are derived from APPROVED requests, and encashed
 * days from `hr_leave_encashments`, so approve/reject/cancel/encash transitions
 * cannot leave a separate counter out of step.
 *
 * Day counting matches `countLeaveDays` in `leavePolicy.service.ts`: a
 * working-days-only type skips weekends and branch holidays, and a half-day
 * flag removes 0.5 day from that boundary date.
 *
 * Requests are branch custody like attendance: the controller intersects the
 * caller's allowed branches on every list and refuses a write outside them. A
 * pending or approved request blocks an overlapping request for the same
 * employee; rejected/cancelled rows stay as history and block nothing.
 */

export const HR_LEAVE_REQUEST_STATUSES = [
  'PENDING',
  'APPROVED',
  'REJECTED',
  'CANCELLED',
] as const;
export type HrLeaveRequestStatus = (typeof HR_LEAVE_REQUEST_STATUSES)[number];

/**
 * Days one APPROVED request spends in a balance year. The expression expects
 * the request alias `r`, the leave-type alias `t` and the balance alias `b`
 * (for the employee key in derived columns).
 */
export function hrLeaveUsedDaysSql(yearExpr: string): string {
  const y = yearExpr;
  return `GREATEST(0,
    CASE WHEN t.working_days_only THEN (
      SELECT COUNT(*)::numeric
      FROM generate_series(
        GREATEST(r.start_date_ad, make_date(${y}, 1, 1)),
        LEAST(r.end_date_ad, make_date(${y}, 12, 31)),
        interval '1 day'
      ) AS d
      WHERE EXTRACT(ISODOW FROM d) < 6
        AND NOT EXISTS (
          SELECT 1 FROM hr_holidays h
          WHERE h.branch_id = r.branch_id
            AND h.holiday_date_ad = d::date
        )
    ) ELSE (LEAST(r.end_date_ad, make_date(${y}, 12, 31))
      - GREATEST(r.start_date_ad, make_date(${y}, 1, 1)) + 1)::numeric END
    - CASE WHEN r.start_half_day
        AND r.start_date_ad >= make_date(${y}, 1, 1)
        AND r.start_date_ad <= make_date(${y}, 12, 31)
        AND (NOT t.working_days_only OR (
          EXTRACT(ISODOW FROM r.start_date_ad) < 6
          AND NOT EXISTS (
            SELECT 1 FROM hr_holidays h
            WHERE h.branch_id = r.branch_id AND h.holiday_date_ad = r.start_date_ad
          )
        ))
      THEN 0.5 ELSE 0 END
    - CASE WHEN r.end_half_day
        AND r.end_date_ad >= make_date(${y}, 1, 1)
        AND r.end_date_ad <= make_date(${y}, 12, 31)
        AND (NOT t.working_days_only OR (
          EXTRACT(ISODOW FROM r.end_date_ad) < 6
          AND NOT EXISTS (
            SELECT 1 FROM hr_holidays h
            WHERE h.branch_id = r.branch_id AND h.holiday_date_ad = r.end_date_ad
          )
        ))
      THEN 0.5 ELSE 0 END
  )`;
}

/**
 * Comp-off days earned in a year: PRESENT earns 1 day and HALF_DAY earns 0.5
 * for attendance recorded on a weekend or a branch holiday. Defaults read the
 * outer balance alias `b`; a standalone query can pass its own employee key.
 */
export function hrLeaveCompOffEarnedSql(yearExpr: string, employeeExpr = 'b.employee_id'): string {
  const y = yearExpr;
  return `COALESCE((
    SELECT SUM(CASE WHEN a.status = 'PRESENT' THEN 1 WHEN a.status = 'HALF_DAY' THEN 0.5 ELSE 0 END)
    FROM hr_attendance a
    WHERE a.employee_id = ${employeeExpr}
      AND a.status IN ('PRESENT', 'HALF_DAY')
      AND a.attendance_date_ad >= make_date(${y}, 1, 1)
      AND a.attendance_date_ad <= make_date(${y}, 12, 31)
      AND (
        EXTRACT(ISODOW FROM a.attendance_date_ad) >= 6
        OR EXISTS (
          SELECT 1 FROM hr_holidays h
          WHERE h.branch_id = a.branch_id AND h.holiday_date_ad = a.attendance_date_ad
        )
      )
  ), 0)::numeric`;
}

export const HR_LEAVE_BALANCE_COLUMNS = `b.id,
  b.employee_id AS "employeeId",
  e.employee_code AS "employeeCode",
  e.name AS "employeeName",
  b.branch_id AS "branchId",
  br.name AS "branchName",
  b.leave_type_id AS "leaveTypeId",
  t.code AS "leaveTypeCode",
  t.name AS "leaveTypeName",
  t.is_paid AS "leaveTypePaid",
  t.encashable AS "leaveTypeEncashable",
  t.is_comp_off AS "leaveTypeCompOff",
  t.half_day_allowed AS "leaveTypeHalfDayAllowed",
  t.working_days_only AS "leaveTypeWorkingDaysOnly",
  b.balance_year AS "balanceYear",
  b.entitlement_days::numeric AS "entitlementDays",
  b.adjustment_days::numeric AS "adjustmentDays",
  b.accrued_days::numeric AS "accruedDays",
  b.carried_forward_days::numeric AS "carriedForwardDays",
  b.carry_forward_expiry_date::text AS "carryForwardExpiryDate",
  (CASE WHEN b.carry_forward_expiry_date IS NOT NULL AND b.carry_forward_expiry_date < CURRENT_DATE
    THEN b.carried_forward_days ELSE 0 END)::numeric AS "expiredCarriedForwardDays",
  (CASE WHEN t.is_comp_off THEN ${hrLeaveCompOffEarnedSql('b.balance_year')} ELSE 0 END)::numeric AS "compOffEarnedDays",
  COALESCE(x.encashed_days, 0)::numeric AS "encashedDays",
  COALESCE(u.used_days, 0)::numeric AS "usedDays",
  (b.entitlement_days + b.adjustment_days + b.accrued_days
    + CASE WHEN b.carry_forward_expiry_date IS NULL OR b.carry_forward_expiry_date >= CURRENT_DATE
        THEN b.carried_forward_days ELSE 0 END
    + CASE WHEN t.is_comp_off THEN ${hrLeaveCompOffEarnedSql('b.balance_year')} ELSE 0 END
    - COALESCE(u.used_days, 0) - COALESCE(x.encashed_days, 0))::numeric AS "remainingDays",
  b.notes,
  b.created_at AS "createdAt",
  b.updated_at AS "updatedAt"`;

const HR_LEAVE_BALANCE_FROM = `FROM hr_leave_balances b
JOIN employees e ON e.id = b.employee_id
JOIN branches br ON br.id = b.branch_id
JOIN hr_leave_types t ON t.id = b.leave_type_id
LEFT JOIN LATERAL (
  SELECT COALESCE(SUM(${hrLeaveUsedDaysSql('b.balance_year')}), 0) AS used_days
  FROM hr_leave_requests r
  WHERE r.employee_id = b.employee_id
    AND r.leave_type_id = b.leave_type_id
    AND r.status = 'APPROVED'
    AND r.start_date_ad <= make_date(b.balance_year, 12, 31)
    AND r.end_date_ad >= make_date(b.balance_year, 1, 1)
) u ON TRUE
LEFT JOIN LATERAL (
  SELECT COALESCE(SUM(le.days), 0) AS encashed_days
  FROM hr_leave_encashments le
  WHERE le.employee_id = b.employee_id
    AND le.leave_type_id = b.leave_type_id
    AND le.encash_year = b.balance_year
) x ON TRUE`;

export const HR_LEAVE_BALANCE_LIST_SQL = `SELECT ${HR_LEAVE_BALANCE_COLUMNS}
${HR_LEAVE_BALANCE_FROM}
WHERE ($1::varchar IS NULL OR b.branch_id = $1)
  AND ($2::varchar[] IS NULL OR b.branch_id = ANY($2::varchar[]))
  AND ($3::integer IS NULL OR b.balance_year = $3)
  AND ($4::varchar IS NULL OR b.employee_id = $4)
  AND ($5::varchar IS NULL OR b.leave_type_id = $5)
ORDER BY b.balance_year DESC, e.employee_code ASC, t.name ASC, b.id ASC
LIMIT 2000`;

export const HR_LEAVE_BALANCE_BY_ID_SQL = `SELECT ${HR_LEAVE_BALANCE_COLUMNS}
${HR_LEAVE_BALANCE_FROM}
WHERE b.id = $1
LIMIT 1`;

/** Locks the balance row an approval or encashment is about to spend against. */
export const HR_LEAVE_BALANCE_BY_KEY_LOCK_SQL = `SELECT
  b.id,
  b.entitlement_days::numeric AS "entitlementDays",
  b.adjustment_days::numeric AS "adjustmentDays",
  b.accrued_days::numeric AS "accruedDays",
  b.carried_forward_days::numeric AS "carriedForwardDays",
  (CASE WHEN b.carry_forward_expiry_date IS NULL OR b.carry_forward_expiry_date >= CURRENT_DATE
    THEN b.carried_forward_days ELSE 0 END)::numeric AS "usableCarriedForwardDays",
  t.is_comp_off AS "isCompOff"
FROM hr_leave_balances b
JOIN hr_leave_types t ON t.id = b.leave_type_id
WHERE b.employee_id = $1 AND b.leave_type_id = $2 AND b.balance_year = $3
FOR UPDATE OF b`;

export const HR_LEAVE_BALANCE_INSERT_SQL = `INSERT INTO hr_leave_balances (
  id, employee_id, branch_id, leave_type_id, balance_year, entitlement_days,
  adjustment_days, notes, is_demo, created_by, updated_by
) VALUES ($1, $2, $3, $4, $5, $6, $7, $8, FALSE, $9, $9)
RETURNING id`;

export const HR_LEAVE_BALANCE_UPDATE_SQL = `UPDATE hr_leave_balances SET
  entitlement_days = $2,
  adjustment_days = $3,
  notes = $4,
  updated_by = $5,
  updated_at = CURRENT_TIMESTAMP
WHERE id = $1
RETURNING id`;

/** Approved days already spent in a year, used for the approval check. */
export const HR_LEAVE_BALANCE_USED_SQL = `SELECT
  COALESCE(SUM(${hrLeaveUsedDaysSql('$3::int')}), 0)::numeric AS "usedDays"
FROM hr_leave_requests r
JOIN hr_leave_types t ON t.id = r.leave_type_id
WHERE r.employee_id = $1
  AND r.leave_type_id = $2
  AND r.status = 'APPROVED'
  AND r.start_date_ad <= make_date($3::int, 12, 31)
  AND r.end_date_ad >= make_date($3::int, 1, 1)`;

/** Encashed days already deducted in a year, used for the approval check. */
export const HR_LEAVE_BALANCE_ENCASHED_SQL = `SELECT
  COALESCE(SUM(days), 0)::numeric AS "encashedDays"
FROM hr_leave_encashments
WHERE employee_id = $1 AND leave_type_id = $2 AND encash_year = $3::int`;

/** Comp-off days earned in a year for one employee, used for the approval check. */
export const HR_LEAVE_COMP_OFF_EARNED_SQL = `SELECT
  ${hrLeaveCompOffEarnedSql('$2::int', '$1::varchar')} AS "earnedDays"`;

export const HR_LEAVE_REQUEST_COLUMNS = `r.id,
  r.request_no AS "requestNo",
  r.employee_id AS "employeeId",
  e.employee_code AS "employeeCode",
  e.name AS "employeeName",
  r.branch_id AS "branchId",
  br.name AS "branchName",
  r.leave_type_id AS "leaveTypeId",
  t.code AS "leaveTypeCode",
  t.name AS "leaveTypeName",
  r.start_date_ad::text AS "startDateAD",
  r.end_date_ad::text AS "endDateAD",
  r.start_date_bs AS "startDateBS",
  r.end_date_bs AS "endDateBS",
  r.days_count::numeric AS "daysCount",
  r.start_half_day AS "startHalfDay",
  r.end_half_day AS "endHalfDay",
  r.reason,
  r.status,
  r.decided_by AS "decidedBy",
  r.decided_at AS "decidedAt",
  r.decision_note AS "decisionNote",
  r.created_by AS "createdBy",
  r.created_at AS "createdAt",
  r.updated_at AS "updatedAt"`;

const HR_LEAVE_REQUEST_FROM = `FROM hr_leave_requests r
JOIN employees e ON e.id = r.employee_id
JOIN branches br ON br.id = r.branch_id
JOIN hr_leave_types t ON t.id = r.leave_type_id`;

export const HR_LEAVE_REQUEST_LIST_SQL = `SELECT ${HR_LEAVE_REQUEST_COLUMNS}
${HR_LEAVE_REQUEST_FROM}
WHERE ($1::varchar IS NULL OR r.branch_id = $1)
  AND ($2::varchar[] IS NULL OR r.branch_id = ANY($2::varchar[]))
  AND ($3::varchar IS NULL OR r.status = $3)
  AND ($4::varchar IS NULL OR r.employee_id = $4)
  AND ($5::date IS NULL OR r.end_date_ad >= $5)
  AND ($6::date IS NULL OR r.start_date_ad <= $6)
ORDER BY r.start_date_ad DESC, e.employee_code ASC, r.id ASC
LIMIT 2000`;

export const HR_LEAVE_REQUEST_BY_ID_SQL = `SELECT ${HR_LEAVE_REQUEST_COLUMNS}
${HR_LEAVE_REQUEST_FROM}
WHERE r.id = $1
LIMIT 1`;

/** Row lock for a decision; the guarded status update follows in the same tx. */
export const HR_LEAVE_REQUEST_LOCK_SQL = `SELECT
  id,
  status,
  branch_id AS "branchId",
  employee_id AS "employeeId",
  leave_type_id AS "leaveTypeId",
  start_date_ad::text AS "startDateAD",
  end_date_ad::text AS "endDateAD",
  days_count::numeric AS "daysCount",
  start_half_day AS "startHalfDay",
  end_half_day AS "endHalfDay"
FROM hr_leave_requests
WHERE id = $1
FOR UPDATE`;

export const HR_LEAVE_REQUEST_OVERLAP_SQL = `SELECT
  id,
  request_no AS "requestNo"
FROM hr_leave_requests
WHERE employee_id = $1
  AND status IN ('PENDING', 'APPROVED')
  AND start_date_ad <= $3
  AND end_date_ad >= $2
LIMIT 1`;

/**
 * Serializes request creation per employee for the transaction, so two
 * simultaneous submits cannot both pass the overlap check. The lock is
 * transaction-scoped and released on commit or rollback.
 */
export const HR_LEAVE_REQUEST_ADVISORY_LOCK_SQL =
  'SELECT pg_advisory_xact_lock(hashtext($1))';

export const HR_LEAVE_REQUEST_INSERT_SQL = `INSERT INTO hr_leave_requests (
  id, request_no, employee_id, branch_id, leave_type_id, start_date_ad,
  end_date_ad, start_date_bs, end_date_bs, days_count, start_half_day,
  end_half_day, reason, status, is_demo, created_by, updated_by
) VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13, 'PENDING', FALSE, $14, $14)
RETURNING id`;

/**
 * Guarded transition: the current status must be one of `$5`, so two clicks on
 * Approve cannot both write a decision.
 */
export const HR_LEAVE_REQUEST_DECIDE_SQL = `UPDATE hr_leave_requests SET
  status = $2,
  decided_by = $3,
  decided_at = CURRENT_TIMESTAMP,
  decision_note = $4,
  updated_by = $3,
  updated_at = CURRENT_TIMESTAMP
WHERE id = $1 AND status = ANY($5::varchar[])
RETURNING id`;
