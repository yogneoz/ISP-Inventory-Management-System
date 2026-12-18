/**
 * Scheduled HR jobs with an append-only run log, safe re-run and failure
 * visibility.
 *
 * The two jobs wrap the same leave-policy SQL the manual endpoints use:
 * monthly accrual and year-end carry-forward. A successful attempt is written
 * in the same transaction as its work; a failed attempt rolls the work back and
 * writes a FAILED row so the screen can warn and an operator can retry. The
 * advisory lock plus the partial unique success index makes a retry of a
 * completed period a no-op instead of a duplicate.
 */
import { randomUUID } from 'node:crypto';
import { withTransaction } from '../db/transactions';
import { businessDateAD } from '../../../shared/businessDate';
import { ApiError } from '../errors/ApiError';
import { logAuditEvent } from './audit.service';
import { resolveBsDateForLedger } from '../utils/bsDate';
import {
  HR_LEAVE_ACCRUAL_UPSERT_SQL,
  HR_LEAVE_CARRY_FORWARD_CALC_SQL,
  HR_LEAVE_CARRY_FORWARD_CLEAR_SQL,
  HR_LEAVE_CARRY_FORWARD_UPSERT_SQL,
} from '../models/hrLeavePolicy.repo';
import {
  HR_JOB_ADVISORY_LOCK_SQL,
  HR_JOB_RUNS_LIST_SQL,
  HR_JOB_RUN_INSERT_SQL,
  HR_JOB_SUCCESS_EXISTS_SQL,
} from '../models/hrJobs.repo';

export interface HrJobDefinition {
  key: 'LEAVE_ACCRUAL' | 'LEAVE_CARRY_FORWARD';
  name: string;
  description: string;
  periodFormat: 'YYYY-MM' | 'YYYY';
  schedule: string;
}

export const HR_JOB_DEFINITIONS: HrJobDefinition[] = [
  {
    key: 'LEAVE_ACCRUAL',
    name: 'Monthly leave accrual',
    description: 'Adds the monthly accrual grant for active employees on monthly-accrual leave types.',
    periodFormat: 'YYYY-MM',
    schedule: 'Monthly — run for the current month after the attendance month closes.',
  },
  {
    key: 'LEAVE_CARRY_FORWARD',
    name: 'Year-end leave carry-forward',
    description: 'Carries unused capped leave days from one year into the next and sets their expiry.',
    periodFormat: 'YYYY',
    schedule: 'Yearly — in January, with the previous year as the period.',
  },
];

export interface HrJobActor {
  email: string;
  name: string;
  role?: string | null;
  branchId?: string | null;
  id?: string | null;
}

export interface RunHrJobInput {
  jobKey: string;
  periodKey?: string | null;
  branchId: string | null;
  allowed: string[] | null;
  actor: HrJobActor;
  triggeredBy?: string | null;
}

export interface HrJobRunRow {
  id: string;
  jobKey: string;
  scopeKey: string;
  periodKey: string;
  status: 'SUCCESS' | 'FAILED';
  summary: string | null;
  errorMessage: string | null;
  durationMs: number;
  triggeredBy: string | null;
  createdAt: string;
}

export function findHrJobDefinition(jobKey: string): HrJobDefinition | undefined {
  return HR_JOB_DEFINITIONS.find((definition) => definition.key === jobKey);
}

/** Current period an operator would normally run, derived from the business date. */
export function suggestedPeriodKey(jobKey: string, asOf = businessDateAD()): string {
  const [year, month] = asOf.split('-');
  if (jobKey === 'LEAVE_ACCRUAL') return `${year}-${month}`;
  if (jobKey === 'LEAVE_CARRY_FORWARD') {
    // Carry-forward is a January task for the year that just ended; before
    // January the current year is shown so the operator can choose deliberately.
    const y = Number(year);
    return String(month === '01' ? y - 1 : y);
  }
  return '';
}

