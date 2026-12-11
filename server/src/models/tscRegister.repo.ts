/**
 * SQL for the read-only TSC register.
 *
 * TSC (Telecommunication Service Charge) is an output charge on end-user
 * telecom service. It lives in `tsc_amount` on the two sales documents and never
 * in `vat_amount`, so this report and the VAT return read different columns and
 * cannot report the same rupee twice.
 *
 * Every query is bounded by an AD date range: `sales_invoices` is partitioned by
 * `invoice_date_ad`, and an unbounded aggregate would scan every month.
 *
 * Revenue is split without a per-line join: TSC is exactly 10% of telecom
 * revenue on a document, so `tsc_amount / 0.10` is that document's telecom
 * revenue, and the rest of the net is equipment/other revenue. Both sides are
 * summed per invoice first, which keeps a mixed invoice (a plan plus a router)
 * split correctly.
 */
export const TSC_REGISTER_ROWS_SQL = `
WITH docs AS (
  SELECT
    substr(si.invoice_date_bs, 1, 7) AS bs_month,
    si.branch_id,
    (si.grand_total - si.vat_amount - si.tsc_amount)::float8 AS net_amount,
    si.tsc_amount::float8 AS tsc_amount,
    si.vat_amount::float8 AS vat_amount
  FROM sales_invoices si
  WHERE si.status = 'POSTED'
    AND si.invoice_date_ad BETWEEN $1::date AND $2::date
    AND si.tsc_amount > 0
    AND ($3::varchar IS NULL OR si.branch_id = $3)
    AND ($4::varchar IS NULL OR substr(si.invoice_date_bs, 1, 7) = $4)
  UNION ALL
  SELECT
    substr(sv.invoice_date_bs, 1, 7) AS bs_month,
    sv.branch_id,
    sv.subtotal::float8 AS net_amount,
    sv.tsc_amount::float8 AS tsc_amount,
    sv.tax_amount::float8 AS vat_amount
  FROM service_invoices sv
  WHERE sv.status = 'POSTED'
    AND sv.invoice_date_ad BETWEEN $1::date AND $2::date
    AND sv.tsc_amount > 0
    AND ($3::varchar IS NULL OR sv.branch_id = $3)
    AND ($4::varchar IS NULL OR substr(sv.invoice_date_bs, 1, 7) = $4)
  UNION ALL
  -- A credit note reverses the same cascade, so it reduces telecom revenue and
  -- TSC instead of being added as another sale. Historical rows (tsc_amount 0)
  -- never enter this branch.
  SELECT
    substr(sr.return_date_bs, 1, 7) AS bs_month,
    sr.branch_id,
    -((sr.grand_total - sr.vat_amount - sr.tsc_amount)::float8) AS net_amount,
    -(sr.tsc_amount::float8) AS tsc_amount,
    -(sr.vat_amount::float8) AS vat_amount
  FROM sales_returns sr
  WHERE sr.status = 'POSTED'
    AND sr.return_date_ad BETWEEN $1::date AND $2::date
    AND sr.tsc_amount > 0
    AND ($3::varchar IS NULL OR sr.branch_id = $3)
    AND ($4::varchar IS NULL OR substr(sr.return_date_bs, 1, 7) = $4)
)
SELECT
  bs_month AS "bsMonth",
  branch_id AS "branchId",
  count(*)::int AS documents,
  sum(net_amount)::float8 AS revenue,
  sum(round(tsc_amount / 0.10))::float8 AS "telecomRevenue",
  sum(net_amount - round(tsc_amount / 0.10))::float8 AS "equipmentRevenue",
  sum(tsc_amount)::float8 AS tsc,
  sum(vat_amount)::float8 AS vat
FROM docs
GROUP BY bs_month, branch_id
ORDER BY bs_month, branch_id`;
