/**
 * The posted payroll output surface must offer both views, print and copy, and
 * stay on the repository's 10px typography floor. This is a static source pin;
 * the API suite exercises the data and the browser check exercises the modal.
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { readScreenRoutes } from './harness/screenRouteSource';
import { createElement } from 'react';
import type { Branch, User } from '../client/src/types';
import type { HrPayrollPostingRow } from '../client/src/services/api/hr';
import { PayrollPostingsRegister } from '../client/src/features/finance/PayrollPostingsRegister';
import { formatNumber } from '../client/src/utils/nprFormat';
import { clearRecentBootstrapCache } from '../client/src/utils/sessionCache';
import { resetBsMonthDimensionCache } from '../client/src/hooks/useBsMonthDimension';
import { inAct, mountTree } from './harness/mount';
import {
  bootstrapFixture,
  installApiStubs,
  installEventSource,
  mountAppRouteTree,
  seedSession,
  settleUntil,
} from './harness/appRouteTreeProbe';
import { BootstrapDataProvider } from '../client/src/contexts/AppProviders';

test('payroll adjustments are editable inputs and visible run snapshots', () => {
  const inputs = readFileSync('client/src/features/hr/AttendanceLeave.tsx', 'utf8');
  assert.match(inputs, /saveHrPayrollInput/);
  assert.match(inputs, /Incentive \(NPR\)/);
  assert.match(inputs, /Arrears \(NPR\)/);
  assert.match(inputs, /Advance recovery \(NPR\)/);
  assert.match(inputs, /Loan installment \(NPR\)/);
  assert.match(inputs, /A generated run keeps the values it snapshotted/);

  const run = readFileSync('client/src/features/hr/Payroll.tsx', 'utf8');
  assert.match(run, /line\.incentive/);
  assert.match(run, /line\.arrears/);

  const outputs = readFileSync(
    'client/src/features/hr/PayrollOutputsModal.tsx',
    'utf8'
  );
  assert.match(outputs, /payslip\.incentive/);
  assert.match(outputs, /payslip\.arrears/);
  assert.match(outputs, /row\.incentive/);
  assert.match(outputs, /row\.arrears/);
  assert.match(outputs, /downloadHrPayrollSsfExport/);
  assert.match(outputs, /downloadHrPayrollTdsChallan/);
  assert.match(outputs, /downloadHrPayrollTdsCertificate/);
  assert.match(outputs, /SSF export/);
  assert.match(outputs, /TDS challan/);
  assert.match(outputs, /TDS certificate/);
});

test('Finance payroll-postings register is read-only, gl-view gated and snapshot-complete', () => {
  const source = readFileSync(
    'client/src/features/finance/PayrollPostingsRegister.tsx',
    'utf8'
  );
  assert.match(source, /getHrPayrollPostings/);
  assert.match(source, /isOperationAllowed\('gl-view'/);
  // The money columns show the bare figure at 11px and name the currency
  // once, in the header, so fifteen columns still fit 1280 px.
  assert.match(source, /getCurrencyConfig/);
  assert.match(source, /Gross \(\{currency\}\)/);
  assert.match(source, /Net pay \(\{currency\}\)/);
  assert.match(source, /text-\[11px\]/);
  assert.match(source, /DRAFT and APPROVED runs are excluded/);
  for (const field of [
    'grossTotal',
    'incentiveTotal',
    'arrearsTotal',
    'tdsTotal',
    'ssfTotal',
    'advanceTotal',
    'loanTotal',
    'netTotal',
    'journalNo',
    'paymentJournalNo',
  ]) {
    assert.match(source, new RegExp(field));
  }
  assert.doesNotMatch(
    source,
    /(createHrPayroll|approveHrPayroll|postHrPayroll|payHrPayroll|discardHrPayroll|saveHrPayrollInput)/,
    'the Finance postings register must not expose a payroll write action'
  );

  // A4 moved the entry into the route table module; the pin follows the table.
  const app = readScreenRoutes();
  assert.match(app, /screenRoute\('finance-payroll-postings'/);
  const paths = readFileSync('client/src/routes/appPaths.ts', 'utf8');
  assert.match(paths, /finance-payroll-postings': '\/finance\/payroll-postings'/);
  const preload = readFileSync('client/src/screenPreload.ts', 'utf8');
  assert.match(preload, /'finance-payroll-postings': \(\) => import\('\.\/features\/finance\/PayrollPostingsRegister'\)/);
});

const postedRun: HrPayrollPostingRow = {
  id: 'run-posted',
  runNo: 'PAY-2083-0007',
  branchId: 'WH001',
  branchName: 'Warehouse',
  periodKey: '2083-07',
  runDateAD: '2026-08-01',
  runDateBS: '2083-04-17',
  grossTotal: '100000.00',
  tdsTotal: '1840.00',
  ssfTotal: '6600.00',
  advanceTotal: '2500.00',
  loanTotal: '1500.00',
  incentiveTotal: '5000.00',
  arrearsTotal: '2000.00',
  netTotal: '94560.00',
  status: 'PAID',
  journalId: 'journal-posted',
  journalNo: 'JV-PAY-0007',
  journalDateAD: '2026-08-01',
  journalDateBS: '2083-04-17',
  journalStatus: 'POSTED',
  journalDebit: '100000.00',
  journalCredit: '100000.00',
  paidJournalId: 'journal-paid',
  paymentJournalNo: 'JV-PMT-0007',
  paymentJournalDateAD: '2026-08-02',
  paymentJournalStatus: 'POSTED',
  paymentDebit: '94560.00',
  paymentCredit: '94560.00',
  paidDateAD: '2026-08-02',
  paidDateBS: '2083-04-18',
  paymentMethod: 'BANK',
  postedBy: 'u-poster',
  approvedBy: 'u-approver',
  paidAt: '2026-08-02T10:00:00.000Z',
  employeeCount: 4,
};

/** The two vouchers the register's journal numbers have to open. */
const postedVoucher = {
  id: 'journal-posted',
  journalNo: 'JV-PAY-0007',
  journalDateAD: '2026-08-01',
  journalDateBS: '2083-04-17',
  branchId: 'WH001',
  branchName: 'Warehouse',
  sourceType: 'PAYROLL',
  voucherType: 'PAYROLL_POSTING',
  currency: 'NPR',
  exchangeRate: 1,
  status: 'POSTED',
  postedAt: '2026-08-01T10:00:00.000Z',
  postedBy: 'u-poster',
  totalDebit: '100000.00',
  totalCredit: '100000.00',
  lines: [
    { id: 'l1', accountCode: '5100', accountName: 'Salary expense', debit: '100000.00', credit: '0', memo: 'Payroll 2083-07' },
    { id: 'l2', accountCode: '2110', accountName: 'Salaries payable', debit: '0', credit: '100000.00', memo: 'Payroll 2083-07' },
  ],
};

