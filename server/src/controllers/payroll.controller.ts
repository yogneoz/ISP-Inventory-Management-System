/**
 * Payroll HTTP surface: employee master, posted payroll runs, run payment and
 * the employee ledger.
 *
 * The run's amounts are entered or imported — this module deliberately does not
 * calculate salary. What it does guarantee is the ledger contract: a run row,
 * its per-employee lines, one balanced journal with EMPLOYEE subledger rows and
 * the audit row commit together, and a payment clears salary payable in the
 * same way. A closed period, a duplicate branch+period run or an employee
 * already paid for the month refuses the whole write, leaving nothing behind.
 *
 * Branch scope is resolved from the session, never trusted from the body alone.
 * The app-level guard already covers `/employees/:id` and `/payroll-runs/:id`;
 * the controller repeats the check so a future route registration cannot widen
 * payroll silently.
 */
import { businessDateAD } from '../../../shared/businessDate';
import { custodyHeldSentence, readEmployeeStockCustody } from '../models/employeeStock.repo';
import crypto from 'crypto';
import type { Response } from 'express';
import { rememberSessionVersion } from '../state/sessionVersion';
import {
  getPgConnected,
  permissionMatrix,
  pgPool,
  setUsers,
  users,
  withReplaced,
  userPermissionOverrides,
  userPermissionSetGrants,
} from '../app';
import { effectivePermission } from '../services/permissionOverrides.service';
import { withTransaction } from '../db/transactions';
import { logAuditEvent } from '../services/audit.service';
import { HR_EMPLOYEE_PII_FIELDS, logSensitiveAccess } from '../services/hrPrivacy.service';
import { getUserFromReq, hashPassword } from '../middleware/auth';
import { allowedBranchScope } from '../middleware/branchScope';
import { ApiError } from '../errors/ApiError';
import { BRANCH_EXISTS_SQL } from '../models/accounting.repo';
import {
  EMPLOYEE_BY_CODE_SQL,
  EMPLOYEE_BY_ID_SQL,
  EMPLOYEE_INSERT_SQL,
  EMPLOYEE_LINKED_TO_USER_SQL,
  EMPLOYEE_LEDGER_ACCOUNT_BALANCES_SQL,
  EMPLOYEE_LEDGER_ENTRIES_SQL,
  EMPLOYEE_LEDGER_UNLINKED_COUNT_SQL,
  EMPLOYEE_LOCK_BY_ID_SQL,
  EMPLOYEE_MANAGER_BY_ID_SQL,
  EMPLOYEE_MANAGER_CHAIN_SQL,
  EMPLOYEE_SET_BRANCH_SQL,
  EMPLOYEE_SET_USER_SQL,
  EMPLOYEE_PROFILE_PHOTO_SQL,
  EMPLOYEE_SET_DEFAULT_COST_CENTER_SQL,
  EMPLOYEE_UPDATE_SQL,
  EMPLOYEE_USER_OPTIONS_SQL,
  HR_USER_BY_ID_SQL,
  EMPLOYEES_BY_IDS_SQL,
  PAYROLL_BRANCH_DEFAULT_COST_CENTER_SQL,
  PAYROLL_COST_CENTER_FOR_BRANCH_SQL,
  PAYROLL_COST_CENTERS_BY_BRANCH_SQL,
  PAYROLL_EMPLOYEE_PERIOD_CONFLICTS_SQL,
  PAYROLL_LINES_BY_RUN_SQL,
  PAYROLL_LINES_FOR_OUTPUT_SQL,
  PAYROLL_LINE_ADD_PAID_SQL,
  PAYROLL_LINE_INSERT_SQL,
  PAYROLL_JOURNALS_BY_SOURCE_SQL,
  PAYROLL_RUN_BY_BRANCH_PERIOD_SQL,
  PAYROLL_RUN_BY_ID_SQL,
  PAYROLL_RUN_DELETE_DRAFT_SQL,
  PAYROLL_RUN_DRAFT_INSERT_SQL,
  PAYROLL_RUN_INSERT_SQL,
  PAYROLL_RUN_LOCK_ROW_SQL,
  PAYROLL_RUN_LOCK_SQL,
  PAYROLL_RUN_RECORD_PARTIAL_PAYMENT_SQL,
  PAYROLL_RUN_SET_APPROVED_SQL,
  PAYROLL_RUN_SET_JOURNAL_SQL,
  PAYROLL_RUN_SET_PAID_SQL,
  PAYROLL_RUN_SET_POSTED_SQL,
  PAYROLL_YTD_EMPLOYEE_TOTALS_SQL,
  BRANCH_NAME_BY_ID_SQL,
  buildEmployeeListQuery,
  buildEmployeePickerQuery,
  buildPayrollPostingsQuery,
  buildPayrollRunListQuery,
  employeeInsertParams,
  payrollDraftInsertParams,
  payrollLineInsertParams,
  payrollRunInsertParams,
} from '../models/payroll.repo';
import {
  HR_BRANCH_TRANSFER_BY_ID_SQL,
  HR_BRANCH_TRANSFER_DECIDE_SQL,
  HR_BRANCH_TRANSFER_INSERT_SQL,
  HR_BRANCH_TRANSFER_LOCK_BY_ID_SQL,
  HR_BRANCH_TRANSFER_PENDING_FOR_EMPLOYEE_SQL,
} from '../models/hrEmployeeBranchTransfers.repo';
import { USER_INSERT_TEMP_PASSWORD_SQL } from '../models/admin.repo';
import { USER_RESTORE_SQL, USER_SUSPEND_SQL } from '../models/auth.repo';
import {
  HR_PAYROLL_ADJUSTMENTS_BY_BRANCH_PERIOD_SQL,
  HR_PAYROLL_INPUT_LIST_SQL,
} from '../models/hrPayrollInputs.repo';
import { HR_EMPLOYEE_ACTIVE_LOANS_FOR_PERIOD_SQL } from '../models/hrEmployeeLoans.repo';
import { applyPayrollLoanRecoveries } from '../services/payrollLoanRecovery.service';
import {
  HR_SALARY_COMPONENTS_BY_SALARY_IDS_SQL,
  HR_SALARY_EFFECTIVE_LIST_SQL,
  HR_SALARY_SET_EMPLOYEE_FLAGS_SQL,
  HR_SALARY_SSF_ELIGIBILITY_BY_IDS_SQL,
} from '../models/hrSalary.repo';
import {
  HR_STATUTORY_CONFIG_BY_YEAR_SQL,
  HR_STATUTORY_FISCAL_YEAR_FOR_DATE_SQL,
  HR_STATUTORY_SLABS_BY_CONFIG_IDS_SQL,
} from '../models/hrStatutory.repo';
import {
  isAccountingDate,
  isUniqueViolation,
  periodBounds,
  periodKeyForDate,
} from '../services/accounting.service';
import {
  postPayrollPaymentJournal,
  postPayrollRunJournal,
  type PayrollPostingLine,
} from '../services/payrollPosting.service';
import {
  buildOffCycleDraft,
  buildPayrollDraft,
  type PayrollDraftStructure,
} from '../services/payrollDraft.service';
import {
  HR_PAYROLL_POLICY_BY_BRANCH_SQL,
  HR_PAYROLL_SCHEDULE_MARK_APPLIED_SQL,
  HR_PAYROLL_SCHEDULE_PENDING_FOR_PERIOD_SQL,
  HR_PAYROLL_SCHEDULE_RESET_FOR_RUN_SQL,
  HR_PAYROLL_WORKING_DAYS_SQL,
} from '../models/payrollRules.repo';
import {
  buildPayrollBankFile,
  buildPayrollOutput,
  buildPayrollSsfExport,
  buildPayrollTdsCertificates,
  buildPayrollTdsChallan,
  buildPayrollReconciliation,
  isPayrollOutputReady,
  type PayrollJournalSummary,
  type PayrollOutput,
} from '../services/payrollOutput.service';
import { bsDateOrThrow } from '../utils/bsDate';
import { issueNextDocNumber } from '../utils/docNumber';
import { roundMoney } from '../utils/money';
import {
  resolveOptionalStatementWindow,
  resolveStatementWindow,
  statementWindowJson,
} from '../services/accountingStatements.service';
import { reportingWindowPayload } from '../../../shared/bsReporting';

export interface PayrollScope {
  /** A concrete filter branch; undefined means all branches (global only). */
  branchId?: string;
  /** Allowed branches, or null for a global account. */
  allowed: Set<string> | null;
  /** A branch account with no assigned branch may act on nothing. */
  empty?: boolean;
}

function holdsPermission(req: any, operation: string): boolean {
  const user = req.user || getUserFromReq(req);
  return effectivePermission(
    user,
    operation,
    permissionMatrix,
    userPermissionOverrides,
    userPermissionSetGrants
  );
}

/** HR prepares the month; a payroll manager (or the legacy HR grant) may do it. */
function requirePrepare(req: any): void {
  if (!holdsPermission(req, 'hr-employee-manage') && !holdsPermission(req, 'gl-payroll-manage')) {
    throw new ApiError(
      403,
      'Payroll preparation requires the HR employee-manage or payroll-manage permission.'
    );
  }
}

/**
 * Run reads are Finance (gl-view) or the HR/payroll manager grants. HR must be
 * able to see and follow the draft it prepared; approval stays Finance-only.
 */
export function requirePayrollRead(req: any): void {
  if (
    !holdsPermission(req, 'gl-view') &&
    !holdsPermission(req, 'hr-employee-manage') &&
    !holdsPermission(req, 'gl-payroll-manage')
  ) {
    throw new ApiError(403, 'Payroll run reads require the ledger-view or payroll-manage permission.');
  }
}

/** Approval, posting and payment are Finance controls, never HR controls. */
function requirePost(req: any): void {
  if (!holdsPermission(req, 'gl-payroll-post')) {
    throw new ApiError(403, 'Payroll approval and posting require the payroll-post permission.');
  }
}

function text(value: unknown, max: number): string {
  return typeof value === 'string' ? value.trim().slice(0, max) : '';
}

function actorOf(req: any): string | null {
  const user = getUserFromReq(req);
  return user.email || user.name || null;
}

function requireDb(): void {
  if (!getPgConnected()) throw new ApiError(503, 'PostgreSQL is unavailable.');
}

/** The branch filter this request may use; writes a 403 and returns null when not. */
export function resolveScope(req: any, res: Response): PayrollScope | null {
  const user = req.user;
  if (!user) {
    res.status(401).json({ message: 'Unauthorized: Authentication required' });
    return null;
  }
  const raw = text(req.query?.branchId ?? req.body?.branchId, 50);
  const allowed = allowedBranchScope(user);
  if (!allowed) {
    return { branchId: raw && raw !== 'ALL' ? raw : undefined, allowed: null };
  }
  if (allowed.size === 0) return { empty: true, allowed };
  if (raw === 'ALL') {
    res.status(403).json({ message: 'Forbidden: branch users cannot access all branches.' });
    return null;
  }
  if (raw && !allowed.has(raw)) {
    res.status(403).json({ message: 'Forbidden: this account is not authorized for the requested branch.' });
    return null;
  }
  return { branchId: raw || user.branchId || [...allowed][0], allowed };
}

function assertInScope(scope: PayrollScope, branchId: string, res: Response): boolean {
  if (scope.allowed && !scope.allowed.has(branchId)) {
    res.status(403).json({ message: 'Forbidden: this record belongs to another branch.' });
    return false;
  }
  return true;
}

function nonNegativeAmount(value: unknown, field: string): number {
  const parsed = roundMoney(Number(value));
  if (!Number.isFinite(parsed) || parsed < 0) {
    throw new ApiError(400, `${field} must be a non-negative amount.`);
  }
  if (parsed > 99_999_999_999.99) throw new ApiError(400, `${field} exceeds the ledger limit.`);
  return parsed;
}

type PayrollPolicySnapshot = {
  prorationBasis: 'CALENDAR_DAYS' | 'WORKING_DAYS' | 'FIXED_30';
  overtimeEnabled: boolean;
  overtimeMultiplier: number;
  overtimeCapHours: number | null;
};

/** Row or defaults for a branch with no saved payroll policy. */
function normalizePayrollPolicy(row: any): PayrollPolicySnapshot {
  const basisRaw = String(row?.prorationBasis || '');
  const prorationBasis: PayrollPolicySnapshot['prorationBasis'] = [
    'CALENDAR_DAYS',
    'WORKING_DAYS',
    'FIXED_30',
  ].includes(basisRaw)
    ? (basisRaw as PayrollPolicySnapshot['prorationBasis'])
    : 'CALENDAR_DAYS';
  const multiplier = Number(row?.overtimeMultiplier);
  const capRaw = row?.overtimeCapHours;
  const cap = capRaw === null || capRaw === undefined ? null : Number(capRaw);
  return {
    prorationBasis,
    overtimeEnabled: row ? Boolean(row.overtimeEnabled) : true,
    overtimeMultiplier: Number.isFinite(multiplier) && multiplier >= 0 ? multiplier : 1,
    overtimeCapHours: cap !== null && Number.isFinite(cap) ? cap : null,
  };
}

/**
 * SSF-eligible employees pay no separate TDS: their SSF contribution already
 * includes salary tax. Generated drafts enforce this in `calculateStatutory`;
 * these guards also cover manual runs and drafts prepared before the rule.
 */
function ssfTdsError(employeeCodes: string[]): ApiError {
  return new ApiError(
    422,
    `TDS cannot be withheld from SSF-eligible employee(s) ${employeeCodes.join(
      ', '
    )}; SSF already includes salary tax.`
  );
}

