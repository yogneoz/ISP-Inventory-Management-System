/**
 * Server-side money computation (C1).
 *
 * All arithmetic here is pure JavaScript — the database only stores the
 * resulting numbers via parameterized SQL. These helpers exist so that write
 * endpoints never trust client-supplied aggregates (totalValue, grandTotal,
 * taxAmount, ...): quantities, unit prices, per-line discounts and tax rates
 * are the only legitimate business inputs; everything else is recomputed.
 *
 * Money values are rounded to 2 decimal places (paisa) at the aggregate level
 * to keep floating-point noise out of stored totals.
 */

/** Parse a value into a finite number, falling back to `fallback`. */
export function num(value: unknown, fallback = 0): number {
  const n = Number(value);
  return Number.isFinite(n) ? n : fallback;
}

/** Round a money amount to 2 decimal places. */
export function roundMoney(value: number): number {
  return Math.round((value + Number.EPSILON) * 100) / 100;
}

/** Clamp a value into [min, max] (both inclusive). */
export function clamp(value: number, min: number, max: number): number {
  return Math.min(max, Math.max(min, value));
}

/**
 * Movement-ledger valuation basis for a sales/purchase line: the product
 * master's costPrice — the SAME basis the financial matrices value stock at
 * — falling back to the document's unit price only when the product is
 * unknown or carries no cost. Without this, an SI/PR ledger row recorded the
 * selling/credit price as unit_cost, so per-row Movement Value silently
 * disagreed with the matrix's stock valuation (audit gap).
 */
export function resolveLedgerUnitCost(products: readonly any[], item: any): number {
  const cost = Number(products.find((p) => p && p.id === item?.productId)?.costPrice);
  return Number.isFinite(cost) && cost >= 0 ? cost : Number(item?.unitPrice) || 0;
}

/**
 * Total value of a stock operation: the sum over items of quantity × unit
 * cost, where each unit cost is resolved with the SAME chain the movement
 * ledger uses (item.unitCost → item.costPerUnit → op costPerUnit → product
 * costPrice → 0). Never trusts a client-supplied per-item totalValue.
 */
export function computeOperationTotalValue(
  items: any[],
  resolveUnitCost: (item: any) => number
): number {
  return roundMoney(
    items.reduce((sum, item) => sum + Math.abs(num(item.quantity)) * num(resolveUnitCost(item)), 0)
  );
}

/** Legacy single-line stock operation total: |quantityChanged| × costPerUnit. */
export function computeLegacyOperationTotalValue(quantityChanged: unknown, costPerUnit: unknown): number {
  return roundMoney(Math.abs(num(quantityChanged)) * num(costPerUnit));
}

/** Whether an invoice/order line is VAT-taxable. */
function isTaxableLine(item: any): boolean {
  if (item.taxRate !== undefined && item.taxRate !== null) return num(item.taxRate) > 0;
  return !item.isTaxExempt;
}

/** Nepal's statutory VAT — the fallback when no configured rate applies. */
export const DEFAULT_VAT_RATE_PERCENT = 13;

/**
 * Default VAT rate percent for lines that carry no taxRate of their own.
 * Sourced from the company profile (company_profile.default_tax_rate, editable
 * in Company Setup) so the configured rate — not a hard-coded 13 — drives
 * totals for legacy/implicit-taxable lines. A missing, zero or non-numeric
 * profile value falls back to the statutory 13%.
 */
export function defaultVatRateFor(profile?: { defaultTaxRate?: number | null } | null): number {
  const rate = Number(profile?.defaultTaxRate);
  return Number.isFinite(rate) && rate > 0 ? rate : DEFAULT_VAT_RATE_PERCENT;
}

/** Effective VAT rate percent for a taxable line (line rate, else the bill default). */
function taxRateFor(item: any, defaultRate: number): number {
  const rate = num(item.taxRate);
  return rate > 0 ? rate : defaultRate;
}