const paidVoucher = {
  ...postedVoucher,
  id: 'journal-paid',
  journalNo: 'JV-PMT-0007',
  journalDateAD: '2026-08-02',
  journalDateBS: '2083-04-18',
  voucherType: 'PAYROLL_PAYMENT',
  totalDebit: '94560.00',
  totalCredit: '94560.00',
  lines: [
    { id: 'l1', accountCode: '2110', accountName: 'Salaries payable', debit: '94560.00', credit: '0', memo: 'Payroll paid' },
    { id: 'l2', accountCode: '1010', accountName: 'Cash at bank', debit: '0', credit: '94560.00', memo: 'Payroll paid' },
  ],
};

/** The seeded BS 2083-84 months the register's preset picker offers. */
const BS_MONTHS = [
  ['2083-04', '2026-07-17', '2026-08-16', 'Q1'],
  ['2083-05', '2026-08-17', '2026-09-16', 'Q1'],
  ['2083-06', '2026-09-17', '2026-10-17', 'Q1'],
  ['2083-07', '2026-10-18', '2026-11-16', 'Q2'],
  ['2083-08', '2026-11-17', '2026-12-15', 'Q2'],
  ['2083-09', '2026-12-16', '2027-01-14', 'Q2'],
  ['2083-10', '2027-01-15', '2027-02-12', 'Q3'],
  ['2083-11', '2027-02-13', '2027-03-14', 'Q3'],
  ['2083-12', '2027-03-15', '2027-04-13', 'Q3'],
  ['2084-01', '2027-04-14', '2027-05-14', 'Q4'],
  ['2084-02', '2027-05-15', '2027-06-14', 'Q4'],
  ['2084-03', '2027-06-15', '2027-07-16', 'Q4'],
].map(([bsDate, adDate, adEndDate, quarter]) => {
  const [year, month] = bsDate.split('-').map(Number);
  return {
    bsYear: year,
    bsMonth: month,
    bsDate: `${bsDate}-01`,
    adDate,
    adEndDate,
    bsEndDate: `${bsDate}-30`,
    bsMonthName: 'Month',
    bsMonthNameNp: 'Month',
    fiscalYear: '2083-84',
    quarter,
  };
});

