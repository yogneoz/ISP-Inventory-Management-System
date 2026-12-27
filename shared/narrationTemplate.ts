/**
 * Narration-template placeholders.
 *
 * A template text can name values known only at posting time, written as
 * `{name}` (for example `Sales invoice {invoice} for {customer}`). The helper
 * fills the placeholders it has values for and leaves the others untouched, so
 * a caller can refuse to post a half-filled narration instead of saving a
 * literal `{customer}` on the journal.
 *
 * Each transaction type lists the placeholders its posting flow supplies. The
 * template screen shows the list and previews the filled text from these same
 * samples, so the form and the server cannot drift apart.
 *
 * The journal stores the final text, never the template id: editing a template
 * later cannot rewrite posted history.
 */

const PLACEHOLDER_RE = /\{([a-zA-Z0-9_]+)\}/g;
const UNFILLED_PLACEHOLDER_RE = /{[a-zA-Z0-9_]+}/;

export type NarrationTemplateValues = Record<string, string | number | null | undefined>;

export type NarrationTransactionType =
  | 'ALL'
  | 'MANUAL_JOURNAL'
  | 'CUSTOMER_RECEIPT'
  | 'VENDOR_PAYMENT'
  | 'EXPENSE'
  | 'PAYROLL'
  | 'OPENING_BALANCE'
  | 'SALE'
  | 'PURCHASE'
  | 'CASH'
  | 'TRANSFER'
  | 'CREDIT_NOTE'
  | 'DEBIT_NOTE'
  | 'CHEQUE'
  | 'SERVICE_INVOICE'
  | 'CUSTODY'
  | 'STOCK_ADJUSTMENT'
  | 'CLOSING_ENTRY';

/** The longest narration the server keeps; longer text is refused at save time. */
export const NARRATION_MAX_LENGTH = 1000;

export interface NarrationPlaceholderInfo {
  /** Token name without braces, e.g. `invoice`. */
  name: string;
  /** Plain label shown beside the sample value. */
  label: string;
  /** Sample value used by the live preview on the Template screen. */
  sample: string;
}

export const NARRATION_TYPE_LABELS: Record<NarrationTransactionType, string> = {
  ALL: 'All transactions',
  MANUAL_JOURNAL: 'Manual journal',
  CUSTOMER_RECEIPT: 'Customer receipt',
  VENDOR_PAYMENT: 'Vendor payment',
  EXPENSE: 'Expense',
  PAYROLL: 'Payroll',
  OPENING_BALANCE: 'Opening balance',
  SALE: 'Sales invoice',
  PURCHASE: 'Purchase invoice',
  CASH: 'Cash close',
  TRANSFER: 'Stock transfer',
  CREDIT_NOTE: 'Credit note (sales return)',
  DEBIT_NOTE: 'Debit note (purchase return)',
  CHEQUE: 'Cheque clearance',
  SERVICE_INVOICE: 'Service invoice',
  CUSTODY: 'Custody write-off',
  STOCK_ADJUSTMENT: 'Stock adjustment',
  CLOSING_ENTRY: 'Closing entry',
};

export const NARRATION_TRANSACTION_TYPES = Object.keys(
  NARRATION_TYPE_LABELS
) as NarrationTransactionType[];

/**
 * Types whose active template is resolved by a server posting flow. Only one
 * template can be active for each of these types; the other types are manual
 * quick-picks and may keep several active templates.
 */
export const NARRATION_FLOW_TYPES: readonly NarrationTransactionType[] = [
  'SALE',
  'PURCHASE',
  'PAYROLL',
  'CASH',
  'TRANSFER',
  'CUSTOMER_RECEIPT',
  'VENDOR_PAYMENT',
  'CREDIT_NOTE',
  'DEBIT_NOTE',
  'CHEQUE',
  'SERVICE_INVOICE',
  'CUSTODY',
  'STOCK_ADJUSTMENT',
  'CLOSING_ENTRY',
  'OPENING_BALANCE',
];

export const NARRATION_PLACEHOLDERS: Record<
  NarrationTransactionType,
  NarrationPlaceholderInfo[]