function tdsNotApplicableError(employeeCodes: string[]): ApiError {
  return new ApiError(
    422,
    `TDS cannot be withheld from employee(s) ${employeeCodes.join(
      ', '
    )} because TDS is not applicable.`
  );
}

async function assertTdsAllowedForLines(client: any, lines: any[]): Promise<void> {
  const taxed = (lines || []).filter((line) => roundMoney(Number(line?.tds)) > 0);
  if (taxed.length === 0) return;
  const employeeIds = [...new Set(taxed.map((line) => String(line.employeeId)))];
  const salaryIds = [
    ...new Set(
      taxed
        .map((line) => line?.salaryId)
        .filter((id): id is string => Boolean(id))
        .map((id) => String(id))
    ),
  ];
  // A transaction client runs one statement at a time, so these stay serial.
  const employeeRows = await client.query(EMPLOYEES_BY_IDS_SQL, [employeeIds]);
  const salaryRows = salaryIds.length
    ? await client.query(HR_SALARY_SSF_ELIGIBILITY_BY_IDS_SQL, [salaryIds])
    : { rows: [] };
  const employeeById = new Map<string, any>(
    employeeRows.rows.map((employee: any) => [String(employee.id), employee])
  );
  const salaryById = new Map<string, any>(
    salaryRows.rows.map((salary: any) => [String(salary.id), salary])
  );
  // A generated line follows its salary structure, which is what the draft
  // calculation used. A manual line has no structure, so the employee master's
  // flags are its only signal. SSF-eligible pay never carries separate TDS,
  // and an employee marked not TDS-applicable must not be withheld either.
  const ssfOffenders: string[] = [];
  const notApplicableOffenders: string[] = [];
  for (const line of taxed) {
    const salary = line?.salaryId ? salaryById.get(String(line.salaryId)) : null;
    const employee = employeeById.get(String(line.employeeId));
    const employeeCode = String(line.employeeCode || line.employeeId);
    if (Boolean(salary ? salary.ssfEligible : employee?.ssfEligible)) {
      ssfOffenders.push(employeeCode);
      continue;
    }
    const tdsApplicable = salary
      ? Boolean(salary.tdsApplicable)
      : Boolean(employee?.tdsApplicable ?? true);
    if (!tdsApplicable) notApplicableOffenders.push(employeeCode);
  }
  if (ssfOffenders.length > 0) throw ssfTdsError(ssfOffenders);
  if (notApplicableOffenders.length > 0) {
    throw tdsNotApplicableError(notApplicableOffenders);
  }
}

function optionalDate(value: unknown, field: string): string | null {
  if (value === undefined || value === null || value === '') return null;
  const date = text(value, 10);
  if (!isAccountingDate(date)) throw new ApiError(400, `${field} must be a real date in YYYY-MM-DD form.`);
  return date;
}

function normalizeEmployeeCode(value: unknown): string {
  const code = text(value, 50).toUpperCase();
  if (!/^[A-Z0-9][A-Z0-9._/-]{0,49}$/.test(code)) {
    throw new ApiError(400, 'Employee code must be 1–50 letters, digits, dots, dashes, slashes or underscores.');
  }
  return code;
}

function optionalText(value: unknown, max: number): string | null {
  const parsed = text(value, max);
  return parsed || null;
}

/**
 * ACC-5: an employee default is an analytical dimension owned by HR, but it
 * must be a real active centre for the employee's branch (or a shared centre).
 * The same resolver is used by create, edit and the payroll posting path.
 */
async function employeeDefaultCostCenter(
  client: any,
  branchId: string,
  value: unknown
): Promise<string | null> {
  const id = optionalText(value, 50);
  if (!id) return null;
  const row = (await client.query(PAYROLL_COST_CENTER_FOR_BRANCH_SQL, [id, branchId])).rows[0];
  if (!row) {
    throw new ApiError(
      400,
      'The default cost centre must be an active centre for this employee branch (or a shared centre).'
    );
  }
  return id;
}

/** Optional non-negative money value; an empty value means "not supplied". */
function optionalAmount(value: unknown, field: string): number | null {
  if (value === undefined || value === null || value === '') return null;
  const parsed = roundMoney(Number(value));
  if (!Number.isFinite(parsed) || parsed < 0) {
    throw new ApiError(400, `${field} must be a non-negative amount.`);
  }
  if (parsed > 99_999_999_999.99) throw new ApiError(400, `${field} exceeds the ledger limit.`);
  return parsed;
}

/** Reads a boolean flag while leaving an omitted field as "not supplied". */
function optionalBoolean(value: unknown): boolean | null {
  return typeof value === 'boolean' ? value : null;
}

/**
 * Full employee detail requires the manage grant. The legacy payroll grant is
 * explicitly treated as full access so existing payroll managers keep working;
 * `hr-employee-view` on its own never reveals the fields above.
 */
export function seesFullEmployeePii(req: any): boolean {
  const user = req.user || getUserFromReq(req);
  return (
    effectivePermission(
      user,
      'hr-employee-manage',
      permissionMatrix,
      userPermissionOverrides,
      userPermissionSetGrants
    ) ||
    effectivePermission(
      user,
      'gl-payroll-manage',
      permissionMatrix,
      userPermissionOverrides,
      userPermissionSetGrants
    )
  );
}

function presentEmployee(req: any, employee: any): any {
  if (!employee || seesFullEmployeePii(req)) return employee;
  const masked = { ...employee };
  for (const field of HR_EMPLOYEE_PII_FIELDS) masked[field] = null;
  return masked;
}

/** A login account can be linked to only one employee, and must exist. */
async function assertEmployeeUserLinkable(
  client: any,
  userId: string,
  employeeId: string
): Promise<void> {
  if (!(await client.query(HR_USER_BY_ID_SQL, [userId])).rows[0]) {
    throw new ApiError(400, `User account ${userId} does not exist.`);
  }
  const linked = (await client.query(EMPLOYEE_LINKED_TO_USER_SQL, [userId, employeeId])).rows[0];
  if (linked) {
    throw new ApiError(409, `That user account is already linked to employee ${linked.employeeCode}.`);
  }
}

/** Reporting managers must be active, in the same branch, and free of cycles. */
async function assertReportingManager(
  client: any,
  managerId: string | null,
  employee: { id?: string; branchId: string }
): Promise<void> {
  if (!managerId) return;
  if (employee.id && managerId === employee.id) {
    throw new ApiError(400, 'An employee cannot report to themselves.');
  }
  const manager = (await client.query(EMPLOYEE_MANAGER_BY_ID_SQL, [managerId])).rows[0];
  if (!manager) throw new ApiError(400, 'Reporting manager does not exist.');
  if (!manager.isActive) throw new ApiError(400, 'Reporting manager must be an active employee.');
  if (String(manager.branchId) !== String(employee.branchId)) {
    throw new ApiError(400, 'Reporting manager must be in the same branch as the employee.');
  }
  if (employee.id) {
    const cycle = (
      await client.query(EMPLOYEE_MANAGER_CHAIN_SQL, [managerId, employee.id])
    ).rows[0];
    if (cycle) throw new ApiError(400, 'Reporting manager would create a reporting cycle.');
  }
}

/**
 * Today's AD date in Nepal, compared lexically with the stored YYYY-MM-DD
 * values. A separation date only closes employment once it has arrived: a
 * future contract end is not a separation yet.
 */
function todayAd(): string {
  return businessDateAD();
}

/** Every login created from an employee record starts on HR Self Service. */
const STAFF_LOGIN_ROLE = 'HR_SELF_SERVICE';

interface EmployeeLoginHandoff {
  email: string;
  role: string;
  temporaryPassword: string;
}

/**
 * Creates the login that belongs to this employee, in the employee's own
 * transaction. The account starts on a one-time password that HR reads once and
 * hands over; `must_change_password` blocks every screen but the password
 * change until the employee replaces it, so no administrator ever knows the
 * credential in use.
 */
async function createEmployeeLogin(
  client: any,
  req: any,
  target: { id: string; name: string; branchId: string; internalEmail?: string | null; personalEmail?: string | null }
): Promise<EmployeeLoginHandoff> {
  const existing = (await client.query(EMPLOYEE_BY_ID_SQL, [target.id])).rows[0];
  if (existing?.userId) {
    throw new ApiError(409, `${existing.employeeCode} already has a login. Use the linked account instead.`);
  }
  if (existing && existing.isActive === false) {
    throw new ApiError(400, 'Reactivate the employee before creating a login for them.');
  }
  const email = String(target.internalEmail || target.personalEmail || '')
    .trim()
    .toLowerCase();
  if (!email) {
    throw new ApiError(400, 'Add an internal or personal e-mail before creating a login.');
  }
  const temporaryPassword = crypto.randomBytes(12).toString('base64url').slice(0, 14);
  const userId = `usr-${crypto.randomUUID()}`;
  try {
    await client.query(USER_INSERT_TEMP_PASSWORD_SQL, [
      userId,
      email,
      hashPassword(temporaryPassword),
      target.name,
      STAFF_LOGIN_ROLE,
      target.branchId,
      [target.branchId],
    ]);
  } catch (err: any) {
    if (err?.code === '23505') throw new ApiError(409, `A login already exists for ${email}.`);
    throw err;
  }
  await client.query(EMPLOYEE_SET_USER_SQL, [target.id, userId, actorOf(req)]);
  await logAuditEvent(
    req,
    'CREATE_USER',
    'AUTH',
    `Created login ${email} (${STAFF_LOGIN_ROLE}, one-time password) for employee ${existing?.employeeCode || target.id}`,
    target.branchId,
    client
  );
  return { email, role: STAFF_LOGIN_ROLE, temporaryPassword };
}

/**
 * An employee's login follows their employment, in the same transaction as the
 * HR edit: deactivation suspends the account (the session fingerprint covers
 * status, so every token dies with it), reactivation restores it. A deliberate
 * lock or suspension stays: the SQL only moves active → inactive and back.
 */
export async function syncEmployeeLoginStatus(
  client: any,
  req: any,
  employee: any,
  wasActive: boolean
): Promise<void> {
  if (!employee?.userId || Boolean(employee.isActive) === Boolean(wasActive)) return;
  const result = await client.query(employee.isActive ? USER_RESTORE_SQL : USER_SUSPEND_SQL, [
    employee.userId,
  ]);
  const row = result.rows[0];
  if (!row) return;
  const idx = users.findIndex((user) => user.id === employee.userId);
  if (idx !== -1) {
    const updated = { ...users[idx], status: row.status } as any;
    setUsers(withReplaced(users, idx, updated));
    await rememberSessionVersion(updated);
  }
  await logAuditEvent(
    req,
    'UPDATE_USER',
    'AUTH',
    `${employee.isActive ? 'Restored' : 'Suspended'} the login of ${employee.employeeCode} ${employee.name} with the employee record`,
    String(employee.branchId),
    client
  );
}

/** GET /api/employees?branchId=&query=&activeOnly=1 */
export async function get_employees(req: any, res: Response): Promise<any> {
  requireDb();
  const scope = resolveScope(req, res);
  if (!scope) return;
  if (scope.empty) return res.json([]);
  const rawBranch = text(req.query?.branchId, 50);
  const options =
    rawBranch && rawBranch !== 'ALL'
      ? { branchId: rawBranch }
      : scope.allowed
        ? { branchScope: [...scope.allowed] }
        : {};
  const { sql, params } = buildEmployeeListQuery({
    ...options,
    query: text(req.query?.query, 100) || null,
    department: text(req.query?.department, 120) || null,
    designation: text(req.query?.designation, 120) || null,
    designationCode: text(req.query?.designationCode, 30) || null,
    workstation: text(req.query?.workstation, 120) || null,
    departmentId: text(req.query?.departmentId, 50) || null,
    designationId: text(req.query?.designationId, 50) || null,
    workstationId: text(req.query?.workstationId, 50) || null,
    activeOnly: String(req.query?.activeOnly ?? '') === '1',
    limit: req.query?.limit ? Number(req.query.limit) : undefined,
  });
  const rows = (await pgPool.query(sql, params)).rows;
  if (rows.length > 0 && seesFullEmployeePii(req)) {
    const logBranch =
      scope.branchId && scope.branchId !== 'ALL'
        ? scope.branchId
        : scope.allowed && scope.allowed.size === 1
          ? [...scope.allowed][0]
          : null;
    await logSensitiveAccess(req, {
      employeeId: null,
      employeeCode: null,
      employeeName: `Bulk employee list (${rows.length} employee${rows.length === 1 ? '' : 's'})`,
      branchId: logBranch,
      accessScope: 'HR',
      fields: [...HR_EMPLOYEE_PII_FIELDS],
      source: 'GET /api/employees',
    });
  }
  return res.json(rows.map((row: any) => presentEmployee(req, row)));
}

/** GET /api/employees/search?branchId=&query=&limit= */
export async function search_employees(req: any, res: Response): Promise<any> {
  requireDb();
  const scope = resolveScope(req, res);
  if (!scope) return;
  if (scope.empty) return res.json([]);
  const rawBranch = text(req.query?.branchId, 50);
  const options =
    rawBranch && rawBranch !== 'ALL'
      ? { branchId: rawBranch }
      : scope.allowed
        ? { branchScope: [...scope.allowed] }
        : {};
  const { sql, params } = buildEmployeePickerQuery({
    ...options,
    query: text(req.query?.query, 100) || null,
    limit: req.query?.limit ? Number(req.query.limit) : undefined,
  });
  return res.json((await pgPool.query(sql, params)).rows);
}

