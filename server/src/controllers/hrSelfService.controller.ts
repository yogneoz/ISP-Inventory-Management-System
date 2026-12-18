/**
 * Employee self-service — the signed-in employee's own profile and posted
 * payslips.
 *
 * Both reads are keyed by `employees.user_id`, never by an employee id the
 * caller supplies, and both are read-only. The profile uses the dedicated
 * own-profile projection; payslips are derived from immutable
 * `payroll_run_lines` snapshots and only POSTED/PAID runs are visible. A
 * caller cannot name another employee, login account or branch: every such
 * selector is refused instead of being ignored, so a future edit cannot
 * silently turn the endpoint into a company-wide read.
 *
 * The route gate and the controller check are both `hr-self-service`, which is
 * separate from the Finance `gl-view` grant. Branch scope is re-derived from
 * the session even though the lookup starts at the user id, so an employee
 * linked to a branch the account may no longer act on is refused.
 */
import type { Response } from 'express';
import {
  getPgConnected,
  permissionMatrix,
  pgPool,
  userPermissionOverrides,
  userPermissionSetGrants,
} from '../app';
import { effectivePermission } from '../services/permissionOverrides.service';
import { withTransaction } from '../db/transactions';
import { buildPayrollOutput } from '../services/payrollOutput.service';
import { getUserFromReq } from '../middleware/auth';
import { allowedBranchScope } from '../middleware/branchScope';
import { ApiError } from '../errors/ApiError';
import {
  HR_SELF_ATTENDANCE_SQL,
  HR_SELF_ATTENDANCE_WINDOW_DAYS,
  HR_SELF_ATTENDANCE_WINDOW_SQL,
  HR_SELF_DOCUMENTS_SQL,
  HR_SELF_DOCUMENT_EXPIRY_SOON_DAYS,
  HR_SELF_LEAVE_BALANCES_SQL,
  HR_SELF_LEAVE_REQUESTS_SQL,
  HR_SELF_PAYSLIPS_SQL,
  HR_SELF_PROFILE_SQL,
  HR_SELF_PROFILE_UPDATE_SQL,
} from '../models/hrSelfService.repo';
import {
  HR_SELF_EXPORT_BENEFITS_SQL,
  HR_SELF_EXPORT_CLAIMS_SQL,
  HR_SELF_EXPORT_LOANS_SQL,
} from '../models/hrPrivacy.repo';
import { HR_EMPLOYEE_PII_FIELDS, logSensitiveAccess } from '../services/hrPrivacy.service';
import { logAuditEvent } from '../services/audit.service';
import {
  cancelOwnLeaveRequest,
  createLeaveRequestFor,
  leaveRequestResponse,
} from '../services/hrLeaveRequestWrite.service';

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

function text(value: unknown, max: number): string {
  return typeof value === 'string' ? value.trim().slice(0, max) : '';
}

/** Authentication, database readiness and the ESS grant, in that order. */
function requireSelfService(req: any): any {
  if (!getPgConnected()) throw new ApiError(503, 'PostgreSQL is unavailable.');

  const user = getUserFromReq(req);
  if (!user || !user.id) throw new ApiError(401, 'Unauthorized: Authentication required');

  if (!holdsPermission(req, 'hr-self-service')) {
    throw new ApiError(403, 'Self-service requires the hr-self-service permission.');
  }
  return user;
}

/**
 * Resolve the caller's own employee and reject every selector that could name
 * a different record. `branchId=ALL` and another branch are refused; naming
 * the caller's own branch is allowed as a redundant filter.
 */
async function resolveOwnEmployee(req: any, user: any): Promise<any> {
  for (const selector of ['employeeId', 'userId', 'user_id']) {
    if (req.query?.[selector] !== undefined) {
      throw new ApiError(
        403,
        'Self-service always returns the signed-in employee; employee and user selectors are refused.'
      );
    }
  }

  const rawBranch = req.query?.branchId;
  if (rawBranch !== undefined && typeof rawBranch !== 'string') {
    throw new ApiError(403, 'Forbidden: self-service accepts at most one branch filter.');
  }
  const requestedBranch = text(rawBranch, 50);
  if (requestedBranch === 'ALL') {
    throw new ApiError(403, 'Forbidden: self-service does not widen to all branches.');
  }

  const employee = (await pgPool.query(HR_SELF_PROFILE_SQL, [user.id])).rows[0];
  if (!employee) {
    throw new ApiError(404, 'No employee record is linked to this account. Ask HR to link your login.');
  }

  const branchId = String(employee.branchId);
  if (requestedBranch && requestedBranch !== branchId) {
    throw new ApiError(403, 'Forbidden: this profile belongs to another branch.');
  }
  const allowed = allowedBranchScope(user);
  if (allowed && !allowed.has(branchId)) {
    throw new ApiError(403, 'Forbidden: this profile belongs to another branch.');
  }
  return employee;
}

