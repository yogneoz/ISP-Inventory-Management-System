/**
 * Generated payroll draft.
 *
 * A draft is a snapshot, not a projection: payable/LOP days, overtime, the
 * prorated basic, the employee and employer SSF split and TDS are written onto
 * each line when Finance prepares the month. Later attendance corrections or
 * a statutory-rate edit therefore cannot silently rewrite an approved run.
 *
 * Formula:
 *   lopDeduction = monthlyGross × lopDays / daysInMonth
 *   overtime     = overtimeHours × structure.overtimeRate
 *   gross        = monthlyGross − lopDeduction + overtime + incentive + arrears
 *   basic        = structure BASIC × (monthlyGross − lopDeduction) / monthlyGross
 *   employee SSF = basic × configured employee rate
 *   taxable      = gross − employee SSF
 *   TDS          = 0 when SSF-eligible (SSF includes salary tax) or when TDS
 *                  is not applicable, otherwise progressive configured monthly bands
 *   net          = gross − employee SSF − TDS − advance − loan
 *
 * Incentives and arrears are one-off period earnings, so they add to gross and
 * taxable pay after the monthly salary has been prorated for LOP. Advances and
 * loan installments are period recoveries and reduce net only. Employer SSF is
 * a company cost and is stored for reporting, not deducted from the employee or
 * credited by the payroll journal.
 */
import { ApiError } from '../errors/ApiError';
import { round2 } from './statutoryCalc.service';
import { calculateStatutory, type StatutorySlabInput } from './statutoryCalc.service';

export interface PayrollDraftInput {
  employeeId: string;
  employeeCode: string;
  employeeName: string;
  bankName?: string | null;
  bankAccount?: string | null;
  branchId: string;
  payableDays: number | string;
  lopDays: number | string;
  overtimeHours: number | string;
  incentiveAmount?: number | string;
  arrearsAmount?: number | string;
  advanceAmount?: number | string;
  loanAmount?: number | string;
  /** Taxable pay already earned earlier in this fiscal year. */
  ytdTaxable?: number | string;
  /** TDS already withheld earlier in this fiscal year. */
  ytdTds?: number | string;
}

export interface PayrollDraftComponent {
  componentCode: string;
  componentName?: string;
  kind: string;
  amount: number | string;
  isTaxable?: boolean;
  isSsfApplicable?: boolean;
  /** Accepted aliases for callers that pass the write shape. */
  taxable?: boolean;
  ssfApplicable?: boolean;
}

export interface PayrollDraftStructure {
  id: string;
  employeeId: string;
  ssfEligible: boolean;
  tdsApplicable?: boolean;
  overtimeRate: number | string;
  components: PayrollDraftComponent[];
}

export interface PayrollDraftConfig {
  id: string;
  fiscalYearCode?: string;
  employeeSsfPercent: number | string;
  employerSsfPercent: number | string;
  slabs: StatutorySlabInput[];
  /** This period's position in the fiscal year, 1-based. */
  periodIndex?: number;
  /** Number of payroll months in the fiscal year. */
  periodsInYear?: number;
}

export interface PayrollDraftLine {
  employeeId: string;
  employeeCode: string;
  employeeName: string;
  bankName: string | null;
  bankAccount: string | null;
  salaryId: string | null;
  basicAmount: number;
  payableDays: number;
  lopDays: number;
  lopDeduction: number;
  overtimeHours: number;
  overtimeAmount: number;
  incentive: number;
  arrears: number;
  gross: number;
  /** Gross pay less non-taxable earnings and employee SSF: the TDS base. */
  taxableAmount: number;
  tds: number;
  ssf: number;
  employerSsf: number;
  /** The rates the two SSF shares were computed at, snapshotted onto the line. */
  employeeSsfPercent: number;
  employerSsfPercent: number;
  advance: number;
  loan: number;
  /** Fixed DEDUCTION components from the structure, withheld from net pay. */
  otherDeduction: number;
  net: number;
}

export interface PayrollDraftTotals {
  gross: number;
  tds: number;
  ssf: number;
  advance: number;
  loan: number;
  otherDeduction: number;
  incentive: number;
  arrears: number;
  net: number;
}

export interface PayrollDraft {
  lines: PayrollDraftLine[];
  totals: PayrollDraftTotals;
  statutoryConfigId: string;
  fiscalYearCode: string | null;
}

