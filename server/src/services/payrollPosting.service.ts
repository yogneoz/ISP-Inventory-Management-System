/**
 * Ledger postings for payroll.
 *
 * A payroll run is posted as one or more balanced journals. Each journal batch
 * debits the batch's salary cost (gross wages plus the employer's SSF share) to
 * the salary-expense default and credits salary payable (net), TDS, SSF payable
 * (employee and employer shares), employee advances, employee loans and fixed
 * deductions. Paying the run debits salary payable and credits the till or bank.
 * Every control-account line carries the EMPLOYEE subledger party, so the
 * generic reconciliation and the employee ledger read the same rows the journal
 * wrote — nothing here keeps a second payroll balance.
 *
 * A run larger than one journal batch (190 employees, or the leg cap) posts
 * several journals under the same source id. Each batch is balanced on its own
 * and stays inside the ledger line cap. The caller owns the transaction: the
 * run row, its lines, every batch journal and its subledger rows commit or roll
 * back together, exactly like invoice and payment postings. Accounts come from
 * the chart's posting roles; a role a run actually uses must be mapped or the
 * run is refused, never posted with a guessed code.
 */
import { ApiError } from '../errors/ApiError';
import { roundMoney } from '../utils/money';
import { ACCOUNTS_BY_POSTING_ROLES_SQL, type PostingRole } from '../models/accounting.repo';
import {
  MAX_JOURNAL_LINES,
  postJournalLegs,
  type AccountingClient,
  type JournalLeg,
} from './accounting.service';
import { resolveNarrationTemplate } from './narrationTemplate.service';

interface PostingAccount {
  id: string;
  code: string;
  name: string;
  isControl: boolean;
  subledgerType: string;
  /** `D` or `C`: the permanent side the leg engine posts against. */
  accountNormalBalance: string;
}

type PayrollAccountRole = Extract<
  PostingRole,
  | 'SALARY_EXPENSE'
  | 'SALARY_PAYABLE'
  | 'TDS_PAYABLE'
  | 'SSF_PAYABLE'
  | 'EMPLOYEE_ADVANCE'
  | 'EMPLOYEE_LOAN'
  | 'PAYROLL_DEDUCTION_PAYABLE'
  | 'CASH'
  | 'BANK'
>;

export interface PayrollPostingLine {
  employeeId: string;
  employeeCode: string;
  employeeName: string;
  gross: number | string;
  tds: number | string;
  ssf: number | string;
  /**
   * The employer's own SSF contribution for this line. It is a company cost on
   * top of gross (never deducted from the employee), so it is debited to salary
   * expense and credited to SSF payable alongside the employee's share.
   */
  employerSsf?: number | string;
  advance: number | string;
  loan: number | string;
  otherDeduction?: number | string;
  net: number | string;
  /** ACC-5 employee default, branch default, or explicit line override. */
  costCenterId?: string | null;
}

export interface PayrollRunPostingInput {
  runId: string;
  runNo: string;
  branchId: string;
  periodKey: string;
  dateAD: string;
  lines: PayrollPostingLine[];
  actor?: string | null;
}

export interface PayrollPaymentPostingInput {
  runId: string;
  runNo: string;
  branchId: string;
  periodKey: string;
  dateAD: string;
  paymentMethod?: string | null;
  lines: PayrollPostingLine[];
  actor?: string | null;
}

export interface PayrollJournalPosting {
  id: string;
  journalNo: string;
  periodId: string;
  fiscalYearId: string;
}

export interface PayrollJournalPostingResult extends PayrollJournalPosting {
  batchCount: number;
  journals: PayrollJournalPosting[];
}

/**
 * The most employee lines one payroll-run journal batch carries. Batch size
 * keeps each journal under `MAX_JOURNAL_LINES` even when every employee carries
 * all seven credits; the builder also checks the real leg count so many cost
 * centres can shrink a batch below this cap.
 */
export const PAYROLL_JOURNAL_BATCH_MAX_EMPLOYEES = 190;

function money(value: unknown): number {
  return roundMoney(Number(value) || 0);
}

/** CASH is the till; every other method already settles through the bank. */
function settlementRole(paymentMethod: string | null | undefined): 'CASH' | 'BANK' {
  return String(paymentMethod || 'CASH').trim().toUpperCase() === 'CASH' ? 'CASH' : 'BANK';
}