/** Shape one stored run-line snapshot into the same payslip the run UI uses. */
function payslipFromLine(row: any, employee: any) {
  const run = {
    branchId: String(row.runBranchId),
    branchName: row.branchName || String(row.runBranchId),
    fiscalYearCode: row.fiscalYearCode || null,
    runNo: String(row.runNo),
    periodKey: String(row.runPeriodKey || row.periodKey),
    runDateAD: String(row.runDateAD),
    runDateBS: row.runDateBS || null,
    paidDateAD: row.paidDateAD || null,
    paymentMethod: row.paymentMethod || null,
    status: String(row.status),
  };
  return buildPayrollOutput(run, [row], [employee], true).payslips[0];
}

/** Shared attendance projection for the own-attendance read and data export. */
function selfAttendancePayload(window: any, rows: any[]) {
  const records = rows.map((row: any) => ({
    ...row,
    overtimeHours: Number(row.overtimeHours ?? 0),
  }));
  const summary: Record<string, number> = {
    totalDays: records.length,
    presentDays: 0,
    absentDays: 0,
    leaveDays: 0,
    halfDays: 0,
    holidayDays: 0,
    weekendDays: 0,
    overtimeHours: 0,
  };
  for (const record of records) {
    const key =
      record.status === 'PRESENT'
        ? 'presentDays'
        : record.status === 'ABSENT'
          ? 'absentDays'
          : record.status === 'LEAVE'
            ? 'leaveDays'
            : record.status === 'HALF_DAY'
              ? 'halfDays'
              : record.status === 'HOLIDAY'
                ? 'holidayDays'
                : record.status === 'WEEKEND'
                  ? 'weekendDays'
                  : null;
    if (key) summary[key] += 1;
    summary.overtimeHours += Number(record.overtimeHours ?? 0);
  }
  summary.overtimeHours = Math.round(summary.overtimeHours * 100) / 100;
  return {
    windowStartAD: window.windowStartAD,
    windowEndAD: window.windowEndAD,
    windowDays: HR_SELF_ATTENDANCE_WINDOW_DAYS,
    summary,
    records,
  };
}

/** GET /api/hr/self-service/profile — the caller's own employee record. */
export async function get_hrSelfServiceProfile(req: any, res: Response): Promise<any> {
  const user = requireSelfService(req);
  const employee = await resolveOwnEmployee(req, user);

  await logSensitiveAccess(req, {
    employeeId: employee.id,
    employeeCode: employee.employeeCode,
    employeeName: employee.name,
    branchId: String(employee.branchId),
    accessScope: 'SELF',
    fields: [...HR_EMPLOYEE_PII_FIELDS],
    source: 'GET /api/hr/self-service/profile',
  });

  res.setHeader('Cache-Control', 'private, no-store');
  return res.json(employee);
}

/**
 * GET /api/hr/self-service/payslips — the caller's own POSTED/PAID payslips.
 *
 * The list is derived from the immutable run-line snapshots, newest first. It
 * is deliberately not a run endpoint: there is no run id in the path, and the
 * SQL joins through `employees.user_id`, so a caller cannot ask for a run's
 * other employees. Draft and approved runs never enter the result.
 */
export async function get_hrSelfServicePayslips(req: any, res: Response): Promise<any> {
  const user = requireSelfService(req);
  const employee = await resolveOwnEmployee(req, user);
  const rows = (await pgPool.query(HR_SELF_PAYSLIPS_SQL, [user.id])).rows;
  const payslips = rows.map((row: any) => payslipFromLine(row, employee));

  res.setHeader('Cache-Control', 'private, no-store');
  return res.json({ payslips });
}

