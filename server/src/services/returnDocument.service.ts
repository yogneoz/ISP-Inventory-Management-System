/**
 * Pure rules shared by sales and purchase returns.
 *
 * The original invoice is the source of truth for the party and for every
 * money field. A return body may name the lines and units it sends back, but
 * it can never change who the counterparty is or what a line cost.
 */
import { normalizeTaxCategory } from '../utils/money';

export type ReturnPartyKind = 'CUSTOMER' | 'SUPPLIER';

function text(value: unknown): string {
  return typeof value === 'string' ? value.trim() : '';
}

/**
 * A return must carry the party of the original invoice. A body that names a
 * different customer/supplier is refused; omitted fields fall back to the
 * invoice. Returns null when the body agrees with (or omits) the invoice party.
 */
export function returnPartyMismatch(
  kind: ReturnPartyKind,
  body: any,
  invoice: any
): string | null {
  const label = kind === 'CUSTOMER' ? 'customer' : 'supplier';
  const bodyId = text(kind === 'CUSTOMER' ? body?.customerId : body?.supplierId);
  const invoiceId = text(kind === 'CUSTOMER' ? invoice?.customerId : invoice?.supplierId);
  if (bodyId && bodyId !== invoiceId) {
    return `The return ${label} ${bodyId} does not match the original invoice's ${label}${invoiceId ? ` ${invoiceId}` : ''}. Post the return for the invoice ${label}.`;
  }
  const bodyName = text(kind === 'CUSTOMER' ? body?.customerName : body?.supplierName);
  const invoiceName = text(kind === 'CUSTOMER' ? invoice?.customerName : invoice?.supplierName);
  if (bodyName && bodyName.toLowerCase() !== invoiceName.toLowerCase()) {
    return `The return ${label} name ${bodyName} does not match the original invoice's ${label} ${invoiceName || '(none)'}. Post the return for the invoice ${label}.`;
  }
  return null;
}

export interface DerivedReturnLines {
  items: any[];
  error: string | null;
}

/**
 * Rebuilds each requested return line from the matching original invoice line.
 *
 * - unit price, tax rate, tax category and exemption come from the invoice line;
 * - a line discount is a total for the sold quantity, so the return receives
 *   only its proportional share of that discount;
 * - the request keeps only its quantity, serials and other non-money metadata.
 *
 * With the returned quantity capped at the sold quantity, this caps the credit
 * at the original invoice line value instead of whatever price the caller sent.
 */
export function deriveReturnItemsFromInvoice(
  invoiceItems: any[],
  requestedItems: any[]
): DerivedReturnLines {
  const items: any[] = [];
  for (const requested of requestedItems || []) {
    const productId = String(requested?.productId ?? '');
    const line = (invoiceItems || []).find(
      (entry: any) => String(entry?.productId ?? '') === productId
    );
    if (!line) {
      return {
        items: [],
        error: `Product not present in the original invoice: ${requested?.productName || requested?.productId}.`,
      };
    }
    const soldQty = Math.abs(Number(line.quantity)) || 0;
    const returnQty = Math.abs(Number(requested?.quantity)) || 0;
    const unitPrice = Number(line.unitPrice) || 0;
    const lineGross = Math.max(0, returnQty * unitPrice);
    const lineDiscount = Math.max(0, Number(line.discount) || 0);
    const returnDiscount = soldQty > 0 ? Math.min(lineGross, (lineDiscount * returnQty) / soldQty) : 0;
    const category = normalizeTaxCategory(line.taxCategory);
    const derived: any = {
      ...requested,
      productId: line.productId ?? requested.productId,
      productName: line.productName ?? requested.productName,
      sku: line.sku ?? requested.sku,
      unit: line.unit ?? requested.unit,
      productGroup: line.productGroup ?? requested.productGroup,
      unitPrice,
      discount: returnDiscount,
      taxRate: line.taxRate,
      isTaxExempt: line.isTaxExempt,
    };
    if (category) derived.taxCategory = category;
    else delete derived.taxCategory;
    items.push(derived);
  }
  return { items, error: null };
}