async function loadPayrollAccounts(
  client: AccountingClient,
  roles: readonly PayrollAccountRole[]
): Promise<Record<string, PostingAccount>> {
  const rows = (await client.query(ACCOUNTS_BY_POSTING_ROLES_SQL, [roles])).rows;
  const byRole: Record<string, PostingAccount> = {};
  for (const row of rows) {
    if (row.postingRole) byRole[row.postingRole] = row;
  }
  return byRole;
}

function needAccount(
  accounts: Record<string, PostingAccount>,
  role: PayrollAccountRole,
  subject: string
): PostingAccount {
  const account = accounts[role];
  if (!account) {
    throw new ApiError(
      400,
      `Accounting is not configured for ${subject}: no active account has the ${role} posting default. Map it in Accounting → Posting defaults, then post the payroll run again.`
    );
  }
  return account;
}

function ordinaryLeg(
  account: PostingAccount,
  increase: boolean,
  amount: number,
  memo: string
): JournalLeg {
  return { accountId: account.id, increase, amount, memo };
}

function employeeLeg(
  account: PostingAccount,
  increase: boolean,
  line: PayrollPostingLine,
  amount: number,
  memo: string
): JournalLeg {
  return {
    accountId: account.id,
    increase,
    amount,
    memo,
    subledgerType: 'EMPLOYEE',
    partyId: line.employeeId,
    partyName: line.employeeName,
  };
}

function payrollCreditLegCount(line: PayrollPostingLine): number {
  return [
    line.tds,
    line.ssf,
    line.employerSsf,
    line.advance,
    line.loan,
    line.otherDeduction,
    line.net,
  ].filter((value) => money(value) > 0).length;
}

/**
 * Split one run's employee lines into balanced journal batches. A batch closes
 * when it reaches the employee cap or when one more employee would push its
 * real leg count (credits plus one salary-cost debit per cost centre) above
 * `MAX_JOURNAL_LINES`. Lines with no gross wage produce no journal legs and are
 * skipped, matching the posting loop.
 */
export function splitPayrollRunLines(
  lines: readonly PayrollPostingLine[]
): PayrollPostingLine[][] {
  const batches: PayrollPostingLine[][] = [];
  let current: PayrollPostingLine[] = [];
  let currentLegs = 0;
  const centers = new Set<string | null>();
  const flush = () => {
    if (current.length === 0) return;
    batches.push(current);
    current = [];
    currentLegs = 0;
    centers.clear();
  };
  for (const line of lines) {
    if (money(line.gross) <= 0) continue;
    const center = line.costCenterId || null;
    const addsCenter = !centers.has(center);
    const nextLegs = payrollCreditLegCount(line) + (addsCenter ? 1 : 0);
    if (
      current.length > 0 &&
      (current.length >= PAYROLL_JOURNAL_BATCH_MAX_EMPLOYEES ||
        currentLegs + nextLegs > MAX_JOURNAL_LINES)
    ) {
      flush();
    }
    current.push(line);
    currentLegs += nextLegs;
    centers.add(center);
  }
  flush();
  return batches;
}