/**
 * GET /api/hr/self-service/leave — the caller's own leave balances and request
 * history. Read-only by design: there is no apply, cancel or approve path on
 * self-service, and both reads are keyed by `employees.user_id`.
 */
export async function get_hrSelfServiceLeave(req: any, res: Response): Promise<any> {
  const user = requireSelfService(req);
  await resolveOwnEmployee(req, user);
  const [balanceRows, requestRows] = await Promise.all([
    pgPool.query(HR_SELF_LEAVE_BALANCES_SQL, [user.id]),
    pgPool.query(HR_SELF_LEAVE_REQUESTS_SQL, [user.id]),
  ]);
  const balances = balanceRows.rows.map((row: any) => ({
    ...row,
    entitlementDays: Number(row.entitlementDays ?? 0),
    adjustmentDays: Number(row.adjustmentDays ?? 0),
    usedDays: Number(row.usedDays ?? 0),
    remainingDays: Number(row.remainingDays ?? 0),
  }));
  const requests = requestRows.rows.map((row: any) => ({
    ...row,
    daysCount: Number(row.daysCount ?? 0),
  }));

  res.setHeader('Cache-Control', 'private, no-store');
  return res.json({ balances, requests });
}

/**
 * GET /api/hr/self-service/documents — the caller's own document metadata.
 *
 * The vault has no issue-date column, so `issuedOnAD` is an explicit null and
 * the upload timestamp is returned separately. Downloads stay on the existing
 * authenticated content route, which repeats the own-record check; this
 * endpoint only builds its relative URL. No upload, replace, delete, submit or
 * approval path is exposed here.
 */
export async function get_hrSelfServiceDocuments(req: any, res: Response): Promise<any> {
  const user = requireSelfService(req);
  const employee = await resolveOwnEmployee(req, user);

  for (const selector of ['documentId', 'documentIds', 'document_ids']) {
    if (req.query?.[selector] !== undefined) {
      throw new ApiError(
        403,
        'Self-service always returns all of your documents; document-id selectors are refused.'
      );
    }
  }

  const rows = (await pgPool.query(HR_SELF_DOCUMENTS_SQL, [user.id])).rows;
  const summary = { totalDocuments: rows.length, expiringSoon: 0, expiredDocuments: 0 };
  const documents = rows.map((row: any) => {
    if (row.expiryStatus === 'EXPIRING') summary.expiringSoon += 1;
    if (row.expiryStatus === 'EXPIRED') summary.expiredDocuments += 1;
    return {
      ...row,
      byteSize: Number(row.byteSize ?? 0),
      issuedOnAD: null,
      contentUrl: `/api/employees/${encodeURIComponent(employee.id)}/documents/${encodeURIComponent(
        row.id
      )}/content`,
    };
  });

  res.setHeader('Cache-Control', 'private, no-store');
  return res.json({
    expirySoonDays: HR_SELF_DOCUMENT_EXPIRY_SOON_DAYS,
    summary,
    documents,
  });
}

/**
 * GET /api/hr/self-service/attendance — the caller's own attendance for the
 * rolling 90-day window ending today. Read-only by design: clock-in/out,
 * edits, deletes and approval stay on the HR attendance routes. The record
 * projection is intentionally small, and the summary is derived from the same
 * returned rows so it cannot drift from the table below it.
 */
export async function get_hrSelfServiceAttendance(req: any, res: Response): Promise<any> {
  const user = requireSelfService(req);
  await resolveOwnEmployee(req, user);

  const [windowResult, recordResult] = await Promise.all([
    pgPool.query(HR_SELF_ATTENDANCE_WINDOW_SQL, [HR_SELF_ATTENDANCE_WINDOW_DAYS]),
    pgPool.query(HR_SELF_ATTENDANCE_SQL, [user.id, HR_SELF_ATTENDANCE_WINDOW_DAYS]),
  ]);
  const payload = selfAttendancePayload(windowResult.rows[0], recordResult.rows);
  res.setHeader('Cache-Control', 'private, no-store');
  return res.json(payload);
}

