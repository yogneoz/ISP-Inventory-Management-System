/**
 * Flat, CSV-ready rows for the accounting statements and their drill-downs.
 *
 * Every builder is pure: it turns the same response the screen renders into
 * rows, so a test can assert the exported file without a DOM and a register
 * never recomputes a figure of its own.
 */
import type {
  AgingResponse,
  BalanceSheetMovementAmount,
  BalanceSheetMovementGroup,
  BalanceSheetMovementResponse,
  BalanceSheetMovementSection,
  BalanceSheetResponse,
  BsLedgerSummaryResponse,
  CashBookResponse,
  CashFlowResponse,
  ProfitAndLossResponse,
  StatementGroupBlock,
  StatementGroupLine,
  StatementSection,
  TrialBalanceAccountLine,
  TrialBalanceGroup,
  TrialBalanceGroupLine,
  TrialBalanceResponse,
} from '../../services/api/accounting';
import type { CSVColumn } from '../../utils/exportUtils';
import { tryConvertADToBS } from '../../utils/nepaliCalendar';

/** BS half of an exported AD date, from the loaded BS calendar. */
const bsDate = (adDate: string | null | undefined): string => {
  if (!adDate) return '';
  const bs = tryConvertADToBS(String(adDate).split('T')[0]);
  return bs ? bs.formattedBS : '';
};

export type ExportRow = Record<string, any>;

export interface StatementExport<T = ExportRow> {
  rows: T[];
  columns: CSVColumn<T>[];
}

export type StatementExportView = 'PROFIT_AND_LOSS' | 'TRADING' | 'BALANCE_SHEET' | 'MOVEMENT';

// ---------------------------------------------------------------------------
// Trial balance
// ---------------------------------------------------------------------------

export function trialBalanceExport(
  data: TrialBalanceResponse,
  detail: 'DETAILED' | 'GROUP_TOTALS' = 'DETAILED'
): StatementExport {
  const rows: ExportRow[] = [];
  const pushGroup = (group: TrialBalanceGroup, depth: number) => {
    rows.push({
      type: depth === 0 ? 'GROUP' : 'SUB-GROUP',
      code: group.code,
      name: group.name,
      openingDebit: group.openingDebit,
      openingCredit: group.openingCredit,
      periodDebit: group.periodDebit,
      periodCredit: group.periodCredit,
      closingDebit: group.closingDebit,
      closingCredit: group.closingCredit,
    });
    if (detail === 'DETAILED') {
      for (const account of group.accounts) {
        rows.push({
          type: 'ACCOUNT',
          code: account.code,
          name: account.name,
          openingDebit: account.openingDebit,
          openingCredit: account.openingCredit,
          periodDebit: account.periodDebit,
          periodCredit: account.periodCredit,
          closingDebit: account.closingDebit,
          closingCredit: account.closingCredit,
        });
      }
    }
    for (const child of group.children) pushGroup(child, depth + 1);
  };

  if (data.groups && data.groups.length > 0) {
    for (const group of data.groups) pushGroup(group, 0);
  } else {
    for (const account of data.accounts) {
      rows.push({
        type: 'ACCOUNT',
        code: account.code,
        name: account.name,
        openingDebit: account.openingDebit,
        openingCredit: account.openingCredit,
        periodDebit: account.periodDebit,
        periodCredit: account.periodCredit,
        closingDebit: account.closingDebit,
        closingCredit: account.closingCredit,
      });
    }
  }
  rows.push({ type: 'TOTAL', code: '', name: 'Totals', ...data.totals });

  const columns: CSVColumn[] = [
    { key: 'type', label: 'Row type' },
    { key: 'code', label: 'Code' },
    { key: 'name', label: 'Account / group' },
    { key: 'openingDebit', label: 'Opening Dr' },
    { key: 'openingCredit', label: 'Opening Cr' },
    { key: 'periodDebit', label: 'Period Dr' },
    { key: 'periodCredit', label: 'Period Cr' },
    { key: 'closingDebit', label: 'Closing Dr' },
    { key: 'closingCredit', label: 'Closing Cr' },
  ];
  return { rows, columns };
}