/** GET /api/employees/user-options — active accounts available for linking. */
export async function get_employeeUserOptions(_req: any, res: Response): Promise<any> {
  requireDb();
  return res.json((await pgPool.query(EMPLOYEE_USER_OPTIONS_SQL)).rows);
}

/** GET /api/employees/:id — the employee detail read, masked for hr-view-only. */
export async function get_employee(req: any, res: Response): Promise<any> {
  requireDb();
  const scope = resolveScope(req, res);
  if (!scope) return;
  if (scope.empty) throw new ApiError(404, 'Employee not found.');
  const id = text(req.params?.id, 50);
  if (!id) throw new ApiError(400, 'An employee id is required.');

  const employee = (await pgPool.query(EMPLOYEE_BY_ID_SQL, [id])).rows[0];
  if (!employee) throw new ApiError(404, 'Employee not found.');
  if (!assertInScope(scope, String(employee.branchId), res)) return;
  if (seesFullEmployeePii(req)) {
    await logSensitiveAccess(req, {
      employeeId: String(employee.id),
      employeeCode: employee.employeeCode,
      employeeName: employee.name,
      branchId: String(employee.branchId),
      accessScope: 'HR',
      fields: [...HR_EMPLOYEE_PII_FIELDS],
      source: 'GET /api/employees/:id',
    });
  }
  return res.json(presentEmployee(req, employee));
}

/** POST /api/employees */
export async function post_employee(req: any, res: Response): Promise<any> {
  requireDb();
  if (
    Object.prototype.hasOwnProperty.call(req.body || {}, 'loginRole') &&
    req.body.loginRole !== 'HR_SELF_SERVICE'
  ) {
    throw new ApiError(400, 'A staff login always starts with HR Self Service. Change the role through User Access & Role Administration.');
  }
  const scope = resolveScope(req, res);
  if (!scope) return;
  if (scope.empty) throw new ApiError(403, 'This account is not assigned to any branch.');

  const employeeCode = normalizeEmployeeCode(req.body?.employeeCode);
  const userId = optionalText(req.body?.userId, 50);
  const name = text(req.body?.name, 200);
  const branchId = text(req.body?.branchId, 50);
  if (!name) throw new ApiError(400, 'Employee name is required.');
  if (!branchId || branchId === 'ALL') throw new ApiError(400, 'A concrete branch is required for an employee.');
  if (!assertInScope(scope, branchId, res)) return;
  const joiningDateAD = optionalDate(req.body?.joiningDateAD, 'Joining date');
  const probationEndAD = optionalDate(req.body?.probationEndAD, 'Probation end');
  const reportingManagerId = optionalText(req.body?.reportingManagerId, 50);
  const separationDateAD = optionalDate(req.body?.separationDateAD, 'Separation date');
  const ssfEligible = optionalBoolean(req.body?.ssfEligible) ?? false;
  const tdsApplicable = ssfEligible
    ? false
    : (optionalBoolean(req.body?.tdsApplicable) ?? true);
  if (joiningDateAD && probationEndAD && probationEndAD < joiningDateAD) {
    throw new ApiError(400, 'Probation end date must be on or after the joining date.');
  }
  if (joiningDateAD && separationDateAD && separationDateAD < joiningDateAD) {
    throw new ApiError(400, 'Separation date must be on or after the joining date.');
  }

  let employeeLogin: EmployeeLoginHandoff | null = null;
  const employee = await withTransaction(async (client) => {
    if (!(await client.query(BRANCH_EXISTS_SQL, [branchId])).rows[0]) {
      throw new ApiError(400, `Branch ${branchId} does not exist.`);
    }
    await assertReportingManager(client, reportingManagerId, { branchId });
    const defaultCostCenterId = await employeeDefaultCostCenter(
      client,
      branchId,
      req.body?.defaultCostCenterId
    );
    if ((await client.query(EMPLOYEE_BY_CODE_SQL, [employeeCode])).rows[0]) {
      throw new ApiError(409, `Employee code ${employeeCode} already exists.`);
    }
    if (userId) await assertEmployeeUserLinkable(client, userId, '');
    const id = `emp-${crypto.randomUUID()}`;
    const created = (
      await client.query(
        EMPLOYEE_INSERT_SQL,
        employeeInsertParams({
          id,
          employeeCode,
          name,
          branchId,
          userId,
          department: optionalText(req.body?.department, 120),
          designation: optionalText(req.body?.designation, 120),
          panNumber: optionalText(req.body?.panNumber, 50),
          ssfNumber: optionalText(req.body?.ssfNumber, 50),
          bankAccount: optionalText(req.body?.bankAccount, 80),
          bankName: optionalText(req.body?.bankName, 150),
          employmentType: optionalText(req.body?.employmentType, 30),
          joiningDateAD,
          dateOfBirthAD: optionalDate(req.body?.dateOfBirthAD, 'Date of birth'),
          contractExpiryAD: optionalDate(req.body?.contractExpiryAD, 'Contract expiry'),
          probationEndAD,
          reportingManagerId,
          separationDateAD,
          designationCode: optionalText(req.body?.designationCode, 30),
          workStation: optionalText(req.body?.workStation, 150),
          address: optionalText(req.body?.address, 500),
          personalContact: optionalText(req.body?.personalContact, 30),
          emergencyContactPerson: optionalText(req.body?.emergencyContactPerson, 150),
          emergencyContactNumber: optionalText(req.body?.emergencyContactNumber, 30),
          internalEmail: optionalText(req.body?.internalEmail, 150),
          personalEmail: optionalText(req.body?.personalEmail, 150),
          monthlySalary: optionalAmount(req.body?.monthlySalary, 'Monthly salary'),
          ssfEligible,
          tdsApplicable,
          defaultCostCenterId,
          // A record created with a separation date that has already passed
          // starts closed: the person is no longer employed, so the login (if
          // any) must not start open. A future contract end stays employed.
          isActive:
            separationDateAD && separationDateAD <= todayAd() && req.body?.isActive !== true
              ? false
              : typeof req.body?.isActive === 'boolean'
                ? req.body.isActive
                : true,
          createdBy: actorOf(req),
        })
      )
    ).rows[0];
    await logAuditEvent(
      req,
      'CREATE_EMPLOYEE',
      'ACCOUNTING',
      `Created employee ${created.employeeCode} ${created.name} at ${branchId}`,
      branchId,
      client
    );
    if (req.body?.createLogin === true) {
      employeeLogin = await createEmployeeLogin(client, req, created);
    }
    return created;
  }).catch((err) => {
    if (isUniqueViolation(err)) throw new ApiError(409, `Employee code ${employeeCode} already exists.`);
    throw err;
  });
  return res.status(201).json({ ...employee, login: employeeLogin });
}

/** Mirrors the client's PROFILE_PHOTO_MAX_BYTES; the self-service route enforces the same limit. */
const EMPLOYEE_PHOTO_MAX_BYTES = 150 * 1024;
const EMPLOYEE_PHOTO_DATA_URL = /^data:image\/(jpeg|png|webp);base64,[A-Za-z0-9+/]+={0,2}$/;

/** PATCH /api/employees/:id */
export async function patch_employee(req: any, res: Response): Promise<any> {
  requireDb();
  if (
    Object.prototype.hasOwnProperty.call(req.body || {}, 'loginRole') &&
    req.body.loginRole !== 'HR_SELF_SERVICE'
  ) {
    throw new ApiError(400, 'A staff login role is changed in User Access & Role Administration, not on the employee record.');
  }
  const scope = resolveScope(req, res);
  if (!scope) return;
  const id = text(req.params?.id, 50);
  if (!id) throw new ApiError(400, 'An employee id is required.');

  const employee = await withTransaction(async (client) => {
    const existing = (await client.query(EMPLOYEE_BY_ID_SQL, [id])).rows[0];
    if (!existing) throw new ApiError(404, 'Employee not found.');
    if (!assertInScope(scope, String(existing.branchId), res)) return null;

    const has = (key: string) => Object.prototype.hasOwnProperty.call(req.body || {}, key);
    const requestedSsfEligible = has('ssfEligible')
      ? optionalBoolean(req.body.ssfEligible)
      : null;
    const requestedTdsApplicable = has('tdsApplicable')
      ? optionalBoolean(req.body.tdsApplicable)
      : null;
    const nextSsfEligible = requestedSsfEligible ?? Boolean(existing.ssfEligible);
    const nextTdsApplicable = nextSsfEligible
      ? false
      : (requestedTdsApplicable ?? Boolean(existing.tdsApplicable));
    // Branch Management is the only source for a branch id, but an ordinary
    // edit may not move an employee: that requires the transfer request and a
    // manager's approval. A same-branch value remains a harmless no-op.
    const requestedBranchId = has('branchId') ? optionalText(req.body.branchId, 50) : null;
    if (has('branchId')) {
      if (!requestedBranchId) throw new ApiError(400, 'Choose the branch this employee belongs to.');
      if (!assertInScope(scope, requestedBranchId, res)) return null;
      const targetBranch = await client.query(BRANCH_EXISTS_SQL, [requestedBranchId]);
      if (!targetBranch.rows[0]) {
        throw new ApiError(400, `Unknown branch '${requestedBranchId}'.`);
      }
      if (requestedBranchId !== String(existing.branchId)) {
        throw new ApiError(
          400,
          'Branch changes require the transfer process and manager approval.'
        );
      }
    }
    // Photo first: this statement is what can set NULL, and the COALESCE update
    // below then returns the stored row with the new picture already in it.
    let defaultCostCenterId: string | null = null;
    if (has('defaultCostCenterId')) {
      defaultCostCenterId = await employeeDefaultCostCenter(
        client,
        String(existing.branchId),
        req.body.defaultCostCenterId
      );
    }
    if (has('profilePhoto')) {
      const raw = req.body.profilePhoto;
      if (raw !== null && raw !== undefined) {
        if (typeof raw !== 'string' || !EMPLOYEE_PHOTO_DATA_URL.test(raw)) {
          throw new ApiError(400, 'The profile photo must be a JPEG, PNG or WebP data URL.');
        }
        const base64 = raw.slice(raw.indexOf(',') + 1);
        const padding = base64.endsWith('==') ? 2 : base64.endsWith('=') ? 1 : 0;
        const bytes = Math.floor((base64.length * 3) / 4) - padding;
        if (bytes > EMPLOYEE_PHOTO_MAX_BYTES) {
          throw new ApiError(413, 'The profile photo is larger than 150 KB after resizing.');
        }
      }
      await client.query(EMPLOYEE_PROFILE_PHOTO_SQL, [id, raw ?? null]);
    }

    const nextJoiningDateAD = has('joiningDateAD')
      ? optionalDate(req.body.joiningDateAD, 'Joining date')
      : existing.joiningDateAD;
    const nextProbationEndAD = has('probationEndAD')
      ? optionalDate(req.body.probationEndAD, 'Probation end')
      : existing.probationEndAD;
    if (nextJoiningDateAD && nextProbationEndAD && nextProbationEndAD < nextJoiningDateAD) {
      throw new ApiError(400, 'Probation end date must be on or after the joining date.');
    }
    const nextReportingManagerId = has('reportingManagerId')
      ? optionalText(req.body.reportingManagerId, 50)
      : existing.reportingManagerId;
    if (has('reportingManagerId') && nextReportingManagerId !== existing.reportingManagerId) {
      await assertReportingManager(client, nextReportingManagerId, {
        id,
        branchId: String(existing.branchId),
      });
    }
    const nextSeparationDateAD = has('separationDateAD')
      ? optionalDate(req.body.separationDateAD, 'Separation date')
      : existing.separationDateAD;
    if (nextJoiningDateAD && nextSeparationDateAD && nextSeparationDateAD < nextJoiningDateAD) {
      throw new ApiError(400, 'Separation date must be on or after the joining date.');
    }
    // A separation date closes the employment relationship, so the record is
    // deactivated in the same update — which also suspends the linked login
    // below. An explicit isActive:true in the same request wins, so a date
    // entered by mistake can be corrected without a second call; clearing the
    // date never re-opens access on its own.
    const separated =
      Boolean(nextSeparationDateAD) && nextSeparationDateAD! <= todayAd();
    const requestedActive = typeof req.body?.isActive === 'boolean' ? req.body.isActive : null;
    const nextActive = separated && requestedActive !== true ? false : requestedActive;
    // CUST-H5: a separation date deactivates the employee and suspends the linked
    // login. Doing that while units are still in their custody strands the stock
    // with a person the system no longer treats as employed, and the offboarding
    // checklist that owns the return is a different document. The same read the
    // completion gate uses refuses this update, inside this transaction, so the
    // separation date is either written with a clean ledger or not at all.
    if (separated && nextActive === false) {
      const custody = await readEmployeeStockCustody(id, { client, forUpdate: true });
      if (custody.units > 0 || custody.deviceSerials.length > 0) {
        throw new ApiError(
          409,
          `${custodyHeldSentence(custody)} Clear the custody from My Stock (or the employee profile) ` +
            'before recording the separation date.',
          { code: 'EMPLOYEE_STOCK_HELD' }
        );
      }
    }
    let updated = (
      await client.query(EMPLOYEE_UPDATE_SQL, [
        id,
        has('name') ? text(req.body.name, 200) || null : null,
        has('department') ? optionalText(req.body.department, 120) : null,
        has('designation') ? optionalText(req.body.designation, 120) : null,
        has('panNumber') ? optionalText(req.body.panNumber, 50) : null,
        has('ssfNumber') ? optionalText(req.body.ssfNumber, 50) : null,
        has('bankAccount') ? optionalText(req.body.bankAccount, 80) : null,
        nextActive,
        has('bankName') ? optionalText(req.body.bankName, 150) : null,
        has('employmentType') ? optionalText(req.body.employmentType, 30) : null,
        has('joiningDateAD') ? optionalDate(req.body.joiningDateAD, 'Joining date') : null,
        has('dateOfBirthAD') ? optionalDate(req.body.dateOfBirthAD, 'Date of birth') : null,
        has('contractExpiryAD') ? optionalDate(req.body.contractExpiryAD, 'Contract expiry') : null,
        has('designationCode') ? optionalText(req.body.designationCode, 30) : null,
        has('workStation') ? optionalText(req.body.workStation, 150) : null,
        has('address') ? optionalText(req.body.address, 500) : null,
        has('personalContact') ? optionalText(req.body.personalContact, 30) : null,
        has('emergencyContactPerson') ? optionalText(req.body.emergencyContactPerson, 150) : null,
        has('emergencyContactNumber') ? optionalText(req.body.emergencyContactNumber, 30) : null,
        has('internalEmail') ? optionalText(req.body.internalEmail, 150) : null,
        has('personalEmail') ? optionalText(req.body.personalEmail, 150) : null,
        has('monthlySalary') ? optionalAmount(req.body.monthlySalary, 'Monthly salary') : null,
        nextSsfEligible,
        actorOf(req),
        has('separationDateAD'),
        nextSeparationDateAD,
        has('probationEndAD'),
        nextProbationEndAD,
        has('reportingManagerId'),
        nextReportingManagerId,
        nextTdsApplicable,
      ])
    ).rows[0];
    if (has('ssfEligible') || has('tdsApplicable')) {
      // The employee profile is the employee-level statutory control. Keep
      // every existing salary structure in step so regular payroll, off-cycle
      // payroll, manual runs and the statutory preview all agree.
      await client.query(HR_SALARY_SET_EMPLOYEE_FLAGS_SQL, [
        id,
        nextSsfEligible,
        nextTdsApplicable,
        actorOf(req),
      ]);
    }
    if (has('defaultCostCenterId')) {
      updated = (
        await client.query(EMPLOYEE_SET_DEFAULT_COST_CENTER_SQL, [
          id,
          defaultCostCenterId,
          actorOf(req),
        ])
      ).rows[0];
    }
    if (has('userId')) {
      const userId = optionalText(req.body.userId, 50);
      if (userId) await assertEmployeeUserLinkable(client, userId, id);
      updated = (await client.query(EMPLOYEE_SET_USER_SQL, [id, userId, actorOf(req)])).rows[0];
      await logAuditEvent(
        req,
        userId ? 'LINK_EMPLOYEE_USER' : 'UNLINK_EMPLOYEE_USER',
        'ACCOUNTING',
        `${userId ? 'Linked' : 'Unlinked'} employee ${updated.employeeCode} ${updated.name}${userId ? ` to user ${userId}` : ''}`,
        String(updated.branchId),
        client
      );
    }
    await logAuditEvent(
      req,
      'UPDATE_EMPLOYEE',
      'ACCOUNTING',
      `Updated employee ${updated.employeeCode} ${updated.name} (${updated.isActive ? 'active' : 'inactive'})`,
      String(updated.branchId),
      client
    );
    await syncEmployeeLoginStatus(client, req, updated, existing.isActive);
    const login =
      req.body?.createLogin === true
        ? await createEmployeeLogin(client, req, {
            ...updated,
            internalEmail: updated.internalEmail ?? req.body?.internalEmail,
          })
        : null;
    return { row: updated, login };
  });
  if (!employee) return; // assertInScope already wrote the 403
  return res.json({ ...employee.row, login: employee.login });
}