function buildPayrollRunBatchLegs(
  input: PayrollRunPostingInput,
  lines: readonly PayrollPostingLine[],
  accounts: Record<string, PostingAccount>,
  memo: string
): JournalLeg[] {
  const salaryExpense = needAccount(accounts, 'SALARY_EXPENSE', 'payroll runs');
  const salaryPayable = needAccount(accounts, 'SALARY_PAYABLE', 'payroll runs');

  const legs: JournalLeg[] = [];
  let totalGross = 0;
  let totalEmployerSsf = 0;
  let totalCredits = 0;
  const salaryCostByCenter = new Map<string | null, { gross: number; employerSsf: number }>();

  for (const line of lines) {
    const gross = money(line.gross);
    if (gross <= 0) continue;
    const tds = money(line.tds);
    const ssf = money(line.ssf);
    const employerSsf = money(line.employerSsf);
    const advance = money(line.advance);
    const loan = money(line.loan);
    const otherDeduction = money(line.otherDeduction);
    const net = money(line.net);
    // Net is the employee's side of the equation; employer SSF is additional
    // company cost, so it is deliberately NOT part of this identity.
    if (
      Math.abs(roundMoney(gross - tds - ssf - advance - loan - otherDeduction - net)) >= 0.005
    ) {
      throw new ApiError(
        400,
        `Payroll line for ${line.employeeCode} does not add up: net must equal gross less TDS, SSF, advances, loans and fixed deductions.`
      );
    }

    totalGross = roundMoney(totalGross + gross);
    totalEmployerSsf = roundMoney(totalEmployerSsf + employerSsf);
    const centerId = line.costCenterId || null;
    const centerCost = salaryCostByCenter.get(centerId) || { gross: 0, employerSsf: 0 };
    centerCost.gross = roundMoney(centerCost.gross + gross);
    centerCost.employerSsf = roundMoney(centerCost.employerSsf + employerSsf);
    salaryCostByCenter.set(centerId, centerCost);

    // A deduction either creates a liability (it increases a credit-normal
    // payable) or recovers an asset already on the books (it decreases the
    // employee advance/loan). Both are credits today, but the leg states the
    // effect on the account rather than the column.
    for (const [amount, role, label, increases] of [
      [tds, 'TDS_PAYABLE', 'TDS withheld', true],
      [ssf, 'SSF_PAYABLE', 'SSF withheld', true],
      [employerSsf, 'SSF_PAYABLE', 'employer SSF contribution', true],
      [advance, 'EMPLOYEE_ADVANCE', 'advance recovered', false],
      [loan, 'EMPLOYEE_LOAN', 'loan recovered', false],
      [otherDeduction, 'PAYROLL_DEDUCTION_PAYABLE', 'salary deduction withheld', true],
      [net, 'SALARY_PAYABLE', 'net salary payable', true],
    ] as const) {
      if (amount <= 0) continue;
      const account = needAccount(accounts, role, `payroll runs (${label})`);
      legs.push(
        employeeLeg(account, increases, line, amount, `${memo} — ${line.employeeCode} ${label}`)
      );
      totalCredits = roundMoney(totalCredits + amount);
    }
  }

  if (totalGross <= 0) {
    throw new ApiError(400, 'A payroll run needs at least one employee with a positive gross wage.');
  }

  // The batch's total salary cost: gross wages plus the employer's SSF share,
  // which the company owes the fund on the employee's behalf. Crediting only
  // the employee share (the old behaviour) understated salary expense and left
  // SSF payable short of the contribution actually due.
  const totalSalaryCost = roundMoney(totalGross + totalEmployerSsf);
  // Salary cost is split by the employee/branch default cost centre so the
  // analytical ledger follows the master data. One centre keeps one debit; a
  // batch with several centres posts one debit per centre, in stable order.
  const salaryCostLegs: JournalLeg[] = [...salaryCostByCenter.entries()].map(
    ([costCenterId, cost]) => {
      const centerCost = roundMoney(cost.gross + cost.employerSsf);
      return {
        ...ordinaryLeg(
          salaryExpense,
          true,
          centerCost,
          cost.employerSsf > 0
            ? `${memo} — gross wages ${cost.gross.toFixed(2)} + employer SSF ${cost.employerSsf.toFixed(2)}`
            : `${memo} — gross wages`
        ),
        costCenterId,
      };
    }
  );
  legs.unshift(...salaryCostLegs);
  if (Math.abs(totalSalaryCost - totalCredits) >= 0.005) {
    throw new ApiError(
      400,
      `Payroll journal is not balanced: salary cost ${totalSalaryCost.toFixed(2)} ≠ deductions and net ${totalCredits.toFixed(2)}.`
    );
  }
  if (legs.length > MAX_JOURNAL_LINES) {
    throw new ApiError(
      400,
      `A payroll journal batch needs ${legs.length} lines but a journal can hold at most ${MAX_JOURNAL_LINES} lines.`
    );
  }
  return legs;
}

/**
 * Post one payroll run, splitting it into balanced batch journals when the run
 * has more than one batch's worth of employee lines. Returns the first journal
 * (used as the run's primary link), the batch count, and every posted journal.
 */
