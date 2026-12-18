/**
 * SQL for P2-4 final settlements: list/detail reads, insert snapshot, lock and
 * finalize transition.
 */
export const HR_FINAL_SETTLEMENT_COLUMNS = `f.id,
  f.settlement_no AS "settlementNo",
  f.employee_id AS "employeeId",
  e.employee_code AS "employeeCode",
  e.name AS "employeeName",
  f.branch_id AS "branchId",
  b.name AS "branchName",
  f.separation_date_ad::text AS "separationDateAD",
  f.separation_date_bs AS "separationDateBS",
  f.joining_date_ad::text AS "joiningDateAD",
  f.joining_date_bs AS "joiningDateBS",
  f.service_years::numeric AS "serviceYears",
  f.basic_monthly::numeric AS "basicMonthly",
  f.notice_days_required AS "noticeDaysRequired",
  f.notice_days_served AS "noticeDaysServed",
  f.notice_shortfall_days AS "noticeShortfallDays",
  f.notice_pay_amount::numeric AS "noticePayAmount",
  f.leave_encash_days::numeric AS "leaveEncashDays",
  f.leave_encash_amount::numeric AS "leaveEncashAmount",
  f.gratuity_amount::numeric AS "gratuityAmount",
  f.other_earnings::numeric AS "otherEarnings",
  f.other_deductions::numeric AS "otherDeductions",
  f.net_settlement::numeric AS "netSettlement",
  f.status,
  f.notes,
  f.finalized_by AS "finalizedBy",
  f.finalized_at AS "finalizedAt",
  f.created_by AS "createdBy",
  f.updated_by AS "updatedBy",
  f.created_at AS "createdAt",
  f.updated_at AS "updatedAt"`;

const HR_FINAL_SETTLEMENT_FROM = `FROM hr_final_settlements f
JOIN employees e ON e.id = f.employee_id
JOIN branches b ON b.id = f.branch_id`;

export interface FinalSettlementListOptions {
  branchId?: string | null;
  branchScope?: string[] | null;
  employeeId?: string | null;
  status?: string | null;
}

export function buildFinalSettlementListQuery(opts: FinalSettlementListOptions = {}) {
  const params: unknown[] = [];
  const conditions: string[] = [];
  if (Array.isArray(opts.branchScope)) {
    if (opts.branchScope.length === 0) {
      conditions.push('FALSE');
    } else {
      params.push(opts.branchScope);
      conditions.push(`f.branch_id = ANY($${params.length}::varchar[])`);
    }
  } else if (opts.branchId) {
    params.push(opts.branchId);
    conditions.push(`f.branch_id = $${params.length}`);
  }
  if (opts.employeeId) {
    params.push(opts.employeeId);
    conditions.push(`f.employee_id = $${params.length}`);
  }
  const status = typeof opts.status === 'string' ? opts.status.trim().toUpperCase() : '';
  if (['DRAFT', 'FINALIZED', 'CANCELLED'].includes(status)) {
    params.push(status);
    conditions.push(`f.status = $${params.length}`);
  }
  const where = conditions.length ? ` WHERE ${conditions.join(' AND ')}` : '';
  return {
    sql: `SELECT ${HR_FINAL_SETTLEMENT_COLUMNS}
${HR_FINAL_SETTLEMENT_FROM}${where}
ORDER BY (f.status = 'DRAFT') DESC, f.separation_date_ad DESC, e.employee_code ASC, f.id ASC
LIMIT 2000`,
    params,
  };
}

export const HR_FINAL_SETTLEMENT_BY_ID_SQL = `SELECT ${HR_FINAL_SETTLEMENT_COLUMNS}
${HR_FINAL_SETTLEMENT_FROM}
WHERE f.id = $1`;

export const HR_FINAL_SETTLEMENT_LOCK_BY_ID_SQL = `SELECT f.id,
  f.settlement_no AS "settlementNo",
  f.branch_id AS "branchId",
  f.employee_id AS "employeeId",
  e.employee_code AS "employeeCode",
  f.status
FROM hr_final_settlements f
JOIN employees e ON e.id = f.employee_id
WHERE f.id = $1
FOR UPDATE OF f`;

export const HR_FINAL_SETTLEMENT_LIVE_FOR_EMPLOYEE_SQL = `SELECT id,
  settlement_no AS "settlementNo",
  status
FROM hr_final_settlements
WHERE employee_id = $1 AND status <> 'CANCELLED'
LIMIT 1`;

export const HR_FINAL_SETTLEMENT_INSERT_SQL = `INSERT INTO hr_final_settlements (
  id, settlement_no, employee_id, branch_id, separation_date_ad,
  separation_date_bs, joining_date_ad, joining_date_bs, service_years,
  basic_monthly, notice_days_required, notice_days_served,
  notice_shortfall_days, notice_pay_amount, leave_encash_days,
  leave_encash_amount, gratuity_amount, other_earnings, other_deductions,
  net_settlement, status, notes, is_demo, created_by, updated_by
) VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13, $14,
  $15, $16, $17, $18, $19, $20, 'DRAFT', $21, FALSE, $22, $22)
RETURNING id`;

export const HR_FINAL_SETTLEMENT_FINALIZE_SQL = `UPDATE hr_final_settlements SET
  status = 'FINALIZED',
  finalized_by = $2,
  finalized_at = CURRENT_TIMESTAMP,
  updated_by = $2,
  updated_at = CURRENT_TIMESTAMP
WHERE id = $1 AND status = 'DRAFT'
RETURNING id`;