/**
 * How a Nepal ISP line is taxed. The category is a property of the sale, not
 * of the purchase: TSC applies only to an end-user telecom service and carries
 * no input credit, so a procurement line never uses `TELECOM_SERVICE`.
 *
 *   TELECOM_SERVICE  10% TSC on net, then 13% VAT on net + TSC
 *   STANDARD_VAT     13% VAT on net only (routers, equipment, other goods)
 *   EXEMPT           0% — no TSC, no VAT
 */
export type TaxCategory = 'TELECOM_SERVICE' | 'STANDARD_VAT' | 'EXEMPT';

export const TAX_CATEGORIES: readonly TaxCategory[] = [
  'TELECOM_SERVICE',
  'STANDARD_VAT',
  'EXEMPT',
];

/** Nepal's Telecommunication Service Charge on end-user telecom service. */
export const TSC_RATE_PERCENT = 10;

/** The category a stored or posted value names, or null when it names none. */
export function normalizeTaxCategory(value: unknown): TaxCategory | null {
  const raw = typeof value === 'string' ? value.trim().toUpperCase() : '';
  return (TAX_CATEGORIES as readonly string[]).includes(raw) ? (raw as TaxCategory) : null;
}

/**
 * Effective category for a line. A legacy line that carries only a taxRate or
 * `isTaxExempt` keeps its old meaning: taxable at the line rate, or exempt.
 * `telecomEnabled` is false on the purchase side, where a telecom product is
 * still a plain VAT purchase, so procurement never accrues TSC.
 */
export function taxCategoryOf(item: any, telecomEnabled: boolean): TaxCategory {
  const explicit = normalizeTaxCategory(item?.taxCategory);
  if (explicit === 'EXEMPT') return 'EXEMPT';
  if (explicit === 'TELECOM_SERVICE') return telecomEnabled ? 'TELECOM_SERVICE' : 'STANDARD_VAT';
  if (explicit === 'STANDARD_VAT') return 'STANDARD_VAT';
  return isTaxableLine(item) ? 'STANDARD_VAT' : 'EXEMPT';
}

export interface BillTotals {
  /** Σ quantity × unitPrice before any discount. */
  grossSubtotal: number;
  /** Total discount actually applied (bill-level clamped, or Σ line discounts). */
  discount: number;
  /** grossSubtotal − discount. */
  netSubtotal: number;
  /** Net portion subject to VAT. */
  taxableAmount: number;
  /** Net portion exempt from tax. */
  nonTaxableAmount: number;
  /** Telecommunication Service Charge (end-user telecom lines only). */
  tscAmount: number;
  /** VAT amount. On a telecom line this is charged on net + TSC. */
  vatAmount: number;
  /** Net revenue from telecom service lines (the NTA reporting split). */
  telecomServiceAmount: number;
  /** Net revenue from equipment/other standard-VAT lines. */
  equipmentAmount: number;
  /** netSubtotal + tscAmount + vatAmount. */
  grandTotal: number;
}

/**
 * Recompute purchase-invoice / purchase-order totals from line primitives.
 *
 * Per line: gross = quantity × unitPrice; discount is either
 *   - bill-level (when `discountInput` is provided): clamped to [0, gross
 *     subtotal] and allocated across lines proportionally to each line's
 *     gross share (matching the client's allocation), or
 *   - per-line (item.discount), clamped to [0, line gross];
 * then net = gross − line discount. VAT applies only to lines with a positive
 * taxRate (non-exempt), at the line's own rate — `defaultVatRate` (the
 * company-configured rate, see defaultVatRateFor) for lines that carry none.
 */
/**
 * The per-line allocation both the aggregate and the cost helpers need.
 * Keeping the discount split in one place is what stops the stock average from
 * being computed off the list price while inventory is posted at the net
 * value — two valuations of the same bill that would never reconcile.
 */