const lineDescription = (entry: {
  memo: string | null;
  journalMemo: string | null;
  sourceType: string;
}): string => entry.memo || entry.journalMemo || entry.sourceType.replace(/_/g, ' ');

export function trialBalanceLineExport(
  entries: (TrialBalanceGroupLine | TrialBalanceAccountLine)[],
  isAccount: boolean,
  broughtForward?: number
): StatementExport {
  const rows: ExportRow[] = [];
  if (isAccount && broughtForward !== undefined) {
    rows.push({
      window: 'OPENING',
      journalDateAD: '',
      journalDateBS: '',
      journalNo: '',
      sourceType: '',
      accountCode: '',
      accountName: '',
      description: 'Opening balance b/f',
      branchId: '',
      debit: '',
      credit: '',
      runningBalance: broughtForward,
    });
  }
  for (const entry of entries) {
    rows.push({
      window: entry.window,
      journalDateAD: entry.journalDateAD,
      journalDateBS: bsDate(entry.journalDateAD),
      journalNo: entry.journalNo,
      sourceType: entry.sourceType.replace(/_/g, ' '),
      accountCode: entry.accountCode,
      accountName: entry.accountName,
      description: lineDescription(entry),
      branchId: entry.branchId,
      debit: entry.debit,
      credit: entry.credit,
      runningBalance: 'runningBalance' in entry ? entry.runningBalance : '',
    });
  }
  const columns: CSVColumn[] = [
    { key: 'window', label: 'Window' },
    { key: 'journalDateAD', label: 'Date (AD)' },
    { key: 'journalDateBS', label: 'Date (BS)' },
    { key: 'journalNo', label: 'Journal No' },
    { key: 'sourceType', label: 'Source' },
    { key: 'accountCode', label: 'Account code' },
    { key: 'accountName', label: 'Account' },
    { key: 'description', label: 'Description' },
    { key: 'branchId', label: 'Branch' },
    { key: 'debit', label: 'Debit' },
    { key: 'credit', label: 'Credit' },
    { key: 'runningBalance', label: 'Running balance (Dr - Cr)' },
  ];
  return { rows, columns };
}

// ---------------------------------------------------------------------------
// Profit & loss and trading account
// ---------------------------------------------------------------------------

const PNL_SECTION_ORDER = [
  'REVENUE',
  'COST_OF_SALES',
  'OPERATING_EXPENSE',
  'DEPRECIATION_AMORTISATION',
  'IMPAIRMENT',
  'FINANCE_COST',
  'OTHER_INCOME',
  'OTHER_EXPENSE',
  'BONUS',
  'INCOME_TAX',
  'OTHER_COMPREHENSIVE_INCOME',
] as const;

const PNL_SECTION_LABELS: Record<string, string> = {
  REVENUE: 'Revenue',
  COST_OF_SALES: 'Cost of sales',
  OPERATING_EXPENSE: 'Operating expenses',
  DEPRECIATION_AMORTISATION: 'Depreciation and amortisation',
  IMPAIRMENT: 'Impairment loss',
  FINANCE_COST: 'Finance costs',
  OTHER_INCOME: 'Other income',
  OTHER_EXPENSE: 'Other expenses',
  BONUS: 'Staff bonus',
  INCOME_TAX: 'Income tax expense',
  OTHER_COMPREHENSIVE_INCOME: 'Other comprehensive income',
};

const STATEMENT_COLUMNS: CSVColumn[] = [
  { key: 'type', label: 'Row type' },
  { key: 'section', label: 'Section' },
  { key: 'code', label: 'Code' },
  { key: 'name', label: 'Line item' },
  { key: 'amount', label: 'Amount' },
];

const pushStatementGroup = (
  rows: ExportRow[],
  group: StatementGroupBlock,
  section: string,
  depth: number
) => {
  rows.push({
    type: depth === 0 ? 'GROUP' : 'SUB-GROUP',
    section,
    code: group.groupCode,
    name: group.groupName,
    amount: group.amount,
  });
  for (const account of group.accounts) {
    rows.push({
      type: 'ACCOUNT',
      section,
      code: account.code,
      name: account.name,
      amount: account.amount,
    });
  }
  for (const child of group.children) {
    pushStatementGroup(rows, child, section, depth + 1);
  }
};