/**
 * POST /api/employees/:id/transfer
 *
 * Stage one of the transfer process: HR records a PENDING request with the
 * Branch Management destination, effective date and reason. The employee does
 * not move until an authorized manager decides the request.
 */
export async function transfer_employee(req: any, res: Response): Promise<any> {
  requireDb();
  const scope = resolveScope(req, res);
  if (!scope) return;
  const id = text(req.params?.id, 50);
  if (!id) throw new ApiError(400, 'An employee id is required.');

  const targetBranchId = optionalText(req.body?.branchId, 50);
  if (!targetBranchId) throw new ApiError(400, 'Choose the destination branch.');
  if (!assertInScope(scope, targetBranchId, res)) return;
  const effectiveDateAD = req.body?.effectiveDateAD
    ? optionalDate(req.body.effectiveDateAD, 'Effective date')
    : todayAd();
  if (!effectiveDateAD) throw new ApiError(400, 'Choose the effective date.');
  if (effectiveDateAD > todayAd()) {
    throw new ApiError(400, 'The effective date cannot be in the future.');
  }
  const reason = optionalText(req.body?.reason, 500);
  if (!reason || reason.length < 3) {
    throw new ApiError(400, 'A transfer reason is required.');
  }

  const result = await withTransaction(async (client) => {
    const existing = (await client.query(EMPLOYEE_LOCK_BY_ID_SQL, [id])).rows[0];
    if (!existing) throw new ApiError(404, 'Employee not found.');
    if (!assertInScope(scope, String(existing.branchId), res)) return null;
    if (String(existing.branchId) === targetBranchId) {
      throw new ApiError(400, 'The employee is already in that branch.');
    }
    if (existing.joiningDateAD && effectiveDateAD < existing.joiningDateAD) {
      throw new ApiError(400, 'The effective date cannot be before the joining date.');
    }
    const pending = await client.query(HR_BRANCH_TRANSFER_PENDING_FOR_EMPLOYEE_SQL, [id]);
    if (pending.rows[0]) {
      throw new ApiError(409, 'This employee already has a pending transfer awaiting approval.');
    }
    // CUST-H2 (D6): custody does not cross a branch. Units issued from this
    // branch's shelf belong to it, so a move that left them with the person
    // would make the destination's stock a fiction. Refused at request time so
    // the requester learns before a manager spends a decision on it.
    const held = await readEmployeeStockCustody(id, { client, forUpdate: true });
    if (held.units > 0 || held.deviceSerials.length > 0) {
      throw new ApiError(
        409,
        `${custodyHeldSentence(held)} Return the units to ${existing.branchId} before requesting the ` +
          'transfer, then issue them from the destination branch.',
        { code: 'EMPLOYEE_STOCK_HELD' }
      );
    }

    const [target, fromBranch] = await Promise.all([
      client.query(BRANCH_EXISTS_SQL, [targetBranchId]),
      client.query(BRANCH_NAME_BY_ID_SQL, [existing.branchId]),
    ]);
    if (!target.rows[0]) throw new ApiError(400, `Unknown branch '${targetBranchId}'.`);
    const toBranch = (await client.query(BRANCH_NAME_BY_ID_SQL, [targetBranchId])).rows[0];

    const transferId = `hr-bt-${crypto.randomUUID()}`;
    const effectiveDateBS = await bsDateOrThrow(effectiveDateAD, client);
    await client.query(HR_BRANCH_TRANSFER_INSERT_SQL, [
      transferId,
      id,
      String(existing.branchId),
      fromBranch.rows[0]?.name || String(existing.branchId),
      targetBranchId,
      toBranch?.name || targetBranchId,
      actorOf(req),
      effectiveDateAD,
      effectiveDateBS,
      reason,
      'PENDING',
    ]);
    await logAuditEvent(
      req,
      'REQUEST_EMPLOYEE_TRANSFER',
      'ACCOUNTING',
      `Requested transfer of employee ${existing.employeeCode} ${existing.name} from branch ${existing.branchId} to ${targetBranchId} effective ${effectiveDateAD}: ${reason}`,
      targetBranchId,
      client
    );
    return { employee: existing, transferId, status: 'PENDING' as const };
  });
  if (!result) return; // assertInScope already wrote the 403
  return res.json(result);
}

/**
 * Stage two: an authorized manager approves or rejects a pending transfer.
 * Approval re-checks the employee's branch and moves it in the same transaction
 * that marks the request decided; rejection leaves the employee untouched.
 */
async function decideEmployeeTransfer(
  req: any,
  res: Response,
  status: 'APPROVED' | 'REJECTED'
): Promise<any> {
  requireDb();
  const scope = resolveScope(req, res);
  if (!scope) return;
  const id = text(req.params?.id, 60);
  if (!id) throw new ApiError(400, 'A transfer request id is required.');
  const note = optionalText(req.body?.note, 500);
  const actor = actorOf(req);
  if (!actor) throw new ApiError(401, 'Unauthorized: Authentication required.');

  const result = await withTransaction(async (client) => {
    const transfer = (await client.query(HR_BRANCH_TRANSFER_LOCK_BY_ID_SQL, [id])).rows[0];
    if (!transfer) throw new ApiError(404, 'Transfer request not found.');
    if (transfer.status !== 'PENDING') {
      throw new ApiError(409, 'This transfer request has already been decided.');
    }
    if (
      transfer.transferredBy &&
      String(transfer.transferredBy).toLowerCase() === actor.toLowerCase()
    ) {
      throw new ApiError(403, 'Forbidden: a transfer must be approved by someone other than its requester.');
    }
    if (
      scope.allowed &&
      !scope.allowed.has(String(transfer.fromBranchId)) &&
      !scope.allowed.has(String(transfer.toBranchId))
    ) {
      throw new ApiError(403, 'Forbidden: this transfer is outside your branch scope.');
    }

    if (status === 'REJECTED') {
      const changed = await client.query(HR_BRANCH_TRANSFER_DECIDE_SQL, [
        id,
        status,
        actor,
        note,
      ]);
      if (changed.rowCount === 0) {
        throw new ApiError(409, 'The transfer request changed while it was being decided. Reload and retry.');
      }
      await logAuditEvent(
        req,
        'REJECT_EMPLOYEE_TRANSFER',
        'ACCOUNTING',
        `Rejected transfer of employee ${transfer.employeeId} from branch ${transfer.fromBranchId} to ${transfer.toBranchId}${note ? `: ${note}` : ''}`,
        String(transfer.toBranchId),
        client
      );
      return {
        transfer: (await client.query(HR_BRANCH_TRANSFER_BY_ID_SQL, [id])).rows[0],
        employee: null,
      };
    }

    const target = await client.query(BRANCH_EXISTS_SQL, [String(transfer.toBranchId)]);
    if (!target.rows[0]) {
      throw new ApiError(409, 'The destination branch no longer exists. Reject this request and create a new one.');
    }
    const existing = (await client.query(EMPLOYEE_LOCK_BY_ID_SQL, [transfer.employeeId])).rows[0];
    if (!existing) throw new ApiError(404, 'Employee not found.');
    if (String(existing.branchId) !== String(transfer.fromBranchId)) {
      throw new ApiError(
        409,
        "The employee's branch changed after this request was created. Reject it and create a new request."
      );
    }
    if (
      transfer.effectiveDateAD &&
      existing.joiningDateAD &&
      transfer.effectiveDateAD < existing.joiningDateAD
    ) {
      throw new ApiError(409, 'The effective date is before the employee joining date.');
    }
    // CUST-H2: the request is re-checked at approval, not trusted from creation
    // time — stock can be issued between the two steps, and this is the write
    // that would strand it. Nothing moves on a refusal.
    const held = await readEmployeeStockCustody(String(transfer.employeeId), { client, forUpdate: true });
    if (held.units > 0 || held.deviceSerials.length > 0) {
      throw new ApiError(
        409,
        `${custodyHeldSentence(held)} Return the units to the current branch before approving the transfer.`,
        { code: 'EMPLOYEE_STOCK_HELD' }
      );
    }

    const updated = (
      await client.query(EMPLOYEE_SET_BRANCH_SQL, [
        existing.id,
        transfer.toBranchId,
        actor,
      ])
    ).rows[0];
    const changed = await client.query(HR_BRANCH_TRANSFER_DECIDE_SQL, [
      id,
      status,
      actor,
      note,
    ]);
    if (changed.rowCount === 0) {
      throw new ApiError(409, 'The transfer request changed while it was being decided. Reload and retry.');
    }
    await logAuditEvent(
      req,
      'APPROVE_EMPLOYEE_TRANSFER',
      'ACCOUNTING',
      `Approved transfer of employee ${updated.employeeCode} ${updated.name} from branch ${transfer.fromBranchId} to ${transfer.toBranchId} effective ${transfer.effectiveDateAD}${note ? `: ${note}` : ''}`,
      String(transfer.toBranchId),
      client
    );
    return {
      transfer: (await client.query(HR_BRANCH_TRANSFER_BY_ID_SQL, [id])).rows[0],
      employee: updated,
    };
  });
  return res.json(result);
}

/** POST /api/hr/branch-transfers/:id/approve */
export async function approve_hrBranchTransfer(req: any, res: Response): Promise<any> {
  return decideEmployeeTransfer(req, res, 'APPROVED');
}

/** POST /api/hr/branch-transfers/:id/reject */
export async function reject_hrBranchTransfer(req: any, res: Response): Promise<any> {
  return decideEmployeeTransfer(req, res, 'REJECTED');
}

