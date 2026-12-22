/**
 * SQL for the monthly VAT return.
 *
 * The documents are the source of the figures: a return reports tax-invoice
 * numbers and counterparty PANs, which the ledger does not carry. The ledger
 * is the check — `VAT_GL_MOVEMENT_SQL` returns the period's net movement on the
 * two posting roles, so the service can show a difference instead of assuming
 * zero.
 *
 * Money columns are cast to `float8` so a row arrives as a JS number; the
 * service rounds with `roundMoney` before displaying or storing anything.
 */

/** The `gl_periods` row for a `YYYY-MM` key, or nothing when nothing posted. */
export const VAT_PERIOD_ROW_SQL = `SELECT
  p.id,
  p.fiscal_year_id AS "fiscalYearId",
  p.period_key AS "periodKey",
  p.start_date_ad AS "startDateAD",
  p.end_date_ad AS "endDateAD",
  p.status
FROM gl_periods p
WHERE p.period_key = $1
ORDER BY p.start_date_ad DESC
LIMIT 1`;

/** The filed (or draft) return row for a period key. */
export const VAT_RETURN_ROW_SQL = `SELECT
  r.id,
  r.return_number AS "returnNumber",
  r.period_id AS "periodId",
  r.period_key AS "periodKey",
  r.fiscal_year_id AS "fiscalYearId",
  r.status,
  r.output_vat::float8 AS "outputVat",
  r.input_vat::float8 AS "inputVat",
  r.credit_brought_forward::float8 AS "creditBroughtForward",
  r.net_payable::float8 AS "netPayable",
  r.credit_carried_forward::float8 AS "creditCarriedForward",
  r.taxable_sales::float8 AS "taxableSales",
  r.zero_rated_sales::float8 AS "zeroRatedSales",
  r.exempt_sales::float8 AS "exemptSales",
  r.taxable_purchases::float8 AS "taxablePurchases",
  r.zero_rated_purchases::float8 AS "zeroRatedPurchases",
  r.exempt_purchases::float8 AS "exemptPurchases",
  r.gl_output_vat::float8 AS "glOutputVat",
  r.gl_input_vat::float8 AS "glInputVat",
  r.filed_at AS "filedAt",
  r.filed_on_ad AS "filedOnAD",
  r.filed_by AS "filedBy",
  r.acknowledgement_no AS "acknowledgementNo",
  r.note
FROM vat_returns r
WHERE r.period_key = $1
LIMIT 1`;

/** The most recent filed return before this period, with its carry-forward (even zero). */
export const VAT_CARRY_FORWARD_SQL = `SELECT
  r.period_key AS "periodKey",
  r.credit_carried_forward::float8 AS "credit"
FROM vat_returns r
WHERE r.status = 'FILED'
  AND r.period_key < $1
ORDER BY r.period_key DESC
LIMIT 1`;

/**
 * `customer_records` stores no PAN, so the sales side reports an empty PAN
 * instead of inventing one. The supplier side joins its master row, which does
 * carry `pan_vat_number`.
 */
export const VAT_SALES_INVOICE_ROWS_SQL = `SELECT
  'SALES_INVOICE'::text AS kind,
  si.invoice_number AS "docNumber",
  si.invoice_date_ad AS "docDateAD",
  si.invoice_date_bs AS "docDateBS",
  si.customer_name AS "partyName",
  ''::text AS "partyPan",
  si.taxable_amount::float8 AS "taxable",
  si.vat_amount::float8 AS "vat",
  si.non_taxable_amount::float8 AS "nonTaxable",
  si.grand_total::float8 AS "total",
  si.branch_id AS "branchId"
FROM sales_invoices si
WHERE si.status = 'POSTED'
  AND si.invoice_date_ad BETWEEN $1::date AND $2::date
  AND ($3::varchar IS NULL OR si.branch_id = $3)`;

export const VAT_SALES_RETURN_ROWS_SQL = `SELECT
  'SALES_RETURN'::text AS kind,
  sr.return_number AS "docNumber",
  sr.return_date_ad AS "docDateAD",
  sr.return_date_bs AS "docDateBS",
  sr.customer_name AS "partyName",
  ''::text AS "partyPan",
  sr.taxable_amount::float8 AS "taxable",
  sr.vat_amount::float8 AS "vat",
  sr.non_taxable_amount::float8 AS "nonTaxable",
  sr.grand_total::float8 AS "total",
  sr.branch_id AS "branchId"
FROM sales_returns sr
WHERE sr.status = 'POSTED'
  AND sr.return_date_ad BETWEEN $1::date AND $2::date
  AND ($3::varchar IS NULL OR sr.branch_id = $3)`;