/** Chooses an option on a controlled <select>, the way a person does. */
function chooseOption(container: HTMLElement, ariaLabel: string, value: string): void {
  const select = container.querySelector(`select[aria-label="${ariaLabel}"]`) as HTMLSelectElement | null;
  assert.ok(select, `${ariaLabel} select is on screen`);
  let proto: object | null = select;
  let setter: ((next: string) => void) | null = null;
  while (proto && !setter) {
    const descriptor = Object.getOwnPropertyDescriptor(proto, 'value');
    setter = descriptor?.set ? (next: string) => descriptor.set!.call(select, next) : null;
    proto = setter ? proto : Object.getPrototypeOf(proto);
  }
  inAct(() => {
    if (setter) setter(value);
    else select!.value = value;
    select!.dispatchEvent(new Event('change', { bubbles: true }));
  });
}

test('Finance payroll postings renders the posted snapshot and refuses without gl-view', async () => {
  const filled = { ...bootstrapFixture, userPreferences: { ...bootstrapFixture.userPreferences, activeTab: 'finance-payroll-postings' } };
  const calls: unknown[] = [];
  clearRecentBootstrapCache();
  window.history.replaceState({}, '', '/');
  seedSession('finance-payroll-postings');
  const restoreEventSource = installEventSource();
  resetBsMonthDimensionCache();
  const voucherReads: string[] = [];
  const restoreApi = installApiStubs({
    getBootstrapState: async () => filled,
    getBsMonths: async () => ({ months: BS_MONTHS }),
    getHrPayrollPostings: async (query: unknown) => {
      calls.push(query);
      return { rows: [postedRun] };
    },
    getAccountingJournal: async (id: unknown) => {
      voucherReads.push(String(id));
      return id === 'journal-paid' ? paidVoucher : postedVoucher;
    },
  });
  const tree = mountAppRouteTree();

  try {
    assert.ok(
      await settleUntil(() => (tree.container.textContent || '').includes('PAY-2083-0007')),
      'the posted run must render from the read-only endpoint'
    );
    const text = tree.container.textContent || '';
    assert.equal(window.location.pathname, '/finance/payroll-postings');
    assert.match(text, /PAID/);
    assert.match(text, /1 posted run/);
    assert.ok(text.includes(formatNumber('100000.00', 2)), 'gross must keep two decimals');
    assert.ok(text.includes(formatNumber('94560.00', 2)), 'net must keep two decimals');
    assert.match(text, /Gross \(NPR\)/);
    assert.match(text, /Net pay \(NPR\)/);
    assert.match(text, /JV-PAY-0007/);
    assert.match(text, /JV-PMT-0007/);
    assert.match(text, /BANK/);
    // A fresh visit opens on the header fiscal year: the register reads the
    // period it names instead of an unbounded list.
    assert.equal(calls.length, 1);
    const opening = calls[0] as Record<string, unknown>;
    assert.equal(opening.branchId, undefined, 'the all-branch register sends no branch');
    assert.equal(opening.from, '2026-07-17', 'the opening window starts with the header year');
    assert.equal(typeof opening.to, 'string', 'the opening window carries its end too');
    assert.equal(opening.calendar, undefined, 'the opening window is a plain AD range');
    assert.doesNotMatch(text, /Discard|Approve|Post payroll|Mark paid/);

    // Reconciliation reads the footer, not the page: the loaded run's figures
    // must total where the register says they do, and the export must exist.
    const footer = tree.container.querySelector('tfoot');
    assert.ok(footer, 'the register must end with a totals row');
    assert.match(footer.textContent || '', /Totals · 1 run/);
    assert.ok(
      (footer.textContent || '').includes(formatNumber('100000.00', 2)),
      'the totals row must sum the posted gross'
    );
    assert.ok(
      [...tree.container.querySelectorAll('button')].some((button) =>
        /Export CSV/.test(button.textContent || '')
      ),
      'the register must offer the shared Export action'
    );

    // Both journal numbers are voucher links, not dead text: each opens the
    // ledger entry behind the run, addressed by the id the row already carries.
    const postingLink = tree.container.querySelector<HTMLButtonElement>(
      'button[title="Open voucher JV-PAY-0007"]'
    );
    assert.ok(postingLink, 'the posting journal number must open its voucher');
    inAct(() => postingLink!.click());
    assert.ok(
      await settleUntil(() => (tree.container.textContent || '').includes('Salary expense')),
      'the posting voucher must show the payroll entry lines'
    );

    const paymentLink = tree.container.querySelector<HTMLButtonElement>(
      'button[title="Open voucher JV-PMT-0007"]'
    );
    assert.ok(paymentLink, 'the payment journal number must open its voucher');
    inAct(() => paymentLink!.click());
    assert.ok(
      await settleUntil(() => (tree.container.textContent || '').includes('Cash at bank')),
      'the payment voucher must replace the posting voucher in the dialog'
    );

    assert.deepEqual(
      voucherReads,
      ['journal-posted', 'journal-paid'],
      'each link must open its own journal id'
    );

    // A BS month preset replaces the range with its ONE canonical selector, and
    // the fields show the days the server will read.
    const monthSelect = tree.container.querySelector(
      'select[aria-label="BS month"]'
    ) as HTMLSelectElement | null;
    assert.ok(monthSelect, 'a dual-date tenant must be offered the BS presets');
    chooseOption(tree.container, 'BS month', '2083-04');
    assert.ok(
      await settleUntil(() => calls.some((call) => (call as any).bsMonth === '2083-04')),
      `the applied BS month must reach the endpoint: ${JSON.stringify(calls)}`
    );
    const preset = calls.find((call) => (call as any).bsMonth === '2083-04') as Record<string, unknown>;
    assert.equal(preset.calendar, 'BS', 'a preset is sent as its canonical selector');
    assert.equal(preset.from, undefined, 'a preset never travels with its own range');
    assert.equal(preset.to, undefined, 'a preset never travels with its own range');
    const start = tree.container.querySelector(
      'input[aria-label="Payroll postings from"]'
    ) as HTMLInputElement | null;
    assert.ok(start, 'the range stays visible beside the preset');
    assert.equal(start.value, '2026-07-17', 'the preset writes its resolved AD start');
  } finally {
    tree.unmount();
    restoreApi();
    restoreEventSource();
  }

  let refusalReads = 0;
  const restoreRefusalApi = installApiStubs({
    getHrPayrollPostings: async () => {
      refusalReads += 1;
      return { rows: [] };
    },
  });
  const branchManager = {
    ...bootstrapFixture,
    id: 'u-branch-manager',
    role: 'BRANCH_MANAGER',
    branchId: 'WH001',
  } as unknown as User;
  const branches = [{ id: 'WH001', code: 'WH001', name: 'Warehouse', active: true }] as unknown as Branch[];
  const refused = mountTree(
    createElement(BootstrapDataProvider, { initial: { branches } }, createElement(PayrollPostingsRegister, { currentUser: branchManager }))
  );
  try {
    assert.match(refused.container.textContent || '', /do not have permission to view accounting ledgers/);
    assert.equal(refusalReads, 0, 'a role without gl-view must not call the register endpoint');
  } finally {
    refused.unmount();
    restoreRefusalApi();
  }
});

test('payroll outputs expose register/payslip print and copy actions at the 10px floor', () => {
  const source = readFileSync(
    'client/src/features/hr/PayrollOutputsModal.tsx',
    'utf8'
  );
  assert.match(source, /getHrPayrollPayslips/);
  assert.match(source, /getHrPayrollRegister/);
  assert.match(source, /downloadHrPayrollBankFile/);
  assert.match(source, /Bank file/);
  assert.match(source, /navigator\.clipboard\.writeText/);
  assert.match(source, /printDocument/);
  assert.ok(!/text-\[9px\]/.test(source), 'payroll outputs must not use 9px labels');
});