const pushSections = (rows: ExportRow[], sections: StatementSection[], labelOf: (s: StatementSection) => string) => {
  for (const section of sections) {
    rows.push({
      type: 'SECTION',
      section: labelOf(section),
      code: '',
      name: labelOf(section),
      amount: section.amount,
    });
    for (const group of section.groups) pushStatementGroup(rows, group, labelOf(section), 0);
  }
};

const summaryRow = (name: string, amount: number): ExportRow => ({
  type: 'SUMMARY',
  section: '',
  code: '',
  name,
  amount,
});

export function profitAndLossExport(
  data: ProfitAndLossResponse,
  view: 'PROFIT_AND_LOSS' | 'TRADING' = 'PROFIT_AND_LOSS'
): StatementExport {
  const rows: ExportRow[] = [];
  if (view === 'TRADING') {
    const trading = data.sections.filter(
      (section) => section.statementGroup === 'REVENUE' || section.statementGroup === 'COST_OF_SALES'
    );
    const ordered = ['REVENUE', 'COST_OF_SALES']
      .map((key) => trading.find((section) => section.statementGroup === key))
      .filter((section): section is StatementSection => Boolean(section));
    pushSections(rows, ordered, (section) => section.label);
    rows.push(summaryRow('Revenue', data.revenue));
    rows.push(summaryRow('Less: cost of sales', data.costOfSales));
    rows.push(summaryRow('Gross profit', data.grossProfit));
    return { rows, columns: STATEMENT_COLUMNS };
  }

  for (const key of PNL_SECTION_ORDER) {
    const section = data.sections.find((item) => item.statementGroup === key);
    const label = PNL_SECTION_LABELS[key];
    if (!section) {
      rows.push({ type: 'SECTION', section: label, code: '', name: label, amount: 0 });
    } else {
      rows.push({ type: 'SECTION', section: label, code: '', name: section.label || label, amount: section.amount });
      for (const group of section.groups) pushStatementGroup(rows, group, label, 0);
    }
    if (key === 'COST_OF_SALES') rows.push(summaryRow('Gross profit', data.grossProfit));
    if (key === 'OTHER_EXPENSE') {
      rows.push(summaryRow('Profit before tax and bonus', data.profitBeforeTaxAndBonus));
    }
    if (key === 'BONUS') rows.push(summaryRow('Profit before tax', data.profitBeforeTax));
    if (key === 'INCOME_TAX') rows.push(summaryRow('Profit after tax (net profit)', data.netProfit));
    if (key === 'OTHER_COMPREHENSIVE_INCOME') {
      rows.push(summaryRow('Total comprehensive income', data.totalComprehensiveIncome));
    }
  }
  return { rows, columns: STATEMENT_COLUMNS };
}

// ---------------------------------------------------------------------------
// Balance sheet (closing) and movement view
// ---------------------------------------------------------------------------

export function balanceSheetExport(data: BalanceSheetResponse): StatementExport {
  const rows: ExportRow[] = [];
  pushSections(rows, data.assets.sections, (section) => `Assets · ${section.label}`);
  rows.push({ type: 'SUMMARY', section: 'Assets', code: '', name: 'Cash & bank (per cash book)', amount: data.cashAndBank });
  rows.push({ type: 'SUMMARY', section: 'Assets', code: '', name: 'Due from head office', amount: data.interBranch.dueFromHeadOffice });
  rows.push(summaryRow('Total assets', data.totalAssets));

  pushSections(rows, data.liabilities.sections, (section) => `Liabilities · ${section.label}`);
  rows.push(summaryRow('Total liabilities', data.totalLiabilities));

  pushSections(rows, data.equity.sections, (section) => `Equity · ${section.label}`);
  rows.push({ type: 'SUMMARY', section: 'Equity', code: '', name: 'Current earnings (cumulative through as-of)', amount: data.equity.currentEarnings });
  rows.push(summaryRow('Total equity', data.totalEquity));
  rows.push({ type: 'SUMMARY', section: 'Liabilities & equity', code: '', name: 'Due to head office', amount: data.interBranch.dueToHeadOffice });
  rows.push(summaryRow('Total liabilities & equity', data.totalLiabilitiesAndEquity));
  rows.push(summaryRow('Difference (assets - liabilities - equity)', data.difference));
  return { rows, columns: STATEMENT_COLUMNS };
}