/** GET /api/employees/:id/ledger?branchId=&from=&to= */
export async function get_employeeLedger(req: any, res: Response): Promise<any> {
  requireDb();
  const scope = resolveScope(req, res);
  if (!scope) return;
  const id = text(req.params?.id, 50);
  if (!id) throw new ApiError(400, 'An employee id is required.');

  const employee = (await pgPool.query(EMPLOYEE_BY_ID_SQL, [id])).rows[0];
  if (!employee) throw new ApiError(404, 'Employee not found.');
  if (!assertInScope(scope, String(employee.branchId), res)) return;

  const rawBranch = text(req.query?.branchId, 50);
  const branchId = rawBranch && rawBranch !== 'ALL' ? rawBranch : String(employee.branchId);
  if (!assertInScope(scope, branchId, res)) return;
  const period = await resolveOptionalStatementWindow(
    pgPool,
    req.query,
    'TRIAL_BALANCE',
    { branchId, empty: false }
  );
  const from = period?.from ?? ((typeof req.query?.from === 'string' ? req.query.from.trim() : '') || null);
  const to = period?.to ?? ((typeof req.query?.to === 'string' ? req.query.to.trim() : '') || null);
  if (!period && from && to && from > to) throw new ApiError(400, 'from must not be after to.');

  const [entries, accountRows, unlinkedRows] = await Promise.all([
    pgPool.query(EMPLOYEE_LEDGER_ENTRIES_SQL, [id, branchId, from, to]),
    pgPool.query(EMPLOYEE_LEDGER_ACCOUNT_BALANCES_SQL, [id, branchId, from, to]),
    pgPool.query(EMPLOYEE_LEDGER_UNLINKED_COUNT_SQL, [id, branchId, from, to]),
  ]);
  const lines = entries.rows.map((row: any) => ({
    ...row,
    debit: Number(row.debit),
    credit: Number(row.credit),
  }));
  const accounts = accountRows.rows.map((row: any) => {
    const openingBalance = roundMoney(Number(row.openingBalance));
    const balance = roundMoney(Number(row.balance));
    const closingBalance = roundMoney(Number(row.closingBalance));
    // Assets and expenses are debit-natural; every other account presents its
    // credit-natural balance as a positive figure.
    const debitNatural = row.accountType === 'ASSET' || row.accountType === 'EXPENSE';
    return {
      ...row,
      openingDebit: Number(row.openingDebit),
      openingCredit: Number(row.openingCredit),
      openingBalance,
      presentedOpeningBalance: debitNatural ? openingBalance : roundMoney(-openingBalance),
      debit: Number(row.debit),
      credit: Number(row.credit),
      balance,
      // The employee ledger can present a liability in its natural direction
      // without re-deriving the account type client-side.
      presentedBalance: debitNatural ? balance : roundMoney(-balance),
      closingBalance,
      presentedClosingBalance: debitNatural ? closingBalance : roundMoney(-closingBalance),
    };
  });
  return res.json({
    employee: presentEmployee(req, employee),
    branchId,
    from,
    to,
    ...(period ? { window: statementWindowJson(period) } : {}),
    currency: 'NPR',
    accounts,
    entries: lines,
    unlinkedCount: Number(unlinkedRows.rows[0]?.count) || 0,
    totals: {
      debit: roundMoney(lines.reduce((sum: number, line: any) => sum + line.debit, 0)),
      credit: roundMoney(lines.reduce((sum: number, line: any) => sum + line.credit, 0)),
      openingDebit: roundMoney(
        accounts.reduce((sum: number, account: any) => sum + account.openingDebit, 0)
      ),
      openingCredit: roundMoney(
        accounts.reduce((sum: number, account: any) => sum + account.openingCredit, 0)
      ),
      openingBalance: roundMoney(
        accounts.reduce((sum: number, account: any) => sum + account.openingBalance, 0)
      ),
      closingBalance: roundMoney(
        accounts.reduce((sum: number, account: any) => sum + account.closingBalance, 0)
      ),
    },
  });
}

/**
 * GET /api/payroll-runs/postings?branchId=&from=&to=&bsMonth=&query= — the
 * Finance payroll-postings register. It is deliberately stricter than a run
 * read: `gl-view` only, POSTED/PAID runs only, and no employee PII or write
 * path.
 *
 * The register is a period read: the applied window is resolved HERE, before
 * any SQL runs, so a BS month, quarter or fiscal year is translated to its AD
 * bounds and the predicate and the payload name the same days
 * (docs/dual-date-reporting-plan.md §7). A request with no period is the coded
 * 400 `EMPTY_WINDOW` rather than a defaulted fiscal-year-to-date window.
 */
export async function get_payrollPostings(req: any, res: Response): Promise<any> {
  requireDb();
  if (!holdsPermission(req, 'gl-view')) {
    throw new ApiError(403, 'The payroll-postings register requires the ledger-view permission.');
  }
  const scope = resolveScope(req, res);
  if (!scope) return;

  const rawBranch = text(req.query?.branchId, 50);
  const options =
    rawBranch && rawBranch !== 'ALL'
      ? { branchId: rawBranch }
      : scope.allowed
        ? { branchScope: [...scope.allowed] }
        : {};

  const query = req.query || {};
  const hasPeriod = ['from', 'to', 'asOf', 'bsMonth', 'bsQuarter', 'bsFiscalYear'].some(
    (key) => typeof query[key] === 'string' && String(query[key]).trim() !== ''
  );
  if (!hasPeriod) {
    throw new ApiError(400, 'A period is required: from/to, asOf, bsMonth, bsQuarter or bsFiscalYear.', {
      code: 'EMPTY_WINDOW',
    });
  }
  // A register reads a period: `asOf` is not its shape, so a point-in-time
  // request is refused by the range resolver rather than silently widened.
  const window = await resolveStatementWindow(pgPool, query, 'TRIAL_BALANCE', {
    branchId: rawBranch && rawBranch !== 'ALL' ? rawBranch : null,
    empty: Boolean(scope.empty),
  });
  const windowPayload = reportingWindowPayload(window.periodWindow);
  if (scope.empty) return res.json({ rows: [], window: windowPayload });

  const from = window.from as string;
  const to = window.to;

  const { sql, params } = buildPayrollPostingsQuery({
    ...options,
    from,
    to,
    query: text(query?.query, 80) || null,
  });
  return res.json({ rows: (await pgPool.query(sql, params)).rows, window: windowPayload });
}

/** GET /api/payroll-runs?branchId=&periodKey=&status= */
export async function get_payrollRuns(req: any, res: Response): Promise<any> {
  requireDb();
  requirePayrollRead(req);
  const scope = resolveScope(req, res);
  if (!scope) return;
  if (scope.empty) return res.json([]);
  const rawBranch = text(req.query?.branchId, 50);
  const options =
    rawBranch && rawBranch !== 'ALL'
      ? { branchId: rawBranch }
      : scope.allowed
        ? { branchScope: [...scope.allowed] }
        : {};
  const { sql, params } = buildPayrollRunListQuery({
    ...options,
    periodKey: text(req.query?.periodKey, 7) || null,
    status: text(req.query?.status, 10) || null,
  });
  return res.json((await pgPool.query(sql, params)).rows);
}

/** GET /api/payroll-runs/:id */
export async function get_payrollRun(req: any, res: Response): Promise<any> {
  requireDb();
  requirePayrollRead(req);
  const scope = resolveScope(req, res);
  if (!scope) return;
  const id = text(req.params?.id, 50);
  if (!id) throw new ApiError(400, 'A payroll run id is required.');
  const run = (await pgPool.query(PAYROLL_RUN_BY_ID_SQL, [id])).rows[0];
  if (!run) throw new ApiError(404, 'Payroll run not found.');
  if (!assertInScope(scope, String(run.branchId), res)) return;
  const lines = (await pgPool.query(PAYROLL_LINES_BY_RUN_SQL, [id])).rows;
  return res.json({ ...run, lines });
}

interface LoadedPayrollOutput {
  run: any;
  lines: any[];
  output: PayrollOutput;
  journal: PayrollJournalSummary | null;
  paymentJournal: PayrollJournalSummary | null;
}

async function payrollJournalSummary(
  sourceType: 'PAYROLL_RUN' | 'PAYROLL_PAYMENT',
  sourceId: string
): Promise<PayrollJournalSummary | null> {
  const rows = (await pgPool.query(PAYROLL_JOURNALS_BY_SOURCE_SQL, [sourceType, sourceId])).rows;
  if (rows.length === 0) return null;
  const first = rows[0];
  return {
    id: String(first.id),
    journalNo: String(first.journalNo),
    status: String(first.status),
    journalDateAD: first.journalDateAD ? String(first.journalDateAD).slice(0, 10) : null,
    totalDebit: roundMoney(
      rows.reduce((sum: number, row: any) => sum + Number(row.totalDebit), 0)
    ),
    totalCredit: roundMoney(
      rows.reduce((sum: number, row: any) => sum + Number(row.totalCredit), 0)
    ),
    journalCount: rows.length,
  };
}

/**
 * One posted-run read for payslips, the register and the printable PDF. It
 * repeats the run read gate and branch check, then derives every figure from
 * the stored line snapshots. Drafts and approved runs stop here with a clear
 * 409 before any employee record is read.
 */
export async function loadPayrollOutput(
  req: any,
  res: Response
): Promise<LoadedPayrollOutput | null> {
  requireDb();
  // Payslips and the transfer register contain employee and bank data; never
  // let a browser or shared proxy cache them across sessions.
  res.set('Cache-Control', 'private, no-store');
  requirePayrollRead(req);
  const scope = resolveScope(req, res);
  if (!scope) return null;
  const id = text(req.params?.id, 50);
  if (!id) throw new ApiError(400, 'A payroll run id is required.');
  const runRow = (await pgPool.query(PAYROLL_RUN_BY_ID_SQL, [id])).rows[0];
  if (!runRow) throw new ApiError(404, 'Payroll run not found.');
  if (!assertInScope(scope, String(runRow.branchId), res)) return null;
  if (!isPayrollOutputReady(runRow.status)) {
    throw new ApiError(
      409,
      `Payroll run ${runRow.runNo} is ${runRow.status}; payslips and the register are available only after posting.`
    );
  }

  const lines = (await pgPool.query(PAYROLL_LINES_FOR_OUTPUT_SQL, [id])).rows;
  const employeeIds = [...new Set(lines.map((line: any) => String(line.employeeId)))];
  const employees = employeeIds.length
    ? (await pgPool.query(EMPLOYEES_BY_IDS_SQL, [employeeIds])).rows
    : [];
  const branch = (await pgPool.query(BRANCH_NAME_BY_ID_SQL, [runRow.branchId])).rows[0];
  const fiscalYear = (
    await pgPool.query(HR_STATUTORY_FISCAL_YEAR_FOR_DATE_SQL, [runRow.runDateAD])
  ).rows[0];
  const run = {
    ...runRow,
    branchName: branch?.name || runRow.branchId,
    fiscalYearCode: fiscalYear?.code || null,
  };
  return {
    run,
    lines,
    output: buildPayrollOutput(run, lines, employees, seesFullEmployeePii(req)),
    journal: await payrollJournalSummary('PAYROLL_RUN', String(run.id)),
    paymentJournal: await payrollJournalSummary('PAYROLL_PAYMENT', String(run.id)),
  };
}

function payrollOutputMeta(loaded: LoadedPayrollOutput) {
  return {
    ...loaded.run,
    totals: loaded.output.totals,
    statutory: loaded.output.statutory,
    journal: loaded.journal,
    paymentJournal: loaded.paymentJournal,
    reconciliation: buildPayrollReconciliation(
      loaded.run,
      loaded.output,
      loaded.journal,
      loaded.paymentJournal
    ),
    generatedAt: new Date().toISOString(),
  };
}

/** GET /api/payroll-runs/:id/payslips — posted-only JSON payslips. */
export async function get_payrollRunPayslips(req: any, res: Response): Promise<any> {
  const loaded = await loadPayrollOutput(req, res);
  if (!loaded) return;
  return res.json({ ...payrollOutputMeta(loaded), payslips: loaded.output.payslips });
}

/** GET /api/payroll-runs/:id/payslips/:employeeId — one employee payslip. */
export async function get_payrollRunPayslip(req: any, res: Response): Promise<any> {
  const loaded = await loadPayrollOutput(req, res);
  if (!loaded) return;
  const employeeId = text(req.params?.employeeId, 50);
  if (!employeeId) throw new ApiError(400, 'An employee id or code is required.');
  const payslip = loaded.output.payslips.find(
    (row) => row.employeeId === employeeId || row.employeeCode === employeeId
  );
  if (!payslip) throw new ApiError(404, 'This employee is not part of the payroll run.');
  return res.json({ ...payrollOutputMeta(loaded), payslip });
}

/** GET /api/payroll-runs/:id/register — posted-only transfer register. */
export async function get_payrollRunRegister(req: any, res: Response): Promise<any> {
  const loaded = await loadPayrollOutput(req, res);
  if (!loaded) return;
  return res.json({ ...payrollOutputMeta(loaded), rows: loaded.output.registerRows });
}

/**
 * GET /api/payroll-runs/:id/bank-file — manage-only CSV for a bank transfer.
 * This is the one output that necessarily contains every beneficiary account,
 * so it refuses a masked projection outright. The shared posted-only loader
 * still supplies the run, branch and snapshot checks; no ledger row is written.
 */
export async function get_payrollRunBankFile(req: any, res: Response): Promise<any> {
  if (!seesFullEmployeePii(req)) {
    throw new ApiError(
      403,
      'The bank file requires employee-manage or payroll-manage permission.'
    );
  }
  const loaded = await loadPayrollOutput(req, res);
  if (!loaded) return;
  if (!loaded.output.registerRows.length) {
    throw new ApiError(409, `Payroll run ${loaded.run.runNo} has no employees to pay.`);
  }
  const file = buildPayrollBankFile(loaded.run, loaded.output);
  if (file.missingBankCodes.length) {
    throw new ApiError(
      409,
      `Cannot build a bank file for ${loaded.run.runNo}; missing bank name or account for: ${file.missingBankCodes.join(', ')}.`
    );
  }
  res.setHeader('Content-Type', 'text/csv; charset=utf-8');
  res.setHeader('Content-Disposition', `attachment; filename="${file.filename}"`);
  res.setHeader('Cache-Control', 'private, no-store');
  return res.send(file.csv);
}