/**
 * GET /api/hr/self-service/export — the caller's own HR data as a JSON
 * download. The identity and branch are resolved from the signed-in account
 * (selectors are refused by resolveOwnEmployee); the export includes profile,
 * payslips, leave, attendance, document metadata, benefits, expense claims
 * and loans. The read writes an audit row and a sensitive-access log row.
 */
export async function get_hrSelfServiceExport(req: any, res: Response): Promise<any> {
  const user = requireSelfService(req);
  const employee = await resolveOwnEmployee(req, user);

  const [
    payslipRows,
    balanceRows,
    requestRows,
    windowRows,
    attendanceRows,
    documentRows,
    benefitRows,
    claimRows,
    loanRows,
  ] = await Promise.all([
    pgPool.query(HR_SELF_PAYSLIPS_SQL, [user.id]),
    pgPool.query(HR_SELF_LEAVE_BALANCES_SQL, [user.id]),
    pgPool.query(HR_SELF_LEAVE_REQUESTS_SQL, [user.id]),
    pgPool.query(HR_SELF_ATTENDANCE_WINDOW_SQL, [HR_SELF_ATTENDANCE_WINDOW_DAYS]),
    pgPool.query(HR_SELF_ATTENDANCE_SQL, [user.id, HR_SELF_ATTENDANCE_WINDOW_DAYS]),
    pgPool.query(HR_SELF_DOCUMENTS_SQL, [user.id]),
    pgPool.query(HR_SELF_EXPORT_BENEFITS_SQL, [user.id]),
    pgPool.query(HR_SELF_EXPORT_CLAIMS_SQL, [user.id]),
    pgPool.query(HR_SELF_EXPORT_LOANS_SQL, [user.id]),
  ]);

  const payslips = payslipRows.rows.map((row: any) => payslipFromLine(row, employee));
  const balances = balanceRows.rows.map((row: any) => ({
    ...row,
    entitlementDays: Number(row.entitlementDays ?? 0),
    adjustmentDays: Number(row.adjustmentDays ?? 0),
    usedDays: Number(row.usedDays ?? 0),
    remainingDays: Number(row.remainingDays ?? 0),
  }));
  const requests = requestRows.rows.map((row: any) => ({
    ...row,
    daysCount: Number(row.daysCount ?? 0),
  }));
  const documents = documentRows.rows.map((row: any) => ({
    ...row,
    byteSize: Number(row.byteSize ?? 0),
    issuedOnAD: null,
  }));
  const documentSummary = {
    totalDocuments: documents.length,
    expiringSoon: documents.filter((row: any) => row.expiryStatus === 'EXPIRING').length,
    expiredDocuments: documents.filter((row: any) => row.expiryStatus === 'EXPIRED').length,
  };
  const benefits = benefitRows.rows.map((row: any) => ({
    ...row,
    coverageAmount: Number(row.coverageAmount ?? 0),
    employeeContribution: Number(row.employeeContribution ?? 0),
    employerContribution: Number(row.employerContribution ?? 0),
  }));
  const expenseClaims = claimRows.rows.map((row: any) => ({
    ...row,
    amount: Number(row.amount ?? 0),
    receiptAttached: Boolean(row.receiptAttached),
  }));
  const loans = loanRows.rows.map((row: any) => ({
    ...row,
    principalAmount: Number(row.principalAmount ?? 0),
    installmentAmount: Number(row.installmentAmount ?? 0),
    remainingBalance: Number(row.remainingBalance ?? 0),
  }));

  const payload = {
    exportVersion: 1,
    generatedAt: new Date().toISOString(),
    profile: employee,
    payslips,
    leave: { balances, requests },
    attendance: selfAttendancePayload(windowRows.rows[0], attendanceRows.rows),
    documents: {
      expirySoonDays: HR_SELF_DOCUMENT_EXPIRY_SOON_DAYS,
      summary: documentSummary,
      documents,
    },
    benefits,
    expenseClaims,
    loans,
  };

  await logAuditEvent(
    req,
    'EXPORT_SELF_SERVICE_DATA',
    'AUTH',
    `Exported own self-service data for employee ${employee.employeeCode}`,
    String(employee.branchId)
  );
  await logSensitiveAccess(req, {
    employeeId: employee.id,
    employeeCode: employee.employeeCode,
    employeeName: employee.name,
    branchId: String(employee.branchId),
    accessScope: 'SELF',
    fields: ['profile', 'payslips', 'leave', 'attendance', 'documents', 'benefits', 'expenseClaims', 'loans'],
    source: 'GET /api/hr/self-service/export',
  });

  const safeCode = String(employee.employeeCode).replace(/[^A-Za-z0-9._-]/g, '_');
  res.setHeader('Content-Type', 'application/json; charset=utf-8');
  res.setHeader('Content-Disposition', `attachment; filename="my-data-export-${safeCode}.json"`);
  res.setHeader('Cache-Control', 'private, no-store');
  return res.json(payload);
}