export async function postPayrollRunJournal(
  client: AccountingClient,
  input: PayrollRunPostingInput
): Promise<PayrollJournalPostingResult> {
  const accounts = await loadPayrollAccounts(client, [
    'SALARY_EXPENSE',
    'SALARY_PAYABLE',
    'TDS_PAYABLE',
    'SSF_PAYABLE',
    'EMPLOYEE_ADVANCE',
    'EMPLOYEE_LOAN',
    'PAYROLL_DEDUCTION_PAYABLE',
  ]);
  const batches = splitPayrollRunLines(input.lines);
  if (batches.length === 0) {
    throw new ApiError(400, 'A payroll run needs at least one employee with a positive gross wage.');
  }

  const fallbackMemo = `Payroll run ${input.runNo} for ${input.periodKey}`;
  // The active PAYROLL narration template names the period; a multi-batch run
  // keeps its batch suffix so its journals stay distinguishable.
  const memoBase =
    (await resolveNarrationTemplate(
      client,
      'PAYROLL',
      {
        period: input.periodKey,
        run: input.runNo,
      },
      input.runNo
    )) || fallbackMemo;
  const posted: PayrollJournalPosting[] = [];
  for (let index = 0; index < batches.length; index += 1) {
    const batchNo = index + 1;
    const memo =
      batches.length > 1 ? `${memoBase} (batch ${batchNo} of ${batches.length})` : memoBase;
    const legs = buildPayrollRunBatchLegs(input, batches[index], accounts, memo);
    const journal = await postJournalLegs(client, {
      journalDateAD: input.dateAD,
      branchId: input.branchId,
      memo,
      sourceType: 'PAYROLL_RUN',
      sourceId: input.runId,
      actor: input.actor || null,
      legs,
    });
    posted.push(journal);
  }

  return { ...posted[0], batchCount: posted.length, journals: posted };
}

/**
 * Debit each employee's net salary payable, credit the till/bank once per batch
 * for the batch total. Returns null when there is nothing to pay (a fully
 * deducted run). A very large run splits into batches so no payment journal
 * exceeds the ledger line cap; every batch shares the run's source id.
 */
export async function postPayrollPaymentJournal(
  client: AccountingClient,
  input: PayrollPaymentPostingInput
): Promise<PayrollJournalPostingResult | null> {
  const role = settlementRole(input.paymentMethod);
  const accounts = await loadPayrollAccounts(client, ['SALARY_PAYABLE', role]);
  const salaryPayable = needAccount(accounts, 'SALARY_PAYABLE', 'payroll payments');
  const settlement = needAccount(accounts, role, 'payroll payments');

  const memoBase = `Salary payment for ${input.runNo} (${input.periodKey})`;
  const payableLines = input.lines.filter((line) => money(line.net) > 0);
  if (payableLines.length === 0) return null;

  // One debit leg per employee plus one settlement credit: a batch holds at
  // most MAX_JOURNAL_LINES - 1 employee lines.
  const batchSize = MAX_JOURNAL_LINES - 1;
  const batches: PayrollPostingLine[][] = [];
  for (let index = 0; index < payableLines.length; index += batchSize) {
    batches.push(payableLines.slice(index, index + batchSize));
  }

  const posted: PayrollJournalPosting[] = [];
  for (let index = 0; index < batches.length; index += 1) {
    const batchNo = index + 1;
    const memo =
      batches.length > 1 ? `${memoBase} (batch ${batchNo} of ${batches.length})` : memoBase;
    const legs: JournalLeg[] = [];
    let totalNet = 0;
    for (const line of batches[index]) {
      const net = money(line.net);
      legs.push(
        employeeLeg(salaryPayable, false, line, net, `${memo} — ${line.employeeCode} net salary`)
      );
      totalNet = roundMoney(totalNet + net);
    }
    if (totalNet <= 0) continue;
    legs.push(ordinaryLeg(settlement, false, totalNet, memo));
    const journal = await postJournalLegs(client, {
      journalDateAD: input.dateAD,
      branchId: input.branchId,
      memo,
      sourceType: 'PAYROLL_PAYMENT',
      sourceId: input.runId,
      actor: input.actor || null,
      legs,
    });
    posted.push(journal);
  }

  if (posted.length === 0) return null;
  return { ...posted[0], batchCount: posted.length, journals: posted };
}