async function sendPayrollStatutoryCsv(
  req: any,
  res: Response,
  build: (run: any, output: any) => { filename: string; csv: string }
): Promise<any> {
  if (!seesFullEmployeePii(req)) {
    throw new ApiError(
      403,
      'Statutory payroll exports require employee-manage or payroll-manage permission.'
    );
  }
  const loaded = await loadPayrollOutput(req, res);
  if (!loaded) return;
  const file = build(loaded.run, loaded.output);
  res.setHeader('Content-Type', 'text/csv; charset=utf-8');
  res.setHeader('Content-Disposition', `attachment; filename="${file.filename}"`);
  res.setHeader('Cache-Control', 'private, no-store');
  return res.send(file.csv);
}

/** GET /api/payroll-runs/:id/ssf-export — SSF contribution schedule CSV. */
export async function get_payrollRunSsfExport(req: any, res: Response): Promise<any> {
  return sendPayrollStatutoryCsv(req, res, buildPayrollSsfExport);
}

/** GET /api/payroll-runs/:id/tds-challan — TDS challan summary CSV. */
export async function get_payrollRunTdsChallan(req: any, res: Response): Promise<any> {
  return sendPayrollStatutoryCsv(req, res, buildPayrollTdsChallan);
}

/** GET /api/payroll-runs/:id/tds-certificate — per-employee TDS certificate CSV. */
export async function get_payrollRunTdsCertificate(req: any, res: Response): Promise<any> {
  return sendPayrollStatutoryCsv(req, res, buildPayrollTdsCertificates);
}

/**
 * Shared posting side effects for both direct and approved-draft payroll runs:
 * TDS eligibility, ledger journal and employee-loan recovery.
 */
async function postPayrollRunSideEffects(
  client: any,
  req: any,
  input: {
    runId: string;
    runNo: string;
    branchId: string;
    periodKey: string;
    dateAD: string;
    lines: any[];
    actor: string | null;
  }
): Promise<{ journal: any }> {
  await assertTdsAllowedForLines(client, input.lines);
  const journal = await postPayrollRunJournal(client, {
    runId: input.runId,
    runNo: input.runNo,
    branchId: input.branchId,
    periodKey: input.periodKey,
    dateAD: input.dateAD,
    lines: input.lines,
    actor: input.actor,
  });
  const loanRecovery = await applyPayrollLoanRecoveries(client, {
    runId: input.runId,
    runNo: input.runNo,
    branchId: input.branchId,
    periodKey: input.periodKey,
    lines: input.lines,
    actor: input.actor,
  });
  if (loanRecovery.total > 0) {
    await logAuditEvent(
      req,
      'RECOVER_HR_EMPLOYEE_LOANS',
      'ACCOUNTING',
      `Recovered NPR ${loanRecovery.total.toFixed(2)} from ${loanRecovery.entries} employee loan(s) on payroll run ${input.runNo}.`,
      input.branchId,
      client
    );
  }
  return { journal };
}

/**
 * POST /api/payroll-runs
 * Body: { branchId, periodKey, runDateAD?, lines: [{ employeeId, gross, tds, ssf, advance, loan }] }
 */
export async function post_payrollRun(req: any, res: Response): Promise<any> {
  requireDb();
  const scope = resolveScope(req, res);
  if (!scope) return;
  const branchId = text(req.body?.branchId, 50);
  if (!branchId || branchId === 'ALL') throw new ApiError(400, 'Name the branch whose payroll should post.');
  if (!assertInScope(scope, branchId, res)) return;

  const { periodKey, endDateAD } = periodBounds(req.body?.periodKey);
  const runDateAD = optionalDate(req.body?.runDateAD, 'runDateAD') || endDateAD;
  if (periodKeyForDate(runDateAD) !== periodKey) {
    throw new ApiError(400, `runDateAD must fall inside ${periodKey}.`);
  }
  const runDateBS = await bsDateOrThrow(runDateAD);

  const rawLines = Array.isArray(req.body?.lines) ? req.body.lines : [];
  if (rawLines.length === 0) throw new ApiError(400, 'A payroll run needs at least one employee line.');
  const employeeIds = rawLines.map((line: any) => text(line?.employeeId, 50));
  if (employeeIds.some((id: string) => !id)) throw new ApiError(400, 'Every payroll line needs an employeeId.');
  if (new Set(employeeIds).size !== employeeIds.length) {
    throw new ApiError(400, 'A payroll run cannot list the same employee twice.');
  }

  const employees = (await pgPool.query(EMPLOYEES_BY_IDS_SQL, [employeeIds])).rows;
  const byId = new Map<string, any>(employees.map((employee: any) => [String(employee.id), employee]));
  const [branchDefaultRow, allowedCenterRows] = await Promise.all([
    pgPool.query(PAYROLL_BRANCH_DEFAULT_COST_CENTER_SQL, [branchId]),
    pgPool.query(PAYROLL_COST_CENTERS_BY_BRANCH_SQL, [branchId]),
  ]);
  const branchDefaultCostCenterId = branchDefaultRow.rows[0]?.defaultCostCenterId || null;
  const allowedCenterIds = new Set(
    allowedCenterRows.rows.map((center: any) => String(center.id))
  );
  const missing = employeeIds.filter((id: string) => !byId.has(id));
  if (missing.length > 0) throw new ApiError(400, `Employee not found: ${missing.join(', ')}.`);

  const lines: (PayrollPostingLine & {
    bankName: string | null;
    bankAccount: string | null;
  })[] = [];
  for (const raw of rawLines) {
    const employee = byId.get(text(raw?.employeeId, 50))!;
    if (!employee.isActive) {
      throw new ApiError(400, `Employee ${employee.employeeCode} is inactive and cannot be paid.`);
    }
    if (String(employee.branchId) !== branchId) {
      throw new ApiError(
        400,
        `Employee ${employee.employeeCode} belongs to branch ${employee.branchId}, not ${branchId}.`
      );
    }
    const gross = nonNegativeAmount(raw?.gross, `Gross for ${employee.employeeCode}`);
    if (gross <= 0) throw new ApiError(400, `Gross for ${employee.employeeCode} must be positive.`);
    const tds = nonNegativeAmount(raw?.tds, `TDS for ${employee.employeeCode}`);
    if (employee.ssfEligible && tds > 0) {
      throw ssfTdsError([String(employee.employeeCode)]);
    }
    if (!employee.ssfEligible && employee.tdsApplicable === false && tds > 0) {
      throw tdsNotApplicableError([String(employee.employeeCode)]);
    }
    const ssf = nonNegativeAmount(raw?.ssf, `SSF for ${employee.employeeCode}`);
    const advance = nonNegativeAmount(raw?.advance, `Advance for ${employee.employeeCode}`);
    const loan = nonNegativeAmount(raw?.loan, `Loan for ${employee.employeeCode}`);
    // Explicit line > employee default > branch default. A selected centre is
    // never replaced; an invalid one is refused instead of silently changed.
    const costCenterId =
      optionalText(raw?.costCenterId, 50) ||
      employee.defaultCostCenterId ||
      branchDefaultCostCenterId ||
      null;
    if (costCenterId && !allowedCenterIds.has(costCenterId)) {
      throw new ApiError(
        400,
        `Cost centre ${costCenterId} for ${employee.employeeCode} is not an active centre for branch ${branchId}.`
      );
    }
    const deductions = roundMoney(tds + ssf + advance + loan);
    if (deductions > gross + 0.005) {
      throw new ApiError(
        400,
        `Deductions for ${employee.employeeCode} (${deductions.toFixed(2)}) exceed gross (${gross.toFixed(2)}).`
      );
    }
    lines.push({
      employeeId: String(employee.id),
      employeeCode: String(employee.employeeCode),
      employeeName: String(employee.name),
      bankName: employee.bankName?.trim() || null,
      bankAccount: employee.bankAccount?.trim() || null,
      gross,
      tds,
      ssf,
      advance,
      loan,
      net: roundMoney(gross - deductions),
      costCenterId,
    });
  }

  const totals = {
    gross: roundMoney(lines.reduce((sum, line) => sum + Number(line.gross), 0)),
    tds: roundMoney(lines.reduce((sum, line) => sum + Number(line.tds), 0)),
    ssf: roundMoney(lines.reduce((sum, line) => sum + Number(line.ssf), 0)),
    advance: roundMoney(lines.reduce((sum, line) => sum + Number(line.advance), 0)),
    loan: roundMoney(lines.reduce((sum, line) => sum + Number(line.loan), 0)),
    net: roundMoney(lines.reduce((sum, line) => sum + Number(line.net), 0)),
  };
  if (totals.gross <= 0) throw new ApiError(400, 'The payroll run has no gross wage to post.');

  const created = await withTransaction(async (client) => {
    // The duplicate checks and the insert are serialized per branch+month, so
    // two concurrent submissions cannot both pass the "not posted yet" test.
    await client.query(PAYROLL_RUN_LOCK_SQL, [`payroll:${branchId}:${periodKey}`]);

    const existing = (
      await client.query(PAYROLL_RUN_BY_BRANCH_PERIOD_SQL, [branchId, periodKey])
    ).rows[0];
    if (existing) {
      throw new ApiError(
        409,
        `Payroll for ${periodKey} is already posted for ${branchId} (run ${existing.runNo}). Posting again would pay the month twice.`
      );
    }
    const conflicts = (
      await client.query(PAYROLL_EMPLOYEE_PERIOD_CONFLICTS_SQL, [periodKey, employeeIds])
    ).rows;
    if (conflicts.length > 0) {
      const who = conflicts
        .map((row: any) => `${row.employeeCode} (run ${row.runNo})`)
        .join(', ');
      throw new ApiError(
        409,
        `Payroll for ${periodKey} is already posted for ${who}. Posting again would pay the same employee twice.`
      );
    }

    const runNo = await issueNextDocNumber(branchId, 'PAYROLL_RUN', runDateAD, client);
    const runId = `payrun-${crypto.randomUUID()}`;
    await client.query(
      PAYROLL_RUN_INSERT_SQL,
      payrollRunInsertParams({
        id: runId,
        runNo,
        branchId,
        periodKey,
        runDateAD,
        runDateBS,
        grossTotal: totals.gross,
        tdsTotal: totals.tds,
        ssfTotal: totals.ssf,
        advanceTotal: totals.advance,
        loanTotal: totals.loan,
        netTotal: totals.net,
        postedBy: actorOf(req),
      })
    );
    for (const line of lines) {
      await client.query(
        PAYROLL_LINE_INSERT_SQL,
        payrollLineInsertParams({
          id: `payline-${crypto.randomUUID()}`,
          runId,
          employeeId: line.employeeId,
          employeeCode: line.employeeCode,
          employeeName: line.employeeName,
          periodKey,
          gross: Number(line.gross),
          tds: Number(line.tds),
          ssf: Number(line.ssf),
          advance: Number(line.advance),
          loan: Number(line.loan),
          net: Number(line.net),
          bankName: line.bankName,
          bankAccount: line.bankAccount,
        })
      );
    }

    const { journal } = await postPayrollRunSideEffects(client, req, {
      runId,
      runNo,
      branchId,
      periodKey,
      dateAD: runDateAD,
      lines,
      actor: actorOf(req),
    });
    await client.query(PAYROLL_RUN_SET_JOURNAL_SQL, [runId, journal.id]);
    const run = (await client.query(PAYROLL_RUN_BY_ID_SQL, [runId])).rows[0];
    await logAuditEvent(
      req,
      'POST_PAYROLL_RUN',
      'ACCOUNTING',
      `Posted payroll run ${runNo} for ${periodKey} at ${branchId}: gross NPR ${totals.gross.toFixed(2)}, net NPR ${totals.net.toFixed(2)} (journal ${journal.journalNo}).`,
      branchId,
      client
    );
    return { run, journal, lines: (await client.query(PAYROLL_LINES_BY_RUN_SQL, [runId])).rows };
  }).catch((err) => {
    if (isUniqueViolation(err)) {
      throw new ApiError(409, `Payroll for ${periodKey} is already posted for ${branchId}.`);
    }
    throw err;
  });

  return res.status(201).json({
    ...created.run,
    journal: created.journal,
    journalNo: created.journal.journalNo,
    lines: created.lines,
  });
}

/**
 * POST /api/payroll-runs/draft
 *
 * Generates one DRAFT for a branch+month from the facts already maintained by
 * HR: active employees, their effective-dated structure, payroll-input days/
 * overtime, and the fiscal year's TDS/SSF configuration. Nothing is posted to
 * the ledger yet, so abandoning the draft leaves the books untouched.
 */