/**
 * The fields an employee owns about themselves. Everything else on the row is
 * HR's: a PUT naming one of those fields is refused, not silently ignored, so a
 * client cannot believe it changed a salary or a bank account.
 */
export const HR_SELF_EDITABLE_FIELDS = [
  'personalContact',
  'personalEmail',
  'address',
  'emergencyContactPerson',
  'emergencyContactNumber',
  'profilePhoto',
] as const;

/** Mirrors the client's PROFILE_PHOTO_MAX_BYTES (utils/photoCrop). */
export const HR_SELF_PHOTO_MAX_BYTES = 150 * 1024;

const HR_SELF_HR_ONLY_FIELDS = [
  'employeeCode',
  'name',
  'employeeId',
  'userId',
  'branchId',
  'role',
  'status',
  'isActive',
  'department',
  'designation',
  'designationCode',
  'employmentType',
  'workStation',
  'joiningDateAD',
  'contractExpiryAD',
  'dateOfBirthAD',
  'internalEmail',
  'panNumber',
  'ssfNumber',
  'ssfEligible',
  'tdsApplicable',
  'bankName',
  'bankAccount',
  'monthlySalary',
] as const;

const PHONE_PATTERN = /^[0-9+()\-\s]{6,30}$/;
const EMAIL_PATTERN = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;
const PHOTO_DATA_URL = /^data:image\/(jpeg|png|webp);base64,[A-Za-z0-9+/]+={0,2}$/;

/** Trimmed text or null; a blank field clears the stored value. */
function editableText(
  value: unknown,
  max: number,
  label: string,
  pattern?: RegExp
): string | null {
  if (value === null || value === undefined) return null;
  if (typeof value !== 'string') throw new ApiError(400, `${label} must be text.`);
  const trimmed = value.trim();
  if (!trimmed) return null;
  if (trimmed.length > max) {
    throw new ApiError(400, `${label} is longer than ${max} characters.`);
  }
  if (pattern && !pattern.test(trimmed)) {
    throw new ApiError(400, `${label} has an unexpected format.`);
  }
  return trimmed;
}

/**
 * PUT /api/hr/self-service/profile — the caller edits their own contact card
 * and photo.
 *
 * The record still comes from the session (`employees.user_id`), never from the
 * body, and the write runs under the same branch scope as the read. The photo
 * must be a JPEG/PNG/WebP data URL within the size the client produces, so a
 * caller cannot park an arbitrary blob in the column.
 */
