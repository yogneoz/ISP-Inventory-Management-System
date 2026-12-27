/**
 * CSV rows for the accounting statements and drill-downs (statementExport.ts).
 *
 * Every builder is pure: these tests pin row order, totals, SUMMARY rows,
 * paired BS dates and the empty-value fallbacks without a DOM or a database.
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import type {
  AgingResponse,
  BalanceSheetMovementAmount,
  BalanceSheetMovementResponse,
  BalanceSheetResponse,
  BsLedgerSummaryResponse,
  CashBookResponse,
  CashFlowResponse,
  ProfitAndLossResponse,
  StatementGroupLine,
  StatementSection,
  TrialBalanceGroup,
  TrialBalanceGroupLine,
  TrialBalanceResponse,
} from '../client/src/services/api/accounting';
import {
  agingExport,
  balanceSheetExport,
  balanceSheetMovementExport,
  bsLedgerSummaryExport,
  cashBookExport,
  cashFlowExport,
  profitAndLossExport,
  statementGroupLineExport,
  trialBalanceExport,
  trialBalanceLineExport,
} from '../client/src/components/accounting/statementExport';

// BS 2083 starts 2026-04-14. Baisakh 17 of 2083 is 2026-04-30.
const AD_BAISAKH = '2026-04-30';
const BS_BAISAKH = '17 Baisakh 2083 BS';
// Shrawan 1 of 2083 is 2026-07-17.
const AD_SHRAWAN = '2026-07-17';
const BS_SHRAWAN = '1 Shrawan 2083 BS';
// Before the bundled calendar starts (2021-04-14), so no BS date exists.
const AD_UNSEEDED = '1990-01-01';

const section = (
  statementGroup: string,
  label: string,
  amount: number,
  groups: StatementSection['groups'] = []
): StatementSection => ({ statementGroup, label, amount, groups });

const tbAccount = (code: string, name: string, amount: number) => ({
  accountId: `a-${code}`,
  code,
  name,
  groupCode: '1000',
  groupName: 'Assets',
  accountType: 'ASSET' as const,
  statementGroup: 'CURRENT_ASSET',
  subledgerType: 'NONE',
  openingBalance: 0,
  openingDebit: amount,
  openingCredit: 0,
  periodDebit: amount,
  periodCredit: 0,
  closingBalance: amount,
  closingDebit: amount,
  closingCredit: 0,
});

const tbGroup = (
  code: string,
  name: string,
  amount: number,
  extra: Partial<TrialBalanceGroup> = {}
): TrialBalanceGroup => ({
  groupId: `g-${code}`,
  code,
  name,
  parentGroupId: null,
  sortOrder: 0,
  openingDebit: amount,
  openingCredit: 0,
  periodDebit: amount,
  periodCredit: 0,
  closingDebit: amount,
  closingCredit: 0,
  accounts: [],
  children: [],
  ...extra,
});

const trialBalance = (overrides: Partial<TrialBalanceResponse> = {}): TrialBalanceResponse => ({
  statement: 'TRIAL_BALANCE',
  branchId: null,
  from: '2026-04-14',
  to: '2026-07-16',
  groups: [
    tbGroup('1000', 'Assets', 300, {
      accounts: [tbAccount('1010', 'Cash', 100)],
      children: [
        tbGroup('1100', 'Receivables', 200, { accounts: [tbAccount('1110', 'Trade debtors', 200)] }),
      ],
    }),
    tbGroup('2000', 'Liabilities', 300, { accounts: [tbAccount('2010', 'Payables', 300)] }),
  ],
  sections: [],
  accounts: [],
  totals: {
    openingDebit: 600,
    openingCredit: 0,
    periodDebit: 600,
    periodCredit: 0,
    closingDebit: 600,
    closingCredit: 0,
  },
  balanced: true,
  controls: [],
  controlsReconciled: true,
  ...overrides,
});

const groupBlock = (
  code: string,
  name: string,
  amount: number,
  accounts: Array<{ code: string; name: string; amount: number }> = [],
  children: StatementSection['groups'] = []
): StatementSection['groups'][number] => ({
  groupId: `g-${code}`,
  parentGroupId: null,
  groupCode: code,
  groupName: name,
  sortOrder: 0,
  amount,
  accounts: accounts.map((account) => ({
    accountId: `a-${account.code}`,
    code: account.code,
    name: account.name,
    groupCode: code,
    groupName: name,
    amount: account.amount,
  })),
  children,
});

const profitAndLoss = (overrides: Partial<ProfitAndLossResponse> = {}): ProfitAndLossResponse => ({
  statement: 'PROFIT_AND_LOSS',
  branchId: null,
  from: '2026-07-17',
  to: '2026-11-02',
  sections: [
    section('REVENUE', 'Revenue', 1000, [
      groupBlock('4000', 'Service revenue', 1000, [{ code: '4010', name: 'Internet service', amount: 1000 }]),
    ]),
    section('COST_OF_SALES', 'Cost of sales', 600, [
      groupBlock('5000', 'Bandwidth', 600, [{ code: '5010', name: 'Upstream bandwidth', amount: 600 }]),
    ]),
    section('OPERATING_EXPENSE', 'Operating expenses', 200, [
      groupBlock('5100', 'Staff', 200, [{ code: '5110', name: 'Salaries', amount: 200 }]),
    ]),
    section('OTHER_EXPENSE', 'Other expenses', 10, [
      groupBlock('5900', 'Other', 10, [{ code: '5910', name: 'Miscellaneous', amount: 10 }]),
    ]),
  ],
  revenue: 1000,
  otherIncome: 0,
  totalIncome: 1000,
  costOfSales: 600,
  operatingExpense: 200,
  otherExpense: 10,
  totalExpenses: 810,
  depreciationAmortisation: 0,
  impairment: 0,
  financeCost: 0,
  bonus: 0,
  incomeTaxExpense: 0,
  oci: 0,
  grossProfit: 400,
  profitBeforeTaxAndBonus: 190,
  profitBeforeTax: 190,
  netProfit: 190,
  totalComprehensiveIncome: 190,
  ...overrides,
});

const balanceSheet = (): BalanceSheetResponse => ({
  statement: 'BALANCE_SHEET',
  branchId: null,
  from: null,
  asOf: '2026-11-02',
  assets: {
    sections: [
      section('CURRENT_ASSET', 'Current assets', 1000, [
        groupBlock('1000', 'Cash and bank', 1000, [{ code: '1010', name: 'Cash', amount: 1000 }]),
      ]),
    ],
    total: 1000,
  },
  liabilities: {
    sections: [section('CURRENT_LIABILITY', 'Current liabilities', 300, [])],
    total: 300,
  },
  equity: {
    sections: [section('EQUITY', 'Equity', 500, [])],
    postedTotal: 500,
    currentEarnings: 200,
    total: 700,
  },
  totalAssets: 1000,
  cashAndBank: 1000,
  totalLiabilities: 300,
  totalEquity: 700,
  totalLiabilitiesAndEquity: 1000,
  difference: 0,
  balanced: true,
  interBranch: { dueFromHeadOffice: 0, dueToHeadOffice: 0 },
});

const movementAmount = (
  opening: number,
  period: number,
  changePercent: number | null = null
): BalanceSheetMovementAmount => ({
  opening,
  period,
  closing: opening + period,
  change: period,
  changePercent,
});

const movement = (): BalanceSheetMovementResponse => ({
  statement: 'BALANCE_SHEET_MOVEMENT',
  branchId: null,
  from: '2026-07-17',
  asOf: '2026-11-02',
  assets: {
    sections: [
      {
        statementGroup: 'CURRENT_ASSET',
        label: 'Current assets',
        ...movementAmount(800, 200, 25),
        groups: [
          {
            groupId: 'g-1000',
            parentGroupId: null,
            groupCode: '1000',
            groupName: 'Cash and bank',
            sortOrder: 0,
            ...movementAmount(800, 200, 25),
            accounts: [
              {
                accountId: 'a-1010',
                code: '1010',
                name: 'Cash',
                groupCode: '1000',
                groupName: 'Cash and bank',
                accountType: 'ASSET',
                ...movementAmount(800, 200, 25),
              },
            ],
            children: [],
          },
        ],
      },
    ],
    total: movementAmount(800, 200, 25),
  },
  liabilities: { sections: [], total: movementAmount(400, 0) },
  equity: {
    sections: [],
    postedTotal: movementAmount(300, 100),
    currentEarnings: movementAmount(100, 100),
    total: movementAmount(400, 200),
  },
  totalAssets: movementAmount(1000, 200, 25),
  cashAndBank: movementAmount(800, 200, 25),
  totalLiabilities: movementAmount(400, 0),
  totalEquity: movementAmount(400, 200),
  totalLiabilitiesAndEquity: movementAmount(800, 200, 25),
  difference: movementAmount(0, 0),
  balanced: true,
  interBranch: {
    dueFromHeadOffice: movementAmount(0, 0),
    dueToHeadOffice: movementAmount(0, 0),
  },
});

const cashFlow = (): CashFlowResponse => ({
  statement: 'CASH_FLOW',
  method: 'DIRECT',
  branchId: null,
  from: '2026-07-17',
  to: '2026-11-02',
  openingCash: 500,
  closingCash: 900,
  cashBookClosing: 900,
  netCashFlow: 400,
  classifiedCashFlow: 400,
  difference: 0,
  reconciled: true,
  sections: [
    {
      key: 'OPERATING',
      label: 'Operating activities',
      amount: 400,
      lines: [
        {
          accountId: 'a-4010',
          accountCode: '4010',
          accountName: 'Internet service',
          groupCode: '4000',
          groupName: 'Service revenue',
          amount: 600,
          journalCount: 12,
        },
        {
          accountId: 'a-5010',
          accountCode: '5010',
          accountName: 'Upstream bandwidth',
          groupCode: '',
          groupName: 'Direct costs',
          amount: -200,
          journalCount: 4,
        },
      ],
    },
  ],
});

const drillLine = (overrides: Partial<StatementGroupLine> = {}): StatementGroupLine => ({
  id: 'line-1',
  journalId: 'j-1',
  journalNo: 'JV-001',
  journalDateAD: AD_BAISAKH,
  sourceType: 'SALES_INVOICE',
  sourceId: null,
  branchId: 'BR1',
  accountId: 'a-4010',
  accountCode: '4010',
  accountName: 'Internet service',
  lineNo: 1,
  memo: null,
  journalMemo: null,
  debit: 100,
  credit: 0,
  amount: 100,
  ...overrides,
});

const aging = (type: 'AR' | 'AP' = 'AR'): AgingResponse => ({
  report: type === 'AR' ? 'AR_AGING' : 'AP_AGING',
  type,
  asOf: '2026-11-02',
  branchId: null,
  account: {
    accountId: 'a-1110',
    code: '1110',
    name: 'Trade debtors',
    postingRole: 'AR',
    subledgerType: 'CUSTOMER',
    isActive: true,
  },
  buckets: [],
  parties: [
    {
      partyId: 'p-1',
      partyName: 'Ram Net',
      buckets: {} as any,
      grossTotal: 150,
      unappliedCredit: 50,
      total: 100,
      rows: [
        {
          kind: 'INVOICE',
          documentId: 'd-1',
          documentNo: 'INV-001',
          documentDateAD: AD_BAISAKH,
          dueDateAD: AD_SHRAWAN,
          termsDays: 30,
          daysPastDue: 12,
          bucket: 'DAYS_1_30',
          branchId: 'BR1',
          journalNo: 'JV-001',
          sourceType: 'SALES_INVOICE',
          description: 'Monthly bill',
          originalAmount: 150,
          allocatedAmount: 50,
          amount: 100,
        },
        {
          kind: 'CREDIT',
          documentId: null,
          documentNo: null,
          documentDateAD: AD_SHRAWAN,
          dueDateAD: null,
          termsDays: null,
          daysPastDue: null,
          bucket: null,
          branchId: 'BR1',
          journalNo: 'JV-002',
          sourceType: 'CUSTOMER_CREDIT',
          description: 'Advance',
          originalAmount: 50,
          allocatedAmount: 0,
          amount: 50,
        },
      ],
    },
  ],
  totals: {
    CURRENT: 0,
    DAYS_1_30: 100,
    DAYS_31_60: 0,
    DAYS_61_90: 0,
    DAYS_90_PLUS: 0,
    grossTotal: 150,
    unappliedCredit: 50,
    total: 100,
    controlBalance: 100,
    difference: 0,
    reconciled: true,
  },
});

const bsLedgerSummary = (): BsLedgerSummaryResponse => ({
  statement: 'BS_LEDGER_SUMMARY',
  branchId: null,
  from: null,
  to: '2026-11-02',
  months: [
    {
      fiscalYear: '2083-84',
      bsYear: 2083,
      bsMonth: 4,
      bsMonthName: 'Shrawan',
      bsMonthNameNp: 'श्रावण',
      quarter: 'Q1',
      startAD: '2026-07-17',
      endAD: '2026-08-16',
      startBS: '2083-04-01',
      endBS: '2083-04-31',
      debit: 1000,
      credit: 800,
      balance: 200,
    },
  ],
  quarters: [
    {
      fiscalYear: '2083-84',
      bsYear: 2083,
      quarter: 'Q1',
      debit: 3000,
      credit: 2400,
      balance: 600,
    },
  ],
  totals: { debit: 1000, credit: 800, balance: 200 },
  adTotals: { debit: 1000, credit: 800, balance: 200 },
  difference: 0,
  reconciled: true,
});

const cashBook = (overrides: Partial<CashBookResponse> = {}): CashBookResponse => ({
  book: 'CASH',
  branchId: null,
  from: '2026-07-17',
  to: '2026-11-02',
  accounts: [
    {
      accountId: 'a-1010',
      code: '1010',
      name: 'Cash in hand',
      accountKind: 'CASH',
      postingRole: 'CASH',
      isActive: true,
      opening: 100,
      receipts: 300,
      payments: 100,
      closing: 300,
      branchReceipts: 300,
      branchPayments: 100,
      branchMovement: 200,
      days: [],
      entries: [
        {
          journalDateAD: AD_SHRAWAN,
          journalDateBS: BS_SHRAWAN,
          journalNo: 'JV-001',
          journalId: 'j-1',
          sourceType: 'CUSTOMER_PAYMENT',
          sourceId: null,
          branchId: 'BR1',
          branchCode: 'BR1',
          branchName: 'Head Office',
          memo: 'Cash sale',
          debit: 300,
          credit: 0,
          type: 'RECEIPT',
          balance: 400,
          contra: [
            {
              accountId: 'a-4010',
              accountCode: '4010',
              accountName: 'Internet service',
              accountKind: 'OTHER',
              subledgerName: 'Ram Net',
              debit: 0,
              credit: 300,
            },
            {
              accountId: 'a-2010',
              accountCode: '2010',
              accountName: 'VAT payable',
              accountKind: 'OTHER',
              subledgerName: null,
              debit: 0,
              credit: 0,
            },
          ],
        },
        {
          journalDateAD: AD_BAISAKH,
          journalDateBS: null,
          journalNo: 'JV-002',
          journalId: 'j-2',
          sourceType: 'EXPENSE',
          sourceId: null,
          branchId: 'BR2',
          branchCode: null,
          branchName: null,
          memo: null,
          debit: 0,
          credit: 100,
          type: 'PAYMENT',
          balance: 300,
          contra: [],
        },
      ],
    },
  ],
  opening: 100,
  receipts: 300,
  payments: 100,
  closing: 300,
  branchReceipts: 300,
  branchPayments: 100,
  branchMovement: 200,
  ...overrides,
});

// ---------------------------------------------------------------------------
// Trial balance
// ---------------------------------------------------------------------------

test('trial balance export keeps group, account, sub-group order and ends with totals', () => {
  const { rows, columns } = trialBalanceExport(trialBalance());
  assert.deepEqual(
    rows.map((row) => row.type),
    ['GROUP', 'ACCOUNT', 'SUB-GROUP', 'ACCOUNT', 'GROUP', 'ACCOUNT', 'TOTAL']
  );
  assert.deepEqual(
    rows.map((row) => row.code),
    ['1000', '1010', '1100', '1110', '2000', '2010', '']
  );
  const total = rows[rows.length - 1];
  assert.equal(total.name, 'Totals');
  assert.equal(total.closingDebit, 600);
  assert.equal(total.closingCredit, 0);
  assert.equal(columns[0].key, 'type');
  assert.equal(columns[columns.length - 1].key, 'closingCredit');
});

test('trial balance GROUP_TOTALS omits accounts, and flat accounts are used when groups are empty', () => {
  const groupTotals = trialBalanceExport(trialBalance(), 'GROUP_TOTALS');
  assert.deepEqual(
    groupTotals.rows.map((row) => row.type),
    ['GROUP', 'SUB-GROUP', 'GROUP', 'TOTAL']
  );
  assert.deepEqual(
    groupTotals.rows.map((row) => row.code),
    ['1000', '1100', '2000', '']
  );

  const flat = trialBalanceExport(
    trialBalance({
      groups: [],
      accounts: [tbAccount('1010', 'Cash', 100), tbAccount('1110', 'Trade debtors', 200)],
    })
  );
  assert.deepEqual(
    flat.rows.map((row) => row.type),
    ['ACCOUNT', 'ACCOUNT', 'TOTAL']
  );
  assert.equal(flat.rows[0].name, 'Cash');
  assert.equal(flat.rows[0].closingDebit, 100);
});

test('trial balance export with no data still has one zero TOTAL row', () => {
  const { rows } = trialBalanceExport(
    trialBalance({
      groups: [],
      accounts: [],
      totals: {
        openingDebit: 0,
        openingCredit: 0,
        periodDebit: 0,
        periodCredit: 0,
        closingDebit: 0,
        closingCredit: 0,
      },
    })
  );
  assert.equal(rows.length, 1);
  assert.equal(rows[0].type, 'TOTAL');
  assert.equal(rows[0].closingDebit, 0);
  assert.equal(rows[0].code, '');
});

test('trial balance line export adds an opening row, pairs BS dates and falls back on empty text', () => {
  const entry = (overrides: Partial<TrialBalanceGroupLine> = {}): TrialBalanceGroupLine => ({
    ...drillLine(),
    window: 'PERIOD',
    ...overrides,
  });
  const { rows, columns } = trialBalanceLineExport(
    [
      entry({ memo: 'Receipt memo', journalMemo: 'Journal memo' }),
      entry({ journalDateAD: AD_SHRAWAN, memo: null, journalMemo: null, sourceType: 'SALES_INVOICE' }),
      entry({ journalDateAD: AD_UNSEEDED, journalNo: '', memo: null, journalMemo: 'Journal memo', sourceType: 'JOURNAL_VOUCHER' }),
    ],
    false,
    250
  );
  assert.equal(rows.length, 3, 'a group line export has no opening row');
  assert.equal(rows[0].description, 'Receipt memo');
  assert.equal(rows[0].journalDateBS, BS_BAISAKH);
  assert.equal(rows[0].sourceType, 'SALES INVOICE');
  assert.equal(rows[0].runningBalance, '', 'a group line has no running balance');
  assert.equal(rows[1].description, 'SALES INVOICE', 'an empty memo falls back to the source type');
  assert.equal(rows[1].journalDateBS, BS_SHRAWAN);
  assert.equal(rows[2].description, 'Journal memo', 'journalMemo comes before the source type');
  assert.equal(rows[2].journalDateBS, '', 'an unseeded date has no BS half');
  assert.ok(columns.some((col) => col.key === 'journalDateAD'));
  assert.ok(columns.some((col) => col.key === 'journalDateBS'));

  const account = trialBalanceLineExport(
    [
      {
        ...entry(),
        runningBalance: 100,
      } as TrialBalanceGroupLine,
    ],
    true,
    0
  );
  assert.equal(account.rows[0].window, 'OPENING');
  assert.equal(account.rows[0].description, 'Opening balance b/f');
  assert.equal(account.rows[0].runningBalance, 0);
  assert.equal(account.rows[0].debit, '');
  assert.equal(account.rows[0].journalDateBS, '');
  assert.equal(account.rows[1].window, 'PERIOD');
  assert.equal(account.rows[1].runningBalance, 100);
});

// ---------------------------------------------------------------------------
// Profit and loss and trading account
// ---------------------------------------------------------------------------

test('profit and loss export follows the statutory section order and places SUMMARY rows after their section', () => {
  const { rows, columns } = profitAndLossExport(
    profitAndLoss({
      sections: [
        section('OTHER_EXPENSE', 'Other expenses', 10, [
          groupBlock('5900', 'Other', 10, [{ code: '5910', name: 'Miscellaneous', amount: 10 }]),
        ]),
        section('REVENUE', 'Revenue', 1000, [
          groupBlock('4000', 'Service revenue', 1000, [{ code: '4010', name: 'Internet service', amount: 1000 }], [
            groupBlock('4010', 'Subscriptions', 1000, [{ code: '4011', name: 'Monthly plans', amount: 1000 }]),
          ]),
        ]),
        section('COST_OF_SALES', 'Cost of sales', 600, [
          groupBlock('5000', 'Bandwidth', 600, [{ code: '5010', name: 'Upstream bandwidth', amount: 600 }]),
        ]),
      ],
    })
  );
  assert.deepEqual(
    rows.map((row) => `${row.type}:${row.name}`),
    [
      'SECTION:Revenue',
      'GROUP:Service revenue',
      'ACCOUNT:Internet service',
      'SUB-GROUP:Subscriptions',
      'ACCOUNT:Monthly plans',
      'SECTION:Cost of sales',
      'GROUP:Bandwidth',
      'ACCOUNT:Upstream bandwidth',
      'SUMMARY:Gross profit',
      'SECTION:Operating expenses',
      'SECTION:Depreciation and amortisation',
      'SECTION:Impairment loss',
      'SECTION:Finance costs',
      'SECTION:Other income',
      'SECTION:Other expenses',
      'GROUP:Other',
      'ACCOUNT:Miscellaneous',
      'SUMMARY:Profit before tax and bonus',
      'SECTION:Staff bonus',
      'SUMMARY:Profit before tax',
      'SECTION:Income tax expense',
      'SUMMARY:Profit after tax (net profit)',
      'SECTION:Other comprehensive income',
      'SUMMARY:Total comprehensive income',
    ]
  );
  const grossProfit = rows.find((row) => row.name === 'Gross profit');
  assert.equal(grossProfit?.amount, 400);
  assert.equal(grossProfit?.section, '');
  const netProfit = rows.find((row) => row.name === 'Profit after tax (net profit)');
  assert.equal(netProfit?.amount, 190);
  const missingTax = rows.find((row) => row.section === 'Income tax expense');
  assert.equal(missingTax?.amount, 0, 'a missing section is exported with a zero amount');
  const revenue = rows.find((row) => row.type === 'SECTION' && row.section === 'Revenue');
  assert.equal(revenue?.name, 'Revenue', 'a section keeps its server label');
  assert.equal(revenue?.amount, 1000);
  assert.equal(columns.length, 5);
  assert.equal(columns[4].key, 'amount');
});

test('trading export keeps only revenue and cost of sales, in that order, with three SUMMARY rows', () => {
  const { rows } = profitAndLossExport(
    profitAndLoss({
      sections: [
        section('COST_OF_SALES', 'Cost of sales', 600, [
          groupBlock('5000', 'Bandwidth', 600, [{ code: '5010', name: 'Upstream bandwidth', amount: 600 }]),
        ]),
        section('OPERATING_EXPENSE', 'Operating expenses', 200, [
          groupBlock('5100', 'Staff', 200, [{ code: '5110', name: 'Salaries', amount: 200 }]),
        ]),
        section('REVENUE', 'Revenue', 1000, [
          groupBlock('4000', 'Service revenue', 1000, [{ code: '4010', name: 'Internet service', amount: 1000 }]),
        ]),
      ],
    }),
    'TRADING'
  );
  assert.deepEqual(
    rows.map((row) => `${row.type}:${row.name}`),
    [
      'SECTION:Revenue',
      'GROUP:Service revenue',
      'ACCOUNT:Internet service',
      'SECTION:Cost of sales',
      'GROUP:Bandwidth',
      'ACCOUNT:Upstream bandwidth',
      'SUMMARY:Revenue',
      'SUMMARY:Less: cost of sales',
      'SUMMARY:Gross profit',
    ]
  );
  assert.equal(rows[6].amount, 1000);
  assert.equal(rows[7].amount, 600);
  assert.equal(rows[8].amount, 400);
});

// ---------------------------------------------------------------------------
// Balance sheet (closing) and movement view
// ---------------------------------------------------------------------------

test('balance sheet export prefixes section labels and orders the SUMMARY rows', () => {
  const { rows } = balanceSheetExport(balanceSheet());
  assert.deepEqual(
    rows.map((row) => `${row.type}:${row.name}`),
    [
      'SECTION:Assets · Current assets',
      'GROUP:Cash and bank',
      'ACCOUNT:Cash',
      'SUMMARY:Cash & bank (per cash book)',
      'SUMMARY:Due from head office',
      'SUMMARY:Total assets',
      'SECTION:Liabilities · Current liabilities',
      'SUMMARY:Total liabilities',
      'SECTION:Equity · Equity',
      'SUMMARY:Current earnings (cumulative through as-of)',
      'SUMMARY:Total equity',
      'SUMMARY:Due to head office',
      'SUMMARY:Total liabilities & equity',
      'SUMMARY:Difference (assets - liabilities - equity)',
    ]
  );
  assert.equal(rows[0].section, 'Assets · Current assets');
  assert.equal(rows[3].section, 'Assets');
  assert.equal(rows[4].amount, 0);
  assert.equal(rows[5].amount, 1000);
  assert.equal(rows[6].section, 'Liabilities · Current liabilities');
  assert.equal(rows[9].amount, 200);
  assert.equal(rows[10].amount, 700);
  assert.equal(rows[11].section, 'Liabilities & equity');
  assert.equal(rows[13].amount, 0);
});

test('balance sheet movement export fills empty change percent and carries opening, period, closing', () => {
  const { rows, columns } = balanceSheetMovementExport(movement());
  assert.deepEqual(
    rows.map((row) => `${row.type}:${row.name}`),
    [
      'SECTION:Current assets',
      'GROUP:Cash and bank',
      'ACCOUNT:Cash',
      'SUMMARY:Cash & bank (per cash book)',
      'SUMMARY:Due from head office',
      'SUMMARY:Total assets',
      'SUMMARY:Total liabilities',
      'SUMMARY:Current earnings',
      'SUMMARY:Total equity',
      'SUMMARY:Due to head office',
      'SUMMARY:Total liabilities & equity',
      'SUMMARY:Difference (assets - liabilities - equity)',
    ]
  );
  const sectionRow = rows[0];
  assert.equal(sectionRow.section, 'Assets · Current assets');
  assert.equal(sectionRow.opening, 800);
  assert.equal(sectionRow.period, 200);
  assert.equal(sectionRow.closing, 1000);
  assert.equal(sectionRow.change, 200);
  assert.equal(sectionRow.changePercent, 25);
  const cash = rows[2];
  assert.equal(cash.section, 'Assets · Current assets');
  assert.equal(cash.opening, 800);
  assert.equal(cash.closing, 1000);
  const liabilities = rows[6];
  assert.equal(liabilities.section, '');
  assert.equal(liabilities.changePercent, '', 'a null change percent is exported as an empty cell');
  assert.equal(rows[11].changePercent, '');
  assert.equal(rows[11].closing, 0);
  const keys = columns.map((col) => col.key);
  assert.deepEqual(keys, ['type', 'section', 'code', 'name', 'opening', 'period', 'closing', 'change', 'changePercent']);
});

// ---------------------------------------------------------------------------
// Cash flow
// ---------------------------------------------------------------------------

test('cash flow export wraps opening, sections, lines and net/closing SUMMARY rows', () => {
  const { rows, columns } = cashFlowExport(cashFlow());
  assert.deepEqual(
    rows.map((row) => `${row.type}:${row.name}`),
    [
      'SUMMARY:Opening cash',
      'SECTION:Operating activities',
      'ACCOUNT:Internet service (4000 Service revenue)',
      'ACCOUNT:Upstream bandwidth (Direct costs)',
      'SUMMARY:Net cash flow',
      'SUMMARY:Closing cash',
    ]
  );
  assert.equal(rows[0].amount, 500);
  assert.equal(rows[1].amount, 400);
  assert.equal(rows[2].amount, 600);
  assert.equal(rows[2].journalCount, 12);
  assert.equal(rows[2].code, '4010');
  assert.equal(rows[2].section, 'Operating activities');
  assert.equal(rows[3].name, 'Upstream bandwidth (Direct costs)', 'an empty group code is left out');
  assert.equal(rows[3].amount, -200);
  assert.equal(rows[4].amount, 400);
  assert.equal(rows[5].amount, 900);
  assert.equal(columns[columns.length - 1].key, 'journalCount');
});

// ---------------------------------------------------------------------------
// Statement group drill-down lines
// ---------------------------------------------------------------------------

test('statement group line export pairs AD and BS dates and defaults empty text', () => {
  const { rows, columns } = statementGroupLineExport([
    drillLine({ memo: 'Line memo', journalMemo: 'Journal memo', sourceType: 'SALES_INVOICE' }),
    drillLine({ journalDateAD: AD_UNSEEDED, memo: null, journalMemo: null, sourceType: 'JOURNAL_VOUCHER' }),
  ]);
  assert.equal(rows[0].description, 'Line memo');
  assert.equal(rows[0].sourceType, 'SALES INVOICE');
  assert.equal(rows[0].journalDateAD, AD_BAISAKH);
  assert.equal(rows[0].journalDateBS, BS_BAISAKH);
  assert.equal(rows[1].description, 'JOURNAL VOUCHER');
  assert.equal(rows[1].journalDateBS, '', 'an unseeded date has no BS half');
  assert.equal(rows[0].amount, 100);
  assert.equal(rows[0].branchId, 'BR1');
  assert.ok(columns.some((col) => col.key === 'journalDateAD' && col.label === 'Date (AD)'));
  assert.ok(columns.some((col) => col.key === 'journalDateBS' && col.label === 'Date (BS)'));
});

// ---------------------------------------------------------------------------
// AR / AP aging
// ---------------------------------------------------------------------------

test('aging export flattens party rows with paired BS dates and empty-cell fallbacks', () => {
  const receivable = agingExport(aging('AR'));
  assert.equal(receivable.columns[0].label, 'Customer');
  assert.equal(receivable.rows.length, 2);
  const invoice = receivable.rows[0];
  assert.equal(invoice.partyName, 'Ram Net');
  assert.equal(invoice.documentNo, 'INV-001');
  assert.equal(invoice.documentDateAD, AD_BAISAKH);
  assert.equal(invoice.documentDateBS, BS_BAISAKH);
  assert.equal(invoice.dueDateAD, AD_SHRAWAN);
  assert.equal(invoice.dueDateBS, BS_SHRAWAN);
  assert.equal(invoice.daysPastDue, 12);
  assert.equal(invoice.bucket, 'DAYS_1_30');
  assert.equal(invoice.amount, 100);

  const credit = receivable.rows[1];
  assert.equal(credit.documentNo, '');
  assert.equal(credit.dueDateAD, '');
  assert.equal(credit.dueDateBS, '', 'a null due date has no BS half');
  assert.equal(credit.daysPastDue, '');
  assert.equal(credit.bucket, 'UNAPPLIED_CREDIT', 'a null bucket becomes an unapplied credit');

  const payable = agingExport(aging('AP'));
  assert.equal(payable.columns[0].label, 'Supplier');

  const empty = agingExport(aging('AR'));
  assert.equal(empty.columns.length, 15);
  assert.equal(empty.columns[14].key, 'amount');
});

// ---------------------------------------------------------------------------
// BS ledger summary
// ---------------------------------------------------------------------------

test('BS ledger summary export lists months then quarters and leaves quarter date cells empty', () => {
  const { rows, columns } = bsLedgerSummaryExport(bsLedgerSummary());
  assert.deepEqual(rows.map((row) => row.type), ['MONTH', 'QUARTER']);
  const month = rows[0];
  assert.equal(month.fiscalYear, '2083-84');
  assert.equal(month.bsYear, 2083);
  assert.equal(month.bsMonth, 'श्रावण (Shrawan)');
  assert.equal(month.bsRange, '2083-04-01 - 2083-04-31');
  assert.equal(month.adRange, '2026-07-17 - 2026-08-16');
  assert.equal(month.quarter, 'Q1');
  assert.equal(month.debit, 1000);
  assert.equal(month.credit, 800);
  assert.equal(month.balance, 200);
  const quarter = rows[1];
  assert.equal(quarter.bsMonth, '');
  assert.equal(quarter.bsRange, '');
  assert.equal(quarter.adRange, '');
  assert.equal(quarter.quarter, 'Q1');
  assert.equal(quarter.balance, 600);
  assert.ok(columns.some((col) => col.key === 'bsRange'));
  assert.ok(columns.some((col) => col.key === 'adRange'));
});

// ---------------------------------------------------------------------------
// Cash, bank and wallet book
// ---------------------------------------------------------------------------

test('cash book export formats account, branch, counterparty and falls back for empty cells', () => {
  const { rows, columns } = cashBookExport(cashBook());
  assert.equal(rows.length, 2);
  const receipt = rows[0];
  assert.equal(receipt.account, '1010 Cash in hand');
  assert.equal(receipt.journalDateAD, AD_SHRAWAN);
  assert.equal(receipt.journalDateBS, BS_SHRAWAN, 'a stored BS date is kept');
  assert.equal(receipt.type, 'RECEIPT');
  assert.equal(receipt.branch, 'BR1 Head Office');
  assert.equal(receipt.memo, 'Cash sale');
  assert.equal(receipt.counterparty, '4010 Internet service (Ram Net); 2010 VAT payable');
  assert.equal(receipt.debit, 300);
  assert.equal(receipt.credit, 0);
  assert.equal(receipt.balance, 400);

  const payment = rows[1];
  assert.equal(payment.journalDateBS, BS_BAISAKH, 'a null stored BS date is derived from the AD date');
  assert.equal(payment.branch, 'BR2', 'a missing name leaves no trailing space');
  assert.equal(payment.memo, '');
  assert.equal(payment.counterparty, '');
  assert.equal(payment.balance, 300);

  const keys = columns.map((col) => col.key);
  assert.ok(keys.includes('journalDateAD'));
  assert.ok(keys.includes('journalDateBS'));

  const empty = cashBookExport(cashBook({ accounts: [] }));
  assert.equal(empty.rows.length, 0);
});