const MOVEMENT_COLUMNS: CSVColumn[] = [
  { key: 'type', label: 'Row type' },
  { key: 'section', label: 'Section' },
  { key: 'code', label: 'Code' },
  { key: 'name', label: 'Particular' },
  { key: 'opening', label: 'Opening' },
  { key: 'period', label: 'Period' },
  { key: 'closing', label: 'Closing' },
  { key: 'change', label: 'Change' },
  { key: 'changePercent', label: 'Change %' },
];

const movementAmount = (amount: BalanceSheetMovementAmount): ExportRow => ({
  opening: amount.opening,
  period: amount.period,
  closing: amount.closing,
  change: amount.change,
  changePercent: amount.changePercent === null ? '' : amount.changePercent,
});

const pushMovementGroups = (rows: ExportRow[], groups: BalanceSheetMovementGroup[], section: string, depth: number) => {
  for (const group of groups) {
    rows.push({
      type: depth === 0 ? 'GROUP' : 'SUB-GROUP',
      section,
      code: group.groupCode,
      name: group.groupName,
      ...movementAmount(group),
    });
    for (const account of group.accounts) {
      rows.push({
        type: 'ACCOUNT',
        section,
        code: account.code,
        name: account.name,
        ...movementAmount(account),
      });
    }
    if (group.children.length > 0) pushMovementGroups(rows, group.children, section, depth + 1);
  }
};

const pushMovementSections = (rows: ExportRow[], sections: BalanceSheetMovementSection[], prefix: string) => {
  for (const section of sections) {
    const label = `${prefix} · ${section.label}`;
    rows.push({
      type: 'SECTION',
      section: label,
      code: '',
      name: section.label,
      ...movementAmount(section),
    });
    pushMovementGroups(rows, section.groups, label, 0);
  }
};

export function balanceSheetMovementExport(data: BalanceSheetMovementResponse): StatementExport {
  const rows: ExportRow[] = [];
  pushMovementSections(rows, data.assets.sections, 'Assets');
  rows.push({ type: 'SUMMARY', section: 'Assets', code: '', name: 'Cash & bank (per cash book)', ...movementAmount(data.cashAndBank) });
  rows.push({ type: 'SUMMARY', section: 'Assets', code: '', name: 'Due from head office', ...movementAmount(data.interBranch.dueFromHeadOffice) });
  rows.push({ type: 'SUMMARY', section: '', code: '', name: 'Total assets', ...movementAmount(data.totalAssets) });

  pushMovementSections(rows, data.liabilities.sections, 'Liabilities');
  rows.push({ type: 'SUMMARY', section: '', code: '', name: 'Total liabilities', ...movementAmount(data.totalLiabilities) });

  pushMovementSections(rows, data.equity.sections, 'Equity');
  rows.push({ type: 'SUMMARY', section: 'Equity', code: '', name: 'Current earnings', ...movementAmount(data.equity.currentEarnings) });
  rows.push({ type: 'SUMMARY', section: '', code: '', name: 'Total equity', ...movementAmount(data.totalEquity) });
  rows.push({ type: 'SUMMARY', section: 'Liabilities & equity', code: '', name: 'Due to head office', ...movementAmount(data.interBranch.dueToHeadOffice) });
  rows.push({ type: 'SUMMARY', section: '', code: '', name: 'Total liabilities & equity', ...movementAmount(data.totalLiabilitiesAndEquity) });
  rows.push({ type: 'SUMMARY', section: '', code: '', name: 'Difference (assets - liabilities - equity)', ...movementAmount(data.difference) });
  return { rows, columns: MOVEMENT_COLUMNS };
}