export function normalizeHrJobPeriod(jobKey: string, raw: unknown): string {
  const definition = findHrJobDefinition(jobKey);
  if (!definition) throw new ApiError(404, `Unknown HR job "${jobKey}".`);
  const value = typeof raw === 'string' ? raw.trim() : '';
  if (definition.periodFormat === 'YYYY-MM') {
    const match = value.match(/^(\d{4})-(0[1-9]|1[0-2])$/);
    if (!match) throw new ApiError(400, 'Accrual period must use YYYY-MM form.');
    const year = Number(match[1]);
    if (year < 2000 || year > 2100) throw new ApiError(400, 'Accrual year must be between 2000 and 2100.');
    return value;
  }
  const match = value.match(/^(\d{4})$/);
  if (!match) throw new ApiError(400, 'Carry-forward period must be a four-digit year.');
  const year = Number(match[1]);
  if (year < 2000 || year >= 2100) {
    throw new ApiError(400, 'Carry-forward year must be between 2000 and 2099.');
  }
  return value;
}

function actorReq(actor: HrJobActor): any {
  return {
    user: {
      id: actor.id || null,
      email: actor.email,
      name: actor.name,
      role: actor.role || null,
      branchId: actor.branchId || null,
    },
  };
}

async function runLeaveAccrual(
  client: any,
  periodKey: string,
  branchId: string | null,
  allowed: string[] | null,
  actor: HrJobActor
): Promise<string> {
  const [year, month] = periodKey.split('-').map(Number);
  const rows = (
    await client.query(HR_LEAVE_ACCRUAL_UPSERT_SQL, [
      year,
      month,
      actor.email || actor.name,
      branchId,
      allowed,
    ])
  ).rows;
  const summary = `${rows.length} balance row(s) accrued for ${periodKey}`;
  await logAuditEvent(
    actorReq(actor),
    'RUN_HR_JOB_LEAVE_ACCRUAL',
    'ACCOUNTING',
    `Scheduled leave accrual ${periodKey}: ${summary}`,
    branchId || undefined,
    client
  );
  return summary;
}

async function runLeaveCarryForward(
  client: any,
  periodKey: string,
  branchId: string | null,
  allowed: string[] | null,
  actor: HrJobActor
): Promise<string> {
  const fromYear = Number(periodKey);
  const toYear = fromYear + 1;
  const actorName = actor.email || actor.name;
  await client.query(HR_LEAVE_CARRY_FORWARD_CLEAR_SQL, [actorName, toYear, branchId, allowed]);
  const candidates = (
    await client.query(HR_LEAVE_CARRY_FORWARD_CALC_SQL, [fromYear, toYear, branchId, allowed])
  ).rows;
  let carried = 0;
  let totalDays = 0;
  for (const row of candidates) {
    const days = Number(row.carryDays ?? 0);
    if (days <= 0) continue;
    const expiryDate = row.expiryDate ? String(row.expiryDate) : null;
    const expiryDateBS = expiryDate ? await resolveBsDateForLedger(expiryDate, client) : null;
    await client.query(HR_LEAVE_CARRY_FORWARD_UPSERT_SQL, [
      String(row.employeeId),
      String(row.leaveTypeId),
      toYear,
      String(row.branchId),
      days,
      expiryDate,
      actorName,
      expiryDateBS,
    ]);
    carried += 1;
    totalDays = Math.round((totalDays + days) * 100) / 100;
  }
  const summary = `${carried} balance row(s) carried from ${fromYear} to ${toYear}, ${totalDays} day(s)`;
  await logAuditEvent(
    actorReq(actor),
    'RUN_HR_JOB_LEAVE_CARRY_FORWARD',
    'ACCOUNTING',
    `Scheduled leave carry-forward ${fromYear} -> ${toYear}: ${summary}`,
    branchId || undefined,
    client
  );
  return summary;
}