function allocateBillLines(
  items: any[],
  discountInput?: number,
  defaultVatRate?: number,
  telecomEnabled = false
) {
  const fallbackRate =
    defaultVatRate !== undefined && Number.isFinite(Number(defaultVatRate)) && Number(defaultVatRate) > 0
      ? Number(defaultVatRate)
      : DEFAULT_VAT_RATE_PERCENT;
  const lines = (items || []).map((item) => {
    const gross = num(item.quantity) * num(item.unitPrice);
    const category = taxCategoryOf(item, telecomEnabled);
    return {
      gross,
      category,
      taxable: category !== 'EXEMPT',
      rate: taxRateFor(item, fallbackRate),
      discount: num(item.discount),
    };
  });

  const grossSubtotal = lines.reduce((s, l) => s + l.gross, 0);

  let lineDiscounts: number[];
  let discount: number;
  if (discountInput !== undefined) {
    // Bill-level discount: clamp to [0, grossSubtotal], allocate proportionally.
    const applied = clamp(num(discountInput), 0, grossSubtotal);
    lineDiscounts = lines.map((l) =>
      l.gross > 0 && grossSubtotal > 0 ? (l.gross / grossSubtotal) * applied : 0
    );
    discount = applied;
  } else {
    lineDiscounts = lines.map((l) => clamp(l.discount, 0, l.gross));
    discount = lineDiscounts.reduce((s, d) => s + d, 0);
  }

  const netLines = lines.map((line, i) => Math.max(0, line.gross - lineDiscounts[i]));
  return { lines, netLines, grossSubtotal, discount };
}

/**
 * Net amount for each line after the same discount allocation
 * `computeBillTotals` uses. A purchase receipt feeds these into its moving
 * average so the stock's unit cost is the cost the ledger actually capitalised.
 */
export function billLineNetAmounts(items: any[], discountInput?: number): number[] {
  return allocateBillLines(items, discountInput).netLines.map(roundMoney);
}

export interface BillTotalOptions {
  /**
   * Charge Nepal's 10% TSC. Only the end-user sales path sets this; purchases
   * keep TSC off, because upstream bandwidth carries no TSC and no credit.
   */
  telecomEnabled?: boolean;
}

export function computeBillTotals(
  items: any[],
  discountInput?: number,
  defaultVatRate?: number,
  options: BillTotalOptions = {}
): BillTotals {
  const telecomEnabled = options.telecomEnabled === true;
  const { lines, netLines, grossSubtotal, discount } = allocateBillLines(
    items,
    discountInput,
    defaultVatRate,
    telecomEnabled
  );

  let taxableAmount = 0;
  let nonTaxableAmount = 0;
  let vatAmount = 0;
  // Nets grouped by rate, so TSC and the VAT on net + TSC are each rounded once
  // per rate group instead of once per line (a two-line bill must still add up).
  const telecomByRate = new Map<number, number>();
  let equipmentAmount = 0;
  lines.forEach((line, i) => {
    const net = netLines[i];
    if (line.category === 'EXEMPT') {
      nonTaxableAmount += net;
      return;
    }
    taxableAmount += net;
    if (line.category === 'TELECOM_SERVICE') {
      telecomByRate.set(line.rate, (telecomByRate.get(line.rate) || 0) + net);
    } else {
      equipmentAmount += net;
      vatAmount += (net * line.rate) / 100;
    }
  });

  let tscAmount = 0;
  let telecomServiceAmount = 0;
  for (const [rate, net] of telecomByRate) {
    telecomServiceAmount += net;
    const tsc = roundMoney((net * TSC_RATE_PERCENT) / 100);
    tscAmount += tsc;
    vatAmount += (net + tsc) * (rate / 100);
  }

  const netSubtotal = grossSubtotal - discount;
  const roundedTsc = roundMoney(tscAmount);
  const roundedVat = roundMoney(vatAmount);
  return {
    grossSubtotal: roundMoney(grossSubtotal),
    discount: roundMoney(discount),
    netSubtotal: roundMoney(netSubtotal),
    taxableAmount: roundMoney(taxableAmount),
    nonTaxableAmount: roundMoney(nonTaxableAmount),
    tscAmount: roundedTsc,
    vatAmount: roundedVat,
    telecomServiceAmount: roundMoney(telecomServiceAmount),
    equipmentAmount: roundMoney(equipmentAmount),
    grandTotal: roundMoney(netSubtotal + roundedTsc + roundedVat),
  };
}