export interface PayrollDraftRules {
  prorationBasis?: 'CALENDAR_DAYS' | 'WORKING_DAYS' | 'FIXED_30';
  /** Weekdays minus branch holidays in the period; used by WORKING_DAYS. */
  workingDaysInPeriod?: number;
  overtimeEnabled?: boolean;
  overtimeMultiplier?: number | string;
  /** Null means no monthly cap; 0 blocks all overtime. */
  overtimeCapHours?: number | string | null;
}

export interface PayrollOffCycleInput {
  employeeId: string;
  employeeCode: string;
  employeeName: string;
  bankName?: string | null;
  bankAccount?: string | null;
  ssfEligible?: boolean;
  tdsApplicable?: boolean;
  bonus: number | string;
  arrears: number | string;
  ytdTaxable?: number | string;
  ytdTds?: number | string;
}

function daysInPeriod(periodKey: string): number {
  const [year, month] = periodKey.split('-').map(Number);
  return new Date(Date.UTC(year, month, 0)).getUTCDate();
}

export function buildPayrollDraft(input: {
  periodKey: string;
  inputs: PayrollDraftInput[];
  structures: Map<string, PayrollDraftStructure>;
  config: PayrollDraftConfig;
  rules?: PayrollDraftRules;
}): PayrollDraft {
  if (input.inputs.length === 0) {
    throw new ApiError(422, 'Payroll cannot be generated: there are no active employees in this branch.');
  }

  const missing = input.inputs
    .filter((employee) => !input.structures.has(employee.employeeId))
    .map((employee) => employee.employeeCode);
  if (missing.length > 0) {
    throw new ApiError(
      422,
      `No salary structure is effective for: ${missing.join(', ')}. Add one before generating payroll.`
    );
  }

  const daysInMonth = daysInPeriod(input.periodKey);
  const rules = input.rules || {};
  const prorationBasis = rules.prorationBasis || 'CALENDAR_DAYS';
  const workingDaysInPeriod = Math.max(0, Math.round(Number(rules.workingDaysInPeriod) || 0));
  const prorationDenominator =
    prorationBasis === 'FIXED_30'
      ? 30
      : prorationBasis === 'WORKING_DAYS'
        ? Math.max(1, workingDaysInPeriod || daysInMonth)
        : daysInMonth;
  const overtimeEnabled = rules.overtimeEnabled !== false;
  const rawMultiplier = Number(rules.overtimeMultiplier ?? 1);
  const overtimeMultiplier = Number.isFinite(rawMultiplier) && rawMultiplier >= 0 ? rawMultiplier : 1;
  const overtimeCapHours =
    rules.overtimeCapHours === null || rules.overtimeCapHours === undefined
      ? null
      : Math.max(0, Number(rules.overtimeCapHours));
  const lines: PayrollDraftLine[] = input.inputs.map((employee) => {
    const structure = input.structures.get(employee.employeeId)!;
    const flag = (component: PayrollDraftComponent, key: 'taxable' | 'ssfApplicable'): boolean => {
      if (key === 'taxable') {
        return component.isTaxable ?? component.taxable ?? true;
      }
      return component.isSsfApplicable ?? component.ssfApplicable ?? false;
    };
    const earningComponents = structure.components.filter(
      (component) => component.kind === 'EARNING'
    );
    const earnings = earningComponents.reduce(
      (sum, component) => round2(sum + Number(component.amount || 0)),
      0
    );
    if (earnings <= 0) {
      throw new ApiError(
        422,
        `Salary structure for ${employee.employeeCode} has no earning components.`
      );
    }
    const basicAmount = round2(
      Number(
        structure.components.find((component) => component.componentCode === 'BASIC')?.amount ?? 0
      )
    );
    if (basicAmount <= 0) {
      throw new ApiError(
        422,
        `Salary structure for ${employee.employeeCode} has no BASIC component.`
      );
    }
    const taxableEarnings = earningComponents
      .filter((component) => flag(component, 'taxable'))
      .reduce((sum, component) => round2(sum + Number(component.amount || 0)), 0);
    const ssfApplicableEarnings = earningComponents
      .filter((component) => flag(component, 'ssfApplicable'))
      .reduce((sum, component) => round2(sum + Number(component.amount || 0)), 0);
    const otherDeduction = round2(
      structure.components
        .filter((component) => component.kind === 'DEDUCTION')
        .reduce((sum, component) => sum + Number(component.amount || 0), 0)
    );

    const lopDays = Math.min(
      prorationDenominator,
      Math.max(0, round2(Number(employee.lopDays) || 0))
    );
    const lopDeduction = round2((earnings * lopDays) / prorationDenominator);
    const reducedGross = round2(Math.max(0, earnings - lopDeduction));
    const rawOvertimeHours = Math.max(0, round2(Number(employee.overtimeHours) || 0));
    const overtimeHours = overtimeEnabled
      ? overtimeCapHours === null
        ? rawOvertimeHours
        : Math.min(rawOvertimeHours, overtimeCapHours)
      : 0;
    const overtimeAmount = round2(
      overtimeHours *
        Number(structure.overtimeRate || 0) *
        (overtimeEnabled ? overtimeMultiplier : 0)
    );
    const incentive = Math.max(0, round2(Number(employee.incentiveAmount) || 0));
    const arrears = Math.max(0, round2(Number(employee.arrearsAmount) || 0));
    const advance = Math.max(0, round2(Number(employee.advanceAmount) || 0));
    const loan = Math.max(0, round2(Number(employee.loanAmount) || 0));
    const gross = round2(reducedGross + overtimeAmount + incentive + arrears);
    const proratedBasic = round2((basicAmount * reducedGross) / earnings);
    const nonTaxableReduced =
      earnings > 0
        ? round2(((earnings - taxableEarnings) * reducedGross) / earnings)
        : 0;
    const ssfBase =
      earnings > 0 ? round2((ssfApplicableEarnings * reducedGross) / earnings) : 0;
    const statutory = calculateStatutory({
      monthlyGross: gross,
      // Incentives and arrears are one-off period earnings: they belong in the
      // year's taxable income once, not twelve times, so TDS annualises the
      // recurring salary and taxes these at the marginal annual rate.
      oneOffEarnings: round2(incentive + arrears),
      basicAmount: proratedBasic,
      ssfBase,
      nonTaxableEarnings: nonTaxableReduced,
      ssfEligible: Boolean(structure.ssfEligible),
      tdsApplicable: structure.tdsApplicable,
      employeeSsfPercent: Number(input.config.employeeSsfPercent),
      employerSsfPercent: Number(input.config.employerSsfPercent),
      slabs: input.config.slabs,
      ytdTaxable: Number(employee.ytdTaxable) || 0,
      ytdTds: Number(employee.ytdTds) || 0,
      periodIndex: input.config.periodIndex,
      periodsInYear: input.config.periodsInYear,
    });
    const net = round2(
      gross - statutory.employeeSsf - statutory.monthlyTds - advance - loan - otherDeduction
    );
    if (net < 0) {
      throw new ApiError(
        422,
        `Deductions exceed gross pay for ${employee.employeeCode}. Check the salary structure, SSF eligibility, fixed deductions and recovery inputs.`
      );
    }

    return {
      employeeId: employee.employeeId,
      employeeCode: employee.employeeCode,
      employeeName: employee.employeeName,
      bankName: employee.bankName?.trim() || null,
      bankAccount: employee.bankAccount?.trim() || null,
      salaryId: structure.id,
      basicAmount: proratedBasic,
      payableDays: round2(Number(employee.payableDays) || 0),
      lopDays,
      lopDeduction,
      overtimeHours,
      overtimeAmount,
      incentive,
      arrears,
      gross,
      taxableAmount: statutory.taxableGross,
      tds: statutory.monthlyTds,
      ssf: statutory.employeeSsf,
      employerSsf: statutory.employerSsf,
      // Snapshot the rates alongside the amounts. The statutory configuration
      // can be edited after this draft is prepared (and legitimately must not
      // change a prepared run), so the line has to carry the rates it was paid
      // at for the SSF tie-out to recompute the contribution exactly.
      employeeSsfPercent: Number(input.config.employeeSsfPercent),
      employerSsfPercent: Number(input.config.employerSsfPercent),
      advance,
      loan,
      otherDeduction,
      net,
    };
  });

  const totals = lines.reduce(
    (sum, line) => ({
      gross: round2(sum.gross + line.gross),
      tds: round2(sum.tds + line.tds),
      ssf: round2(sum.ssf + line.ssf),
      advance: round2(sum.advance + line.advance),
      loan: round2(sum.loan + line.loan),
      otherDeduction: round2(sum.otherDeduction + line.otherDeduction),
      incentive: round2(sum.incentive + line.incentive),
      arrears: round2(sum.arrears + line.arrears),
      net: round2(sum.net + line.net),
    }),
    {
      gross: 0,
      tds: 0,
      ssf: 0,
      advance: 0,
      loan: 0,
      otherDeduction: 0,
      incentive: 0,
      arrears: 0,
      net: 0,
    }
  );
  if (totals.gross <= 0) {
    throw new ApiError(422, 'Payroll has no positive gross wage to prepare.');
  }

  return {
    lines,
    totals,
    statutoryConfigId: input.config.id,
    fiscalYearCode: input.config.fiscalYearCode || null,
  };
}