// ---------------------------------------------------------------------------
// Cash flow
// ---------------------------------------------------------------------------

export function cashFlowExport(data: CashFlowResponse): StatementExport {
  const rows: ExportRow[] = [];
  rows.push({ type: 'SUMMARY', section: '', code: '', name: 'Opening cash', amount: data.openingCash });
  for (const section of data.sections) {
    rows.push({ type: 'SECTION', section: section.label, code: '', name: section.label, amount: section.amount });
    for (const line of section.lines) {
      rows.push({
        type: 'ACCOUNT',
        section: section.label,
        code: line.accountCode,
        name: `${line.accountName} (${line.groupCode ? `${line.groupCode} ` : ''}${line.groupName})`,
        amount: line.amount,
        journalCount: line.journalCount,
      });
    }
  }
  rows.push({ type: 'SUMMARY', section: '', code: '', name: 'Net cash flow', amount: data.netCashFlow });
  rows.push({ type: 'SUMMARY', section: '', code: '', name: 'Closing cash', amount: data.closingCash });
  const columns: CSVColumn[] = [
    ...STATEMENT_COLUMNS,
    { key: 'journalCount', label: 'Journal lines' },
  ];
  return { rows, columns };
}

// ---------------------------------------------------------------------------
// Statement group drill-down lines
// ---------------------------------------------------------------------------

export function statementGroupLineExport(entries: StatementGroupLine[]): StatementExport {
  const rows: ExportRow[] = entries.map((entry) => ({
    journalDateAD: entry.journalDateAD,
    journalDateBS: bsDate(entry.journalDateAD),
    journalNo: entry.journalNo,
    sourceType: entry.sourceType.replace(/_/g, ' '),
    accountCode: entry.accountCode,
    accountName: entry.accountName,
    description: lineDescription(entry),
    branchId: entry.branchId,
    debit: entry.debit,
    credit: entry.credit,
    amount: entry.amount,
  }));
  const columns: CSVColumn[] = [
    { key: 'journalDateAD', label: 'Date (AD)' },
    { key: 'journalDateBS', label: 'Date (BS)' },
    { key: 'journalNo', label: 'Journal No' },
    { key: 'sourceType', label: 'Source' },
    { key: 'accountCode', label: 'Account code' },
    { key: 'accountName', label: 'Account' },
    { key: 'description', label: 'Description' },
    { key: 'branchId', label: 'Branch' },
    { key: 'debit', label: 'Debit' },
    { key: 'credit', label: 'Credit' },
    { key: 'amount', label: 'Amount' },
  ];
  return { rows, columns };
}

// ---------------------------------------------------------------------------
// AR / AP aging
// ---------------------------------------------------------------------------

export function agingExport(data: AgingResponse): StatementExport {
  const rows: ExportRow[] = [];
  for (const party of data.parties) {
    for (const row of party.rows) {
      rows.push({
        partyName: party.partyName,
        kind: row.kind,
        documentNo: row.documentNo || '',
        documentDateAD: row.documentDateAD,
        documentDateBS: bsDate(row.documentDateAD),
        dueDateAD: row.dueDateAD || '',
        dueDateBS: bsDate(row.dueDateAD),
        daysPastDue: row.daysPastDue === null ? '' : row.daysPastDue,
        bucket: row.bucket || 'UNAPPLIED_CREDIT',
        branchId: row.branchId,
        journalNo: row.journalNo,
        description: row.description,
        originalAmount: row.originalAmount,
        allocatedAmount: row.allocatedAmount,
        amount: row.amount,
      });
    }
  }
  const columns: CSVColumn[] = [
    { key: 'partyName', label: data.type === 'AR' ? 'Customer' : 'Supplier' },
    { key: 'kind', label: 'Item type' },
    { key: 'documentNo', label: 'Document No' },
    { key: 'documentDateAD', label: 'Document date (AD)' },
    { key: 'documentDateBS', label: 'Document date (BS)' },
    { key: 'dueDateAD', label: 'Due date (AD)' },
    { key: 'dueDateBS', label: 'Due date (BS)' },
    { key: 'daysPastDue', label: 'Days past due' },
    { key: 'bucket', label: 'Bucket' },
    { key: 'branchId', label: 'Branch' },
    { key: 'journalNo', label: 'Journal No' },
    { key: 'description', label: 'Description' },
    { key: 'originalAmount', label: 'Original amount' },
    { key: 'allocatedAmount', label: 'Allocated amount' },
    { key: 'amount', label: 'Open amount' },
  ];
  return { rows, columns };
}