export const VAT_PURCHASE_INVOICE_ROWS_SQL = `SELECT
  'PURCHASE_INVOICE'::text AS kind,
  pi.invoice_number AS "docNumber",
  pi.invoice_date_ad AS "docDateAD",
  pi.invoice_date_bs AS "docDateBS",
  pi.supplier_name AS "partyName",
  COALESCE(s.pan_vat_number, '') AS "partyPan",
  pi.taxable_amount::float8 AS "taxable",
  pi.vat_amount::float8 AS "vat",
  pi.non_taxable_amount::float8 AS "nonTaxable",
  pi.grand_total::float8 AS "total",
  pi.branch_id AS "branchId"
FROM purchase_invoices pi
LEFT JOIN suppliers s ON s.id = pi.supplier_id
WHERE pi.status = 'POSTED'
  AND pi.invoice_date_ad BETWEEN $1::date AND $2::date
  AND ($3::varchar IS NULL OR pi.branch_id = $3)`;

export const VAT_PURCHASE_RETURN_ROWS_SQL = `SELECT
  'PURCHASE_RETURN'::text AS kind,
  pr.return_number AS "docNumber",
  pr.return_date_ad AS "docDateAD",
  pr.return_date_bs AS "docDateBS",
  pr.supplier_name AS "partyName",
  COALESCE(s.pan_vat_number, '') AS "partyPan",
  pr.taxable_amount::float8 AS "taxable",
  pr.vat_amount::float8 AS "vat",
  pr.non_taxable_amount::float8 AS "nonTaxable",
  pr.grand_total::float8 AS "total",
  pr.branch_id AS "branchId"
FROM purchase_returns pr
LEFT JOIN suppliers s ON s.id = pr.supplier_id
WHERE pr.status = 'POSTED'
  AND pr.return_date_ad BETWEEN $1::date AND $2::date
  AND ($3::varchar IS NULL OR pr.branch_id = $3)`;

/**
 * The period's net movement on the two VAT control accounts, as
 * `credit - debit` per posting role. Callers flip the sign for the debit-normal
 * input account, so the pair can be compared on the return's own convention
 * (positive = tax collected/claimable in the period).
 */
export const VAT_GL_MOVEMENT_SQL = `SELECT
  a.posting_role AS "postingRole",
  a.code,
  COALESCE(SUM(l.credit - l.debit), 0)::float8 AS "netCredit"
FROM gl_journal_lines l
JOIN gl_journals j
  ON j.id = l.journal_id
 AND j.journal_date_ad = l.journal_date_ad
JOIN gl_accounts a ON a.id = l.account_id
WHERE j.status = 'POSTED'
  AND l.journal_date_ad BETWEEN $1::date AND $2::date
  AND a.posting_role IN ('TAX_INPUT', 'TAX_OUTPUT')
  AND ($3::varchar IS NULL OR l.branch_id = $3)
GROUP BY a.posting_role, a.code
ORDER BY a.posting_role`;

export const VAT_RETURN_INSERT_SQL = `INSERT INTO vat_returns (
  id, return_number, fiscal_year_id, period_id, period_key, status,
  output_vat, input_vat, credit_brought_forward, net_payable, credit_carried_forward,
  taxable_sales, zero_rated_sales, exempt_sales,
  taxable_purchases, zero_rated_purchases, exempt_purchases,
  gl_output_vat, gl_input_vat,
  filed_at, filed_on_ad, filed_by, acknowledgement_no, note, created_by
) VALUES (
  $1, $2, $3, $4, $5, 'FILED',
  $6, $7, $8, $9, $10,
  $11, $12, $13,
  $14, $15, $16,
  $17, $18,
  CURRENT_TIMESTAMP, $19, $20, $21, $22, $23
)
RETURNING id`;

/** Unfiling removes the snapshot; the audit log keeps the whole story. */
export const VAT_RETURN_DELETE_SQL = `DELETE FROM vat_returns
WHERE period_key = $1 AND status = 'FILED'
RETURNING id, return_number AS "returnNumber"`;