> = {
  ALL: [],
  MANUAL_JOURNAL: [],
  EXPENSE: [],
  SALE: [
    { name: 'invoice', label: 'Invoice number', sample: 'INV-2083-0001' },
    { name: 'customer', label: 'Customer name', sample: 'Acme Traders' },
  ],
  PURCHASE: [
    { name: 'invoice', label: 'Invoice number', sample: 'PI-2083-0001' },
    { name: 'supplier', label: 'Supplier name', sample: 'Best Suppliers' },
  ],
  PAYROLL: [
    { name: 'period', label: 'Payroll period', sample: '2026-12' },
    { name: 'run', label: 'Run number', sample: 'PR-2083-0001' },
  ],
  CASH: [
    { name: 'branch', label: 'Branch name', sample: 'Butwal Branch' },
    { name: 'date', label: 'Business date (AD)', sample: '2026-12-26' },
  ],
  TRANSFER: [
    { name: 'tracking', label: 'Tracking code', sample: 'TRF-2083-0001' },
    { name: 'source', label: 'Source branch', sample: 'Butwal Branch' },
    { name: 'destination', label: 'Destination branch', sample: 'Dharan Branch' },
  ],
  CUSTOMER_RECEIPT: [
    { name: 'receipt', label: 'Receipt number', sample: 'CR-2083-0001' },
    { name: 'customer', label: 'Customer name', sample: 'Acme Traders' },
    { name: 'method', label: 'Payment method', sample: 'CASH' },
    { name: 'amount', label: 'Amount', sample: '1130.00' },
  ],
  VENDOR_PAYMENT: [
    { name: 'payment', label: 'Payment number', sample: 'CP-2083-0001' },
    { name: 'supplier', label: 'Supplier name', sample: 'Best Suppliers' },
    { name: 'method', label: 'Payment method', sample: 'BANK' },
    { name: 'amount', label: 'Amount', sample: '1130.00' },
  ],
  CREDIT_NOTE: [
    { name: 'return', label: 'Return number', sample: 'SR-2083-0001' },
    { name: 'customer', label: 'Customer name', sample: 'Acme Traders' },
    { name: 'amount', label: 'Amount', sample: '1130.00' },
  ],
  DEBIT_NOTE: [
    { name: 'return', label: 'Return number', sample: 'PR-2083-0001' },
    { name: 'supplier', label: 'Supplier name', sample: 'Best Suppliers' },
    { name: 'amount', label: 'Amount', sample: '1130.00' },
  ],
  CHEQUE: [
    { name: 'cheque', label: 'Cheque number', sample: 'CHQ-000123' },
    { name: 'party', label: 'Party name', sample: 'Acme Traders' },
    { name: 'direction', label: 'Direction', sample: 'received' },
    { name: 'amount', label: 'Amount', sample: '1130.00' },
  ],
  SERVICE_INVOICE: [
    { name: 'invoice', label: 'Invoice number', sample: 'SINV-2083-0001' },
    { name: 'customer', label: 'Customer name', sample: 'Acme Traders' },
  ],
  CUSTODY: [
    { name: 'employee', label: 'Employee', sample: 'EMP-001' },
    { name: 'product', label: 'Product', sample: 'PRD-001' },
    { name: 'reason', label: 'Reason', sample: 'Damaged in field' },
  ],
  STOCK_ADJUSTMENT: [
    { name: 'product', label: 'Product', sample: 'Fiber Router' },
    { name: 'reason', label: 'Reason', sample: 'Cycle count correction' },
    { name: 'quantity', label: 'Quantity change', sample: '2' },
  ],
  CLOSING_ENTRY: [
    { name: 'fiscal_year', label: 'Fiscal year', sample: '2083-84' },
    { name: 'branch', label: 'Branch', sample: 'Butwal Branch' },
  ],
  OPENING_BALANCE: [
    { name: 'fiscal_year', label: 'Fiscal year', sample: '2083-84' },
    { name: 'branch', label: 'Branch', sample: 'Butwal Branch' },
  ],
};

export function isNarrationFlowType(type: string): type is NarrationTransactionType {
  return NARRATION_FLOW_TYPES.includes(type as NarrationTransactionType);
}

export function narrationPlaceholdersFor(
  type: NarrationTransactionType
): NarrationPlaceholderInfo[] {
  return NARRATION_PLACEHOLDERS[type] || [];
}

/** Sample values for the preview; keys match the placeholder names. */
export function narrationSampleValues(type: NarrationTransactionType): Record<string, string> {
  const values: Record<string, string> = {};
  for (const placeholder of narrationPlaceholdersFor(type)) {
    values[placeholder.name] = placeholder.sample;
  }
  return values;
}

/** Every `{name}` token in the text, in order of first appearance, without duplicates. */
export function listNarrationPlaceholders(text: string): string[] {
  const names: string[] = [];
  for (const match of String(text ?? '').matchAll(PLACEHOLDER_RE)) {
    const name = match[1];
    if (!names.includes(name)) names.push(name);
  }
  return names;
}

/** Placeholders in the text that the chosen transaction type cannot fill. */
export function findUnsupportedNarrationPlaceholders(
  text: string,
  type: NarrationTransactionType
): string[] {
  const allowed = new Set(narrationPlaceholdersFor(type).map((placeholder) => placeholder.name));
  return listNarrationPlaceholders(text).filter((name) => !allowed.has(name));
}

/** Replace every `{name}` token that has a non-empty value. Unknown tokens stay. */
export function renderNarrationTemplate(text: string, values: NarrationTemplateValues): string {
  return String(text ?? '').replace(PLACEHOLDER_RE, (token, key: string) => {
    const value = values[key];
    if (value === undefined || value === null) return token;
    const cleaned = String(value).trim();
    return cleaned || token;
  });
}

/** True when a rendered text still carries a placeholder nobody filled. */
export function hasUnfilledNarrationPlaceholder(text: string): boolean {
  return UNFILLED_PLACEHOLDER_RE.test(String(text ?? ''));
}