export async function put_hrSelfServiceProfile(req: any, res: Response): Promise<any> {
  const user = requireSelfService(req);
  const employee = await resolveOwnEmployee(req, user);

  const body = req.body;
  if (!body || typeof body !== 'object' || Array.isArray(body)) {
    throw new ApiError(400, 'A profile object is required.');
  }

  for (const field of HR_SELF_HR_ONLY_FIELDS) {
    if (Object.hasOwn(body, field)) {
      throw new ApiError(400, `${field} is managed by HR and cannot be edited from self-service.`);
    }
  }
  const unknown = Object.keys(body).filter(
    (key) => !(HR_SELF_EDITABLE_FIELDS as readonly string[]).includes(key)
  );
  if (unknown.length) {
    throw new ApiError(
      400,
      `These fields cannot be edited from self-service: ${unknown.join(', ')}.`
    );
  }

  // A partial save updates only the fields it names. An omitted field keeps the
  // stored value; an explicit null or blank field clears it.
  const has = (field: string) => Object.prototype.hasOwnProperty.call(body, field);
  const personalContact = has('personalContact')
    ? editableText(body.personalContact, 30, 'Personal contact', PHONE_PATTERN)
    : employee.personalContact;
  const personalEmail = has('personalEmail')
    ? editableText(body.personalEmail, 150, 'Personal e-mail', EMAIL_PATTERN)
    : employee.personalEmail;
  const address = has('address') ? editableText(body.address, 500, 'Address') : employee.address;
  const emergencyContactPerson = has('emergencyContactPerson')
    ? editableText(body.emergencyContactPerson, 150, 'Emergency contact person')
    : employee.emergencyContactPerson;
  const emergencyContactNumber = has('emergencyContactNumber')
    ? editableText(
        body.emergencyContactNumber,
        30,
        'Emergency contact number',
        PHONE_PATTERN
      )
    : employee.emergencyContactNumber;

  let profilePhoto: string | null = employee.profilePhoto;
  let photoChanged = false;
  if (has('profilePhoto')) {
    if (body.profilePhoto === null || body.profilePhoto === undefined) {
      profilePhoto = null;
      photoChanged = true;
    } else {
      if (typeof body.profilePhoto !== 'string' || !PHOTO_DATA_URL.test(body.profilePhoto)) {
        throw new ApiError(400, 'The profile photo must be a JPEG, PNG or WebP data URL.');
      }
      const base64 = body.profilePhoto.slice(body.profilePhoto.indexOf(',') + 1);
      const padding = base64.endsWith('==') ? 2 : base64.endsWith('=') ? 1 : 0;
      const bytes = Math.floor((base64.length * 3) / 4) - padding;
      if (bytes > HR_SELF_PHOTO_MAX_BYTES) {
        throw new ApiError(413, 'The profile photo is larger than 150 KB after resizing.');
      }
      profilePhoto = body.profilePhoto;
      photoChanged = true;
    }
  }

  const refreshed = await withTransaction(async (client) => {
    await client.query(HR_SELF_PROFILE_UPDATE_SQL, [
      employee.id,
      personalContact,
      personalEmail,
      address,
      emergencyContactPerson,
      emergencyContactNumber,
      profilePhoto,
      user.id,
    ]);

    await logAuditEvent(
      req,
      'UPDATE_SELF_SERVICE_PROFILE',
      'AUTH',
      `Updated own self-service contact details${photoChanged && profilePhoto ? ' and profile photo' : ''}`,
      String(employee.branchId),
      client
    );

    return (await client.query(HR_SELF_PROFILE_SQL, [user.id])).rows[0];
  });

  res.setHeader('Cache-Control', 'private, no-store');
  return res.json(refreshed);
}

/**
 * POST /api/hr/self-service/leave — the signed-in employee files their own
 * leave request.
 *
 * The employee is resolved from `employees.user_id`, never from the body. A
 * body that names a DIFFERENT employee is refused rather than ignored, so this
 * route can never become a way to file leave in someone else's name. The
 * overlap lock, validation and audit row are the register's own path (see
 * services/hrLeaveRequestWrite.service.ts); only the identity differs.
 */
export async function post_hrSelfServiceLeave(req: any, res: Response): Promise<any> {
  const user = requireSelfService(req);
  const employee = await resolveOwnEmployee(req, user);

  for (const selector of ['employeeId', 'userId', 'user_id']) {
    const supplied = req.body?.[selector];
    if (supplied !== undefined && String(supplied) !== String(employee.id)) {
      throw new ApiError(
        403,
        'Self-service always writes the signed-in employee; employee selectors are refused.'
      );
    }
  }

  const saved = await createLeaveRequestFor(req, employee, req.body || {});
  res.setHeader('Cache-Control', 'private, no-store');
  return res.status(201).json(leaveRequestResponse(saved));
}

/**
 * POST /api/hr/self-service/leave/:id/cancel — withdraw one of the caller's own
 * requests. Another employee's id is reported as 404, not 403, so the route does
 * not confirm that a request exists outside the caller's records.
 */
export async function post_hrSelfServiceLeaveCancel(req: any, res: Response): Promise<any> {
  const user = requireSelfService(req);
  const employee = await resolveOwnEmployee(req, user);

  const saved = await cancelOwnLeaveRequest(req, employee, req.params?.id);
  res.setHeader('Cache-Control', 'private, no-store');
  return res.json(leaveRequestResponse(saved));
}