export async function post_payrollRunDraft(req: any, res: Response): Promise<any> {
  requireDb();
  requirePrepare(req);
  const scope = resolveScope(req, res);
  if (!scope) return;
  const branchId = text(req.body?.branchId, 50);
  if (!branchId || branchId === 'ALL') {
    throw new ApiError(400, 'Name the branch whose payroll should be prepared.');
  }
  if (!assertInScope(scope, branchId, res)) return;

  const runTypeRaw = text(req.body?.runType, 20).toUpperCase() || 'REGULAR';
  if (!['REGULAR', 'OFF_CYCLE'].includes(runTypeRaw)) {
    throw new ApiError(400, 'Run type must be REGULAR or OFF_CYCLE.');
  }
  const runType = runTypeRaw as 'REGULAR' | 'OFF_CYCLE';
  const { periodKey, startDateAD, endDateAD: runDateAD } = periodBounds(req.body?.periodKey);
  const runDateBS = await bsDateOrThrow(runDateAD);
  const runNo = runType === 'OFF_CYCLE'
    ? `DRAFT-OC-${crypto.randomUUID()}`
    : `DRAFT-${crypto.randomUUID()}`;

  const created = await withTransaction(async (client) => {
    await client.query(PAYROLL_RUN_LOCK_SQL, [`payroll:${branchId}:${periodKey}`]);
    if (!(await client.query(BRANCH_EXISTS_SQL, [branchId])).rows[0]) {
      throw new ApiError(400, `Branch ${branchId} does not exist.`);
    }
    if (runType === 'REGULAR') {
      const existing = (
        await client.query(PAYROLL_RUN_BY_BRANCH_PERIOD_SQL, [branchId, periodKey])
      ).rows[0];
      if (existing) {
        throw new ApiError(
          409,
          `Payroll for ${periodKey} already exists for ${branchId} (run ${existing.runNo}, status ${existing.status}). Discard a draft or open the existing run instead.`
        );
      }
    }

    const fiscalYear = (
      await client.query(HR_STATUTORY_FISCAL_YEAR_FOR_DATE_SQL, [runDateAD])
    ).rows[0];
    if (!fiscalYear) throw new ApiError(422, `No fiscal year covers ${runDateAD}.`);
    const config = (
      await client.query(HR_STATUTORY_CONFIG_BY_YEAR_SQL, [fiscalYear.id])
    ).rows[0];
    if (!config) {
      throw new ApiError(
        422,
        `No statutory configuration exists for fiscal year ${fiscalYear.code}. Configure TDS/SSF before generating payroll.`
      );
    }
    const slabs = (
      await client.query(HR_STATUTORY_SLABS_BY_CONFIG_IDS_SQL, [[String(config.id)]])
    ).rows;
    // Position of this period in the fiscal year, for the year-to-date TDS
    // true-up. A fiscal year that starts mid-month still counts that month as
    // period 1, so July 2026 is period 1 of FY 2026-07-17..2027-07-16.
    const [periodYear, periodMonth] = periodKey.split('-').map(Number);
    const [fyStartYear, fyStartMonth] = String(fiscalYear.startDateAD).split('-').map(Number);
    // Salary TDS is always annualised over twelve months, even when a fiscal
    // year is shorter in a test fixture. Only the period position comes from
    // the fiscal year start.
    const periodsInYear = 12;
    const periodIndex = Math.min(
      periodsInYear,
      Math.max(1, (periodYear - fyStartYear) * 12 + (periodMonth - fyStartMonth) + 1)
    );
    const statutoryConfig = {
      id: String(config.id),
      fiscalYearCode: String(fiscalYear.code),
      employeeSsfPercent: config.employeeSsfPercent,
      employerSsfPercent: config.employerSsfPercent,
      slabs: slabs.map((slab: any) => ({
        lowerBound: Number(slab.lowerBound),
        upperBound: slab.upperBound === null ? null : Number(slab.upperBound),
        ratePercent: Number(slab.ratePercent),
      })),
      periodIndex,
      periodsInYear,
    };
    const ytdByEmployee = async (employeeIds: string[]) => {
      if (employeeIds.length === 0) return new Map<string, { ytdTaxable: number; ytdTds: number }>();
      const rows = (
        await client.query(PAYROLL_YTD_EMPLOYEE_TOTALS_SQL, [
          employeeIds,
          fiscalYear.startDateAD,
          fiscalYear.endDateAD,
          periodKey,
        ])
      ).rows;
      const totals = new Map<string, { ytdTaxable: number; ytdTds: number }>();
      for (const row of rows as any[]) {
        totals.set(String(row.employeeId), {
          ytdTaxable: Number(row.ytdTaxable ?? 0),
          ytdTds: Number(row.ytdTds ?? 0),
        });
      }
      return totals;
    };

    const policyRow = (
      await client.query(HR_PAYROLL_POLICY_BY_BRANCH_SQL, [branchId])
    ).rows[0];
    const policy = normalizePayrollPolicy(policyRow);
    let workingDaysInPeriod: number | undefined;
    if (policy.prorationBasis === 'WORKING_DAYS') {
      const wd = (
        await client.query(HR_PAYROLL_WORKING_DAYS_SQL, [branchId, startDateAD, runDateAD])
      ).rows[0];
      workingDaysInPeriod = Number(wd?.days ?? 0);
    }

    const pendingSchedules = (
      await client.query(HR_PAYROLL_SCHEDULE_PENDING_FOR_PERIOD_SQL, [branchId, periodKey])
    ).rows;
    let scheduledItemIds: string[] = [];
    let draft;

    if (runType === 'OFF_CYCLE') {
      if (pendingSchedules.length === 0) {
        throw new ApiError(
          422,
          `No pending bonus or arrears schedules exist for ${periodKey} in ${branchId}.`
        );
      }
      const grouped = new Map<string, { bonus: number; arrears: number }>();
      for (const row of pendingSchedules) {
        const employeeId = String(row.employeeId);
        const entry = grouped.get(employeeId) || { bonus: 0, arrears: 0 };
        if (String(row.kind) === 'BONUS') {
          entry.bonus = roundMoney(entry.bonus + Number(row.amount || 0));
        } else {
          entry.arrears = roundMoney(entry.arrears + Number(row.amount || 0));
        }
        grouped.set(employeeId, entry);
      }
      const employeeIds = [...grouped.keys()];
      const employeeRows = (await client.query(EMPLOYEES_BY_IDS_SQL, [employeeIds])).rows;
      const employeeById = new Map<string, any>(
        employeeRows.map((employee: any) => [String(employee.id), employee])
      );
      const ytdTotals = await ytdByEmployee(employeeIds);
      const offInputs = employeeIds.map((employeeId) => {
        const employee = employeeById.get(employeeId);
        if (!employee) {
          throw new ApiError(422, `Scheduled employee ${employeeId} no longer exists.`);
        }
        if (!employee.isActive) {
          throw new ApiError(
            422,
            `Employee ${employee.employeeCode} is inactive; cancel or move its scheduled items before generating an off-cycle run.`
          );
        }
        if (String(employee.branchId) !== branchId) {
          throw new ApiError(
            422,
            `Employee ${employee.employeeCode} now belongs to another branch; cancel or move its scheduled items.`
          );
        }
        const entry = grouped.get(employeeId)!;
        return {
          employeeId,
          employeeCode: String(employee.employeeCode),
          employeeName: String(employee.name),
          bankName: employee.bankName ?? null,
          bankAccount: employee.bankAccount ?? null,
          ssfEligible: Boolean(employee.ssfEligible),
          tdsApplicable: !Boolean(employee.ssfEligible) && Boolean(employee.tdsApplicable),
          bonus: entry.bonus,
          arrears: entry.arrears,
          ytdTaxable: ytdTotals.get(employeeId)?.ytdTaxable ?? 0,
          ytdTds: ytdTotals.get(employeeId)?.ytdTds ?? 0,
        };
      });
      draft = buildOffCycleDraft({
        periodKey,
        inputs: offInputs,
        config: statutoryConfig,
      });
      scheduledItemIds = pendingSchedules.map((row: any) => String(row.id));
    } else {
      const inputRows = (
        await client.query(HR_PAYROLL_INPUT_LIST_SQL, [
          `${periodKey}-01`,
          runDateAD,
          branchId,
          null,
          null,
          periodKey,
        ])
      ).rows;
      const inputEmployeeIds = inputRows.map((row: any) => String(row.employeeId));
      const inputEmployeeSet = new Set(inputEmployeeIds);
      const ytdTotals = await ytdByEmployee(inputEmployeeIds);
      const employeeBankRows = inputEmployeeIds.length
        ? (await client.query(EMPLOYEES_BY_IDS_SQL, [inputEmployeeIds])).rows
        : [];
      const bankByEmployee = new Map<string, any>(
        employeeBankRows.map((employee: any) => [String(employee.id), employee])
      );
      const adjustmentRows = (
        await client.query(HR_PAYROLL_ADJUSTMENTS_BY_BRANCH_PERIOD_SQL, [periodKey, branchId])
      ).rows;
      const adjustments = new Map<string, any>(
        adjustmentRows.map((row: any) => [String(row.employeeId), row])
      );
      const loanRows = (
        await client.query(HR_EMPLOYEE_ACTIVE_LOANS_FOR_PERIOD_SQL, [branchId, periodKey])
      ).rows;
      const loanInstallments = new Map<string, number>();
      for (const row of loanRows) {
        const employeeId = String(row.employeeId);
        loanInstallments.set(
          employeeId,
          roundMoney((loanInstallments.get(employeeId) ?? 0) + Number(row.scheduledAmount || 0))
        );
      }
      const scheduledByEmployee = new Map<string, { bonus: number; arrears: number }>();
      for (const row of pendingSchedules) {
        const employeeId = String(row.employeeId);
        if (!inputEmployeeSet.has(employeeId)) continue;
        const entry = scheduledByEmployee.get(employeeId) || { bonus: 0, arrears: 0 };
        if (String(row.kind) === 'BONUS') {
          entry.bonus = roundMoney(entry.bonus + Number(row.amount || 0));
        } else {
          entry.arrears = roundMoney(entry.arrears + Number(row.amount || 0));
        }
        scheduledByEmployee.set(employeeId, entry);
      }
      scheduledItemIds = pendingSchedules
        .filter((row: any) => inputEmployeeSet.has(String(row.employeeId)))
        .map((row: any) => String(row.id));
      const inputs = inputRows.map((row: any) => {
        const adjustment = adjustments.get(String(row.employeeId));
        const scheduled = scheduledByEmployee.get(String(row.employeeId));
        const bank = bankByEmployee.get(String(row.employeeId));
        return {
          ...row,
          bankName: bank?.bankName ?? null,
          bankAccount: bank?.bankAccount ?? null,
          incentiveAmount: roundMoney(
            Number(adjustment?.incentiveAmount ?? 0) + Number(scheduled?.bonus ?? 0)
          ),
          arrearsAmount: roundMoney(
            Number(adjustment?.arrearsAmount ?? 0) + Number(scheduled?.arrears ?? 0)
          ),
          advanceAmount: adjustment?.advanceAmount ?? 0,
          loanAmount: loanInstallments.has(String(row.employeeId))
            ? loanInstallments.get(String(row.employeeId))!
            : roundMoney(Number(adjustment?.loanAmount ?? 0)),
          ytdTaxable: ytdTotals.get(String(row.employeeId))?.ytdTaxable ?? 0,
          ytdTds: ytdTotals.get(String(row.employeeId))?.ytdTds ?? 0,
        };
      });
      const salaryRows = (
        await client.query(HR_SALARY_EFFECTIVE_LIST_SQL, [branchId, null, null, runDateAD])
      ).rows;
      const salaryIds = salaryRows.map((row: any) => String(row.id));
      const componentRows = salaryIds.length
        ? (await client.query(HR_SALARY_COMPONENTS_BY_SALARY_IDS_SQL, [salaryIds])).rows
        : [];
      const componentsBySalary = new Map<string, any[]>();
      for (const component of componentRows) {
        const list = componentsBySalary.get(String(component.salaryId)) || [];
        list.push(component);
        componentsBySalary.set(String(component.salaryId), list);
      }
      const structures = new Map<string, PayrollDraftStructure>();
      for (const salary of salaryRows) {
        structures.set(String(salary.employeeId), {
          id: String(salary.id),
          employeeId: String(salary.employeeId),
          ssfEligible: Boolean(salary.ssfEligible),
          tdsApplicable: !Boolean(salary.ssfEligible) && Boolean(salary.tdsApplicable),
          overtimeRate: Number(salary.overtimeRate ?? 0),
          components: componentsBySalary.get(String(salary.id)) || [],
        });
      }

      draft = buildPayrollDraft({
        periodKey,
        inputs,
        structures,
        config: statutoryConfig,
        rules: {
          prorationBasis: policy.prorationBasis,
          workingDaysInPeriod,
          overtimeEnabled: policy.overtimeEnabled,
          overtimeMultiplier: policy.overtimeMultiplier,
          overtimeCapHours: policy.overtimeCapHours,
        },
      });
    }

    const runId = `payrun-${crypto.randomUUID()}`;
    await client.query(
      PAYROLL_RUN_DRAFT_INSERT_SQL,
      payrollDraftInsertParams({
        id: runId,
        runNo,
        branchId,
        periodKey,
        runDateAD,
        runDateBS,
        grossTotal: draft.totals.gross,
        tdsTotal: draft.totals.tds,
        ssfTotal: draft.totals.ssf,
        advanceTotal: draft.totals.advance,
        loanTotal: draft.totals.loan,
        otherDeductionTotal: draft.totals.otherDeduction,
        incentiveTotal: draft.totals.incentive,
        arrearsTotal: draft.totals.arrears,
        netTotal: draft.totals.net,
        preparedBy: actorOf(req),
        statutoryConfigId: draft.statutoryConfigId,
        runType,
        prorationBasis: policy.prorationBasis,
        overtimeMultiplier: policy.overtimeMultiplier,
        overtimeCapHours: policy.overtimeCapHours,
      })
    );
    for (const line of draft.lines) {
      await client.query(
        PAYROLL_LINE_INSERT_SQL,
        payrollLineInsertParams({
          id: `payline-${crypto.randomUUID()}`,
          runId,
          employeeId: line.employeeId,
          employeeCode: line.employeeCode,
          employeeName: line.employeeName,
          bankName: line.bankName,
          bankAccount: line.bankAccount,
          periodKey,
          salaryId: line.salaryId,
          basicAmount: line.basicAmount,
          payableDays: line.payableDays,
          lopDays: line.lopDays,
          lopDeduction: line.lopDeduction,
          overtimeHours: line.overtimeHours,
          overtimeAmount: line.overtimeAmount,
          incentive: line.incentive,
          arrears: line.arrears,
          gross: line.gross,
          taxableAmount: line.taxableAmount,
          tds: line.tds,
          ssf: line.ssf,
          employerSsf: line.employerSsf,
          employeeSsfPercent: line.employeeSsfPercent,
          employerSsfPercent: line.employerSsfPercent,
          advance: line.advance,
          loan: line.loan,
          otherDeduction: line.otherDeduction,
          net: line.net,
        })
      );
    }
    if (scheduledItemIds.length > 0) {
      await client.query(HR_PAYROLL_SCHEDULE_MARK_APPLIED_SQL, [
        scheduledItemIds,
        runId,
        actorOf(req),
      ]);
    }

    const run = (await client.query(PAYROLL_RUN_BY_ID_SQL, [runId])).rows[0];
    const lines = (await client.query(PAYROLL_LINES_BY_RUN_SQL, [runId])).rows;
    await logAuditEvent(
      req,
      'CREATE_PAYROLL_RUN_DRAFT',
      'ACCOUNTING',
      `${
        runType === 'OFF_CYCLE' ? 'Prepared off-cycle payroll draft' : 'Prepared payroll draft'
      } ${runNo} for ${periodKey} at ${branchId}: ${draft.lines.length} employees, gross NPR ${draft.totals.gross.toFixed(2)}, net NPR ${draft.totals.net.toFixed(2)}, FY ${draft.fiscalYearCode}.`,
      branchId,
      client
    );
    return { run, lines, fiscalYearCode: draft.fiscalYearCode };
  }).catch((err) => {
    if (isUniqueViolation(err)) {
      throw new ApiError(409, `Payroll for ${periodKey} already exists for ${branchId}.`);
    }
    throw err;
  });

  return res.status(201).json({
    ...created.run,
    fiscalYearCode: created.fiscalYearCode,
    lines: created.lines,
  });
}