/**
 * Off-cycle draft: pays only scheduled bonus and arrears for the selected
 * employees. No monthly salary is prorated, no SSF base exists, and TDS uses
 * the same one-off statutory treatment the regular draft applies to incentives
 * and arrears.
 */
export function buildOffCycleDraft(input: {
  periodKey: string;
  inputs: PayrollOffCycleInput[];
  config: PayrollDraftConfig;
}): PayrollDraft {
  if (input.inputs.length === 0) {
    throw new ApiError(422, 'No pending bonus or arrears schedules exist for this period.');
  }
  const lines: PayrollDraftLine[] = input.inputs.map((entry) => {
    const bonus = round2(Math.max(0, Number(entry.bonus) || 0));
    const arrears = round2(Math.max(0, Number(entry.arrears) || 0));
    const gross = round2(bonus + arrears);
    if (gross <= 0) {
      throw new ApiError(422, `Off-cycle schedule for ${entry.employeeCode} has no positive amount.`);
    }
    const statutory = calculateStatutory({
      monthlyGross: gross,
      oneOffEarnings: gross,
      basicAmount: 0,
      ssfBase: 0,
      ssfEligible: Boolean(entry.ssfEligible),
      tdsApplicable: entry.tdsApplicable,
      employeeSsfPercent: Number(input.config.employeeSsfPercent),
      employerSsfPercent: Number(input.config.employerSsfPercent),
      slabs: input.config.slabs,
      ytdTaxable: Number(entry.ytdTaxable) || 0,
      ytdTds: Number(entry.ytdTds) || 0,
      periodIndex: input.config.periodIndex,
      periodsInYear: input.config.periodsInYear,
    });
    const net = round2(gross - statutory.employeeSsf - statutory.monthlyTds);
    if (net < 0) {
      throw new ApiError(422, `Deductions exceed the off-cycle amount for ${entry.employeeCode}.`);
    }
    return {
      employeeId: entry.employeeId,
      employeeCode: entry.employeeCode,
      employeeName: entry.employeeName,
      bankName: entry.bankName?.trim() || null,
      bankAccount: entry.bankAccount?.trim() || null,
      salaryId: null,
      basicAmount: 0,
      payableDays: 0,
      lopDays: 0,
      lopDeduction: 0,
      overtimeHours: 0,
      overtimeAmount: 0,
      incentive: bonus,
      arrears,
      gross,
      taxableAmount: statutory.taxableGross,
      tds: statutory.monthlyTds,
      ssf: statutory.employeeSsf,
      employerSsf: statutory.employerSsf,
      employeeSsfPercent: Number(input.config.employeeSsfPercent),
      employerSsfPercent: Number(input.config.employerSsfPercent),
      advance: 0,
      loan: 0,
      otherDeduction: 0,
      net,
    };
  });
  const totals = lines.reduce(
    (sum, line) => ({
      gross: round2(sum.gross + line.gross),
      tds: round2(sum.tds + line.tds),
      ssf: round2(sum.ssf + line.ssf),
      advance: round2(sum.advance + line.advance),
      loan: round2(sum.loan + line.loan),
      otherDeduction: round2(sum.otherDeduction + line.otherDeduction),
      incentive: round2(sum.incentive + line.incentive),
      arrears: round2(sum.arrears + line.arrears),
      net: round2(sum.net + line.net),
    }),
    {
      gross: 0,
      tds: 0,
      ssf: 0,
      advance: 0,
      loan: 0,
      otherDeduction: 0,
      incentive: 0,
      arrears: 0,
      net: 0,
    }
  );
  return {
    lines,
    totals,
    statutoryConfigId: input.config.id,
    fiscalYearCode: input.config.fiscalYearCode || null,
  };
}
