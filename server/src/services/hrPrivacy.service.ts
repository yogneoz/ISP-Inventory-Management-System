/**
 * P2-14 privacy controls — sensitive-field access logging.
 *
 * A read that discloses PAN, SSF, bank, salary, medical or other personal
 * fields appends one row to `hr_sensitive_access_logs` before the response
 * leaves the server. The request user and branch come from the session; the
 * caller passes only the subject and the field names actually disclosed.
 */
import { randomUUID } from 'node:crypto';
import { getPgConnected, pgPool } from '../app';
import { getUserFromReq } from '../middleware/auth';
import { HR_SENSITIVE_ACCESS_INSERT_SQL } from '../models/hrPrivacy.repo';

/** Fields a read-only HR caller must not receive from the employee master. */
export const HR_EMPLOYEE_PII_FIELDS = [
  'dateOfBirthAD',
  'address',
  'personalContact',
  'emergencyContactPerson',
  'emergencyContactNumber',
  'personalEmail',
  'panNumber',
  'ssfNumber',
  'bankName',
  'bankAccount',
  'monthlySalary',
] as const;

/** Personal fields in the F1 employee profile payload. */
export const HR_PROFILE_PII_FIELDS = [
  'fatherName',
  'grandfatherName',
  'permanentAddress',
  'localAddress',
  'emergencyContactAddress',
  'emergencyContactRelation',
  'bloodGroup',
  'medicalConditions',
  'medicalDetails',
  'accidentDetails',
  'caseDetails',
  'declarationDateAD',
  'declarationName',
] as const;

export type SensitiveAccessScope = 'HR' | 'SELF';

export interface SensitiveAccessInput {
  employeeId?: string | null;
  employeeCode?: string | null;
  employeeName?: string | null;
  branchId?: string | null;
  accessScope: SensitiveAccessScope;
  fields: readonly string[];
  source: string;
}

/**
 * Append one sensitive-field access row. Returns without writing in demo mode
 * (PostgreSQL down); the read itself already refused to disclose data there.
 */
export async function logSensitiveAccess(req: any, input: SensitiveAccessInput): Promise<void> {
  if (!getPgConnected()) return;
  const user = getUserFromReq(req);
  const fields = Array.from(new Set(input.fields.map((field) => String(field).trim()).filter(Boolean)));
  if (fields.length === 0) return;
  const branchId = input.branchId && input.branchId !== 'ALL' ? String(input.branchId) : null;

  await pgPool.query(HR_SENSITIVE_ACCESS_INSERT_SQL, [
    `hr-priv-${randomUUID()}`,
    user?.id || null,
    user?.email || '',
    user?.name || '',
    user?.role || null,
    input.employeeId || null,
    input.employeeCode || null,
    input.employeeName || null,
    branchId,
    input.accessScope,
    fields,
    input.source,
  ]);
}