async function executeJob(
  client: any,
  definition: HrJobDefinition,
  periodKey: string,
  branchId: string | null,
  allowed: string[] | null,
  actor: HrJobActor
): Promise<string> {
  if (definition.key === 'LEAVE_ACCRUAL') {
    return runLeaveAccrual(client, periodKey, branchId, allowed, actor);
  }
  return runLeaveCarryForward(client, periodKey, branchId, allowed, actor);
}

/**
 * Run one scheduled HR job. Returns `skipped: true` with the existing SUCCESS
 * row when this job/scope/period already completed.
 */
export async function runHrJob(
  input: RunHrJobInput
): Promise<{ skipped: boolean; run: HrJobRunRow }> {
  const definition = findHrJobDefinition(input.jobKey);
  if (!definition) throw new ApiError(404, `Unknown HR job "${input.jobKey}".`);
  const periodKey = normalizeHrJobPeriod(definition.key, input.periodKey);
  const scopeKey = input.branchId || 'ALL';
  const triggeredBy = input.triggeredBy || input.actor.email || input.actor.name || 'system';
  const lockKey = `hr-job:${definition.key}:${scopeKey}:${periodKey}`;
  const started = Date.now();

  try {
    return await withTransaction(async (client) => {
      await client.query(HR_JOB_ADVISORY_LOCK_SQL, [lockKey]);
      const existing = await client.query(HR_JOB_SUCCESS_EXISTS_SQL, [
        definition.key,
        scopeKey,
        periodKey,
      ]);
      if (existing.rows[0]) {
        return { skipped: true, run: existing.rows[0] as HrJobRunRow };
      }
      const summary = await executeJob(
        client,
        definition,
        periodKey,
        input.branchId,
        input.allowed,
        input.actor
      );
      const inserted = await client.query(HR_JOB_RUN_INSERT_SQL, [
        `hr-job-run-${randomUUID()}`,
        definition.key,
        scopeKey,
        periodKey,
        'SUCCESS',
        summary,
        null,
        Date.now() - started,
        triggeredBy,
      ]);
      return { skipped: false, run: inserted.rows[0] as HrJobRunRow };
    });
  } catch (err: any) {
    if (err instanceof ApiError && err.status && err.status < 500) throw err;
    const message = String(err?.message || 'The job failed.').slice(0, 1000);
    try {
      await withTransaction(async (client) => {
        await client.query(HR_JOB_RUN_INSERT_SQL, [
          `hr-job-run-${randomUUID()}`,
          definition.key,
          scopeKey,
          periodKey,
          'FAILED',
          null,
          message,
          Date.now() - started,
          triggeredBy,
        ]);
      });
    } catch {
      // The original failure is the useful error; a failed log write must not
      // hide it.
    }
    throw new ApiError(500, `HR job ${definition.key} failed: ${message}`);
  }
}

export async function listHrJobs(
  client: { query: (sql: string, params?: any[]) => Promise<{ rows: any[] }> },
  scopeKeys: string[] | null,
  asOf = businessDateAD()
): Promise<{
  jobs: Array<HrJobDefinition & {
    suggestedPeriodKey: string;
    lastRun: HrJobRunRow | null;
    recentRuns: HrJobRunRow[];
    warning: boolean;
  }>;
  warning: boolean;
  failureCount: number;
}> {
  const rows =
    scopeKeys && scopeKeys.length === 0
      ? []
      : ((await client.query(HR_JOB_RUNS_LIST_SQL, [scopeKeys])).rows as HrJobRunRow[]);
  const jobs = HR_JOB_DEFINITIONS.map((definition) => {
    const runs = rows.filter((row) => row.jobKey === definition.key);
    const lastRun = runs[0] || null;
    const warning = Boolean(lastRun && lastRun.status === 'FAILED');
    return {
      ...definition,
      suggestedPeriodKey: suggestedPeriodKey(definition.key, asOf),
      lastRun,
      recentRuns: runs.slice(0, 10),
      warning,
    };
  });
  const failedJobs = jobs.filter((job) => job.warning);
  return { jobs, warning: failedJobs.length > 0, failureCount: failedJobs.length };
}