/** POST /api/payroll-runs/:id/approve — HR prepares, Finance approves. */
export async function post_payrollRunApprove(req: any, res: Response): Promise<any> {
  requireDb();
  requirePost(req);
  const scope = resolveScope(req, res);
  if (!scope) return;
  const id = text(req.params?.id, 50);
  if (!id) throw new ApiError(400, 'A payroll run id is required.');

  const approved = await withTransaction(async (client) => {
    const run = (await client.query(PAYROLL_RUN_LOCK_ROW_SQL, [id])).rows[0];
    if (!run) throw new ApiError(404, 'Payroll run not found.');
    if (!assertInScope(scope, String(run.branchId), res)) return null;
    if (String(run.status) !== 'DRAFT') {
      throw new ApiError(
        409,
        `Payroll run ${run.runNo} is ${run.status}; only a DRAFT can be approved.`
      );
    }
    const lines = (await client.query(PAYROLL_LINES_BY_RUN_SQL, [id])).rows;
    await assertTdsAllowedForLines(client, lines);
    const updated = (
      await client.query(PAYROLL_RUN_SET_APPROVED_SQL, [id, actorOf(req)])
    ).rows[0];
    await logAuditEvent(
      req,
      'APPROVE_PAYROLL_RUN',
      'ACCOUNTING',
      `Approved payroll run ${run.runNo} for ${run.periodKey} at ${run.branchId}: gross NPR ${Number(run.grossTotal).toFixed(2)}, net NPR ${Number(run.netTotal).toFixed(2)}.`,
      String(run.branchId),
      client
    );
    return { ...updated, lines };
  });
  if (!approved) return;
  return res.json(approved);
}

/** POST /api/payroll-runs/:id/post — post an approved draft to the ledger. */
export async function post_payrollRunPost(req: any, res: Response): Promise<any> {
  requireDb();
  requirePost(req);
  const scope = resolveScope(req, res);
  if (!scope) return;
  const id = text(req.params?.id, 50);
  if (!id) throw new ApiError(400, 'A payroll run id is required.');

  const posted = await withTransaction(async (client) => {
    const run = (await client.query(PAYROLL_RUN_LOCK_ROW_SQL, [id])).rows[0];
    if (!run) throw new ApiError(404, 'Payroll run not found.');
    if (!assertInScope(scope, String(run.branchId), res)) return null;
    if (String(run.status) === 'DRAFT') {
      throw new ApiError(409, `Payroll run ${run.runNo} must be approved before it can be posted.`);
    }
    if (String(run.status) !== 'APPROVED') {
      throw new ApiError(
        409,
        `Payroll run ${run.runNo} is ${run.status}; only an APPROVED run can be posted.`
      );
    }

    const lines = (await client.query(PAYROLL_LINES_BY_RUN_SQL, [id])).rows;
    const runNo = await issueNextDocNumber(
      String(run.branchId),
      'PAYROLL_RUN',
      String(run.runDateAD),
      client
    );
    const { journal } = await postPayrollRunSideEffects(client, req, {
      runId: id,
      runNo,
      branchId: String(run.branchId),
      periodKey: String(run.periodKey),
      dateAD: String(run.runDateAD),
      lines,
      actor: actorOf(req),
    });
    const updated = (
      await client.query(PAYROLL_RUN_SET_POSTED_SQL, [id, runNo, journal.id, actorOf(req)])
    ).rows[0];
    await logAuditEvent(
      req,
      'POST_PAYROLL_RUN',
      'ACCOUNTING',
      `Posted generated payroll run ${runNo} for ${run.periodKey} at ${run.branchId}: gross NPR ${Number(run.grossTotal).toFixed(2)}, net NPR ${Number(run.netTotal).toFixed(2)} (journal ${journal.journalNo}).`,
      String(run.branchId),
      client
    );
    return { ...updated, journal, journalNo: journal.journalNo, lines };
  });
  if (!posted) return;
  return res.json(posted);
}

/** DELETE /api/payroll-runs/:id — discard an unapproved DRAFT only. */
export async function delete_payrollRunDraft(req: any, res: Response): Promise<any> {
  requireDb();
  requirePrepare(req);
  const scope = resolveScope(req, res);
  if (!scope) return;
  const id = text(req.params?.id, 50);
  if (!id) throw new ApiError(400, 'A payroll run id is required.');

  const deleted = await withTransaction(async (client) => {
    const run = (await client.query(PAYROLL_RUN_LOCK_ROW_SQL, [id])).rows[0];
    if (!run) throw new ApiError(404, 'Payroll run not found.');
    if (!assertInScope(scope, String(run.branchId), res)) return false;
    if (String(run.status) !== 'DRAFT') {
      throw new ApiError(
        409,
        `Payroll run ${run.runNo} is ${run.status}; only a DRAFT can be discarded.`
      );
    }
    await client.query(HR_PAYROLL_SCHEDULE_RESET_FOR_RUN_SQL, [id, actorOf(req)]);
    await client.query(PAYROLL_RUN_DELETE_DRAFT_SQL, [id]);
    await logAuditEvent(
      req,
      'DISCARD_PAYROLL_RUN_DRAFT',
      'ACCOUNTING',
      `Discarded payroll draft ${run.runNo} for ${run.periodKey} at ${run.branchId}.`,
      String(run.branchId),
      client
    );
    return true;
  });
  if (!deleted) return;
  return res.status(204).send();
}

/** POST /api/payroll-runs/:id/pay — clear salary payable fully or in installments. */
export async function post_payrollPayment(req: any, res: Response): Promise<any> {
  requireDb();
  requirePost(req);
  const scope = resolveScope(req, res);
  if (!scope) return;
  const id = text(req.params?.id, 50);
  if (!id) throw new ApiError(400, 'A payroll run id is required.');
  const paymentMethod = text(req.body?.paymentMethod, 30).toUpperCase() || 'CASH';
  const requestedDate = optionalDate(req.body?.dateAD, 'dateAD');

  const paid = await withTransaction(async (client) => {
    const run = (await client.query(PAYROLL_RUN_LOCK_ROW_SQL, [id])).rows[0];
    if (!run) throw new ApiError(404, 'Payroll run not found.');
    if (!assertInScope(scope, String(run.branchId), res)) return null;
    if (String(run.status) === 'PAID') {
      throw new ApiError(409, `Payroll run ${run.runNo} is already paid (journal ${run.paidJournalId}).`);
    }
    if (String(run.status) !== 'POSTED') {
      throw new ApiError(
        409,
        `Payroll run ${run.runNo} is ${run.status}; only a POSTED run can be paid.`
      );
    }
    const runNet = roundMoney(Number(run.netTotal));
    const paidSoFar = roundMoney(Number(run.paidAmountTotal ?? 0));
    const remaining = roundMoney(Math.max(0, runNet - paidSoFar));
    if (remaining <= 0.005) {
      throw new ApiError(409, `Payroll run ${run.runNo} has no outstanding salary payable.`);
    }
    const rawAmount = req.body?.amount;
    const paymentAmount =
      rawAmount === undefined || rawAmount === null || rawAmount === ''
        ? remaining
        : roundMoney(nonNegativeAmount(rawAmount, 'Payment amount'));
    if (paymentAmount <= 0) {
      throw new ApiError(400, 'Payment amount must be greater than zero.');
    }
    if (paymentAmount > remaining + 0.005) {
      throw new ApiError(
        400,
        `Payment amount ${paymentAmount.toFixed(2)} exceeds the remaining salary payable ${remaining.toFixed(2)}.`
      );
    }
    const dateAD = requestedDate || String(run.runDateAD);
    if (!isAccountingDate(dateAD)) {
      throw new ApiError(400, 'Payment date must be a real date in YYYY-MM-DD form.');
    }
    if (dateAD < String(run.runDateAD)) {
      throw new ApiError(400, `Payment date ${dateAD} cannot precede the run date ${run.runDateAD}.`);
    }
    const paidDateBS = await bsDateOrThrow(dateAD, client);

    const lines = (await client.query(PAYROLL_LINES_BY_RUN_SQL, [id])).rows;
    let left = paymentAmount;
    const postingLines: any[] = [];
    const allocations: Array<{ id: string; amount: number }> = [];
    for (const line of lines) {
      if (left <= 0.005) break;
      const lineRemaining = roundMoney(
        Math.max(0, Number(line.net || 0) - Number(line.paidAmount || 0))
      );
      if (lineRemaining <= 0.005) continue;
      const take = roundMoney(Math.min(lineRemaining, left));
      if (take <= 0) continue;
      postingLines.push({ ...line, net: take });
      allocations.push({ id: String(line.id), amount: take });
      left = roundMoney(left - take);
    }
    if (left > 0.009) {
      throw new ApiError(409, 'Payroll run lines do not match the outstanding salary payable.');
    }
    const journal = await postPayrollPaymentJournal(client, {
      runId: id,
      runNo: String(run.runNo),
      branchId: String(run.branchId),
      periodKey: String(run.periodKey),
      dateAD,
      paymentMethod,
      lines: postingLines,
      actor: actorOf(req),
    });
    if (!journal) {
      throw new ApiError(400, 'This run has no net salary to pay: every employee line is fully deducted.');
    }
    for (const allocation of allocations) {
      await client.query(PAYROLL_LINE_ADD_PAID_SQL, [allocation.id, allocation.amount]);
    }
    const newPaidTotal = roundMoney(paidSoFar + paymentAmount);
    const fullyPaid = newPaidTotal >= roundMoney(runNet - 0.005);
    const updated = fullyPaid
      ? (
          await client.query(PAYROLL_RUN_SET_PAID_SQL, [
            id,
            journal.id,
            dateAD,
            paidDateBS,
            paymentMethod,
          ])
        ).rows[0]
      : (
          await client.query(PAYROLL_RUN_RECORD_PARTIAL_PAYMENT_SQL, [id, newPaidTotal])
        ).rows[0];
    const remainingAfter = roundMoney(Math.max(0, runNet - (fullyPaid ? runNet : newPaidTotal)));
    await logAuditEvent(
      req,
      'PAY_PAYROLL_RUN',
      'ACCOUNTING',
      fullyPaid
        ? `Paid payroll run ${run.runNo} for ${run.periodKey} at ${run.branchId}: net NPR ${runNet.toFixed(2)} via ${paymentMethod} (journal ${journal.journalNo}).`
        : `Recorded partial payment on payroll run ${run.runNo} for ${run.periodKey} at ${run.branchId}: NPR ${paymentAmount.toFixed(2)} via ${paymentMethod}, remaining NPR ${remainingAfter.toFixed(2)} (journal ${journal.journalNo}).`,
      String(run.branchId),
      client
    );
    const updatedLines = (await client.query(PAYROLL_LINES_BY_RUN_SQL, [id])).rows;
    return { run: updated, journal, lines: updatedLines };
  });

  if (!paid) return; // assertInScope already wrote the 403
  return res.json({
    ...paid.run,
    journal: paid.journal,
    journalNo: paid.journal.journalNo,
    lines: paid.lines,
  });
}