// ---------------------------------------------------------------------------
// BS ledger summary
// ---------------------------------------------------------------------------

export function bsLedgerSummaryExport(data: BsLedgerSummaryResponse): StatementExport {
  const rows: ExportRow[] = [];
  for (const month of data.months) {
    rows.push({
      type: 'MONTH',
      fiscalYear: month.fiscalYear,
      bsYear: month.bsYear,
      bsMonth: `${month.bsMonthNameNp} (${month.bsMonthName})`,
      bsRange: `${month.startBS} - ${month.endBS}`,
      adRange: `${month.startAD} - ${month.endAD}`,
      quarter: month.quarter,
      debit: month.debit,
      credit: month.credit,
      balance: month.balance,
    });
  }
  for (const quarter of data.quarters) {
    rows.push({
      type: 'QUARTER',
      fiscalYear: quarter.fiscalYear,
      bsYear: quarter.bsYear,
      bsMonth: '',
      bsRange: '',
      adRange: '',
      quarter: quarter.quarter,
      debit: quarter.debit,
      credit: quarter.credit,
      balance: quarter.balance,
    });
  }
  const columns: CSVColumn[] = [
    { key: 'type', label: 'Row type' },
    { key: 'fiscalYear', label: 'Fiscal year' },
    { key: 'bsYear', label: 'BS year' },
    { key: 'bsMonth', label: 'BS month' },
    { key: 'bsRange', label: 'Date range (BS)' },
    { key: 'adRange', label: 'Date range (AD)' },
    { key: 'quarter', label: 'Quarter' },
    { key: 'debit', label: 'Debit' },
    { key: 'credit', label: 'Credit' },
    { key: 'balance', label: 'Balance' },
  ];
  return { rows, columns };
}

// ---------------------------------------------------------------------------
// Cash, bank and wallet book
// ---------------------------------------------------------------------------

export function cashBookExport(data: CashBookResponse): StatementExport {
  const rows: ExportRow[] = [];
  for (const account of data.accounts) {
    const accountLabel = `${account.code} ${account.name}`;
    for (const entry of account.entries) {
      rows.push({
        account: accountLabel,
        journalDateAD: entry.journalDateAD,
        journalDateBS: entry.journalDateBS || bsDate(entry.journalDateAD),
        journalNo: entry.journalNo,
        type: entry.type,
        branch: `${entry.branchCode || entry.branchId}${entry.branchName ? ` ${entry.branchName}` : ''}`,
        memo: entry.memo || '',
        counterparty: (entry.contra || [])
          .map((line) => `${line.accountCode} ${line.accountName}${line.subledgerName ? ` (${line.subledgerName})` : ''}`)
          .join('; '),
        debit: entry.debit,
        credit: entry.credit,
        balance: entry.balance,
      });
    }
  }
  const columns: CSVColumn[] = [
    { key: 'account', label: 'Account' },
    { key: 'journalDateAD', label: 'Date (AD)' },
    { key: 'journalDateBS', label: 'Date (BS)' },
    { key: 'journalNo', label: 'Journal No' },
    { key: 'type', label: 'Receipt / Payment' },
    { key: 'branch', label: 'Branch' },
    { key: 'counterparty', label: 'Counterparty' },
    { key: 'memo', label: 'Narration' },
    { key: 'debit', label: 'Receipt' },
    { key: 'credit', label: 'Payment' },
    { key: 'balance', label: 'Balance' },
  ];
  return { rows, columns };
}
