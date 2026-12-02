/**
 * Day Book read model.
 *
 * A day book answers one question the module registers cannot: "what was
 * entered on this day, across every module?". It is a read-only union of the
 * document tables, not a second set of figures — each row is the document's own
 * number, date, party and total, so a row can be checked against the register
 * that owns it.
 *
 * What it includes:
 *   - sales invoices and credit notes (sales returns), except CANCELLED ones
 *   - purchase bills and debit notes (purchase returns), except CANCELLED ones
 *   - posted general-ledger vouchers (journal, cash/bank, contra)
 *
 * What it excludes, deliberately: stock operations (they carry quantity, not a
 * document value, and live in the Stock Movement Ledger). Drafts are listed
 * with their status so a pending return is visible on the day it was entered;
 * cancelled documents never reach the books and never reach this list.
 *
 * The amount is the document total as stored. A credit/debit note is shown as a
 * positive amount with its kind, because the day book is a listing, not a
 * balance: netting the kinds would hide the documents a reviewer came to see.
 *
 * Each document also carries the ledger lines it posted, with the account and
 * its subledger party, so the screen can print the day the way the office's
 * cash/bank book does: one voucher number, then the ledger names under it.
 * A document that has not posted (a draft return) has no lines.
 */
export type DayBookKind =
  | 'SALES_INVOICE'
  | 'SALES_RETURN'
  | 'PURCHASE_INVOICE'
  | 'PURCHASE_RETURN'
  | 'JOURNAL';

export const DAY_BOOK_KINDS: DayBookKind[] = [
  'SALES_INVOICE',
  'SALES_RETURN',
  'PURCHASE_INVOICE',
  'PURCHASE_RETURN',
  'JOURNAL',
];

export interface DayBookQuery {
  /** Inclusive AD bounds; both are required by the controller. */
  fromDateAD: string;
  toDateAD: string;
  /** Omitted for a company-level read. */
  branchId?: string;
  /** Omitted for every kind. */
  kind?: DayBookKind;
}

/** One posted ledger line of a day-book document. */
export interface DayBookLine {
  lineNo: number;
  accountCode: string;
  accountName: string;
  subledgerType: string | null;
  /** The party (customer, supplier, bank, branch…) the line was booked against. */
  subledgerName: string | null;
  debit: number;
  credit: number;
}

export interface DayBookRow {
  dateAD: string;
  dateBS: string | null;
  kind: DayBookKind;
  documentNo: string;
  party: string | null;
  branchId: string | null;
  branchName: string | null;
  amount: number;
  status: string;
  sourceId: string;
  lines: DayBookLine[];
}

/**
 * One documents scan of each document table. `$4` filters the union after it is
 * built so the kind filter cannot change the per-table branch predicates.
 */
const DOCUMENTS_CTE = `
WITH documents AS (
  SELECT
    si.invoice_date_ad AS date_ad,
    si.invoice_date_bs AS date_bs,
    'SALES_INVOICE'::text AS kind,
    si.invoice_number AS document_no,
    NULLIF(si.customer_name, '') AS party,
    si.branch_id,
    b.name AS branch_name,
    si.grand_total AS amount,
    si.status,
    si.id AS source_id
  FROM sales_invoices si
  LEFT JOIN branches b ON b.id = si.branch_id
  WHERE si.status <> 'CANCELLED'
    AND si.invoice_date_ad BETWEEN $1::date AND $2::date
    AND ($3::varchar IS NULL OR si.branch_id = $3::varchar)

  UNION ALL

  SELECT
    pi.invoice_date_ad,
    pi.invoice_date_bs,
    'PURCHASE_INVOICE'::text,
    pi.invoice_number,
    NULLIF(pi.supplier_name, ''),
    pi.branch_id,
    b.name,
    pi.grand_total,
    'POSTED'::text,
    pi.id
  FROM purchase_invoices pi
  LEFT JOIN branches b ON b.id = pi.branch_id
  WHERE pi.invoice_date_ad BETWEEN $1::date AND $2::date
    AND ($3::varchar IS NULL OR pi.branch_id = $3::varchar)

  UNION ALL

  SELECT
    sr.return_date_ad,
    sr.return_date_bs,
    'SALES_RETURN'::text,
    sr.return_number,
    NULLIF(sr.customer_name, ''),
    sr.branch_id,
    b.name,
    sr.grand_total,
    sr.status,
    sr.id
  FROM sales_returns sr
  LEFT JOIN branches b ON b.id = sr.branch_id
  WHERE sr.status <> 'CANCELLED'
    AND sr.return_date_ad BETWEEN $1::date AND $2::date
    AND ($3::varchar IS NULL OR sr.branch_id = $3::varchar)

  UNION ALL

  SELECT
    pr.return_date_ad,
    pr.return_date_bs,
    'PURCHASE_RETURN'::text,
    pr.return_number,
    NULLIF(pr.supplier_name, ''),
    pr.branch_id,
    b.name,
    pr.grand_total,
    pr.status,
    pr.id
  FROM purchase_returns pr
  LEFT JOIN branches b ON b.id = pr.branch_id
  WHERE pr.return_date_ad BETWEEN $1::date AND $2::date
    AND ($3::varchar IS NULL OR pr.branch_id = $3::varchar)

  UNION ALL

  SELECT
    j.journal_date_ad,
    j.journal_date_bs,
    'JOURNAL'::text,
    j.journal_no,
    COALESCE(NULLIF(j.memo, ''), j.voucher_type),
    j.branch_id,
    b.name,
    COALESCE(SUM(l.debit), 0),
    j.status,
    j.id
  FROM gl_journals j
  LEFT JOIN gl_journal_lines l
    ON l.journal_id = j.id AND l.journal_date_ad = j.journal_date_ad
  LEFT JOIN branches b ON b.id = j.branch_id
  WHERE j.status = 'POSTED'
    AND j.journal_date_ad BETWEEN $1::date AND $2::date
    AND ($3::varchar IS NULL OR j.branch_id = $3::varchar)
  GROUP BY j.id, j.journal_date_ad, j.journal_date_bs, j.journal_no, j.memo,
           j.voucher_type, j.branch_id, b.name, j.status
)`;

export const DAY_BOOK_SQL = `${DOCUMENTS_CTE}
SELECT
  date_ad::text AS "dateAD",
  date_bs AS "dateBS",
  kind AS "kind",
  document_no AS "documentNo",
  party AS "party",
  branch_id AS "branchId",
  branch_name AS "branchName",
  amount::float8 AS "amount",
  status AS "status",
  source_id AS "sourceId"
FROM documents
WHERE ($4::varchar IS NULL OR kind = $4::varchar)
ORDER BY date_ad DESC, document_no DESC
LIMIT 2000
`;

/**
 * The ledger lines of exactly the documents the list returned.
 *
 * A document reaches its journal through `gl_journals` — the voucher by id, an
 * invoice or return by its source id — so nothing is guessed from dates or
 * amounts. The subledger party is read from the line's own entry, which is what
 * makes "CASHA/C · Bhupal Thapa" printable instead of just the control account.
 */
export const DAY_BOOK_LINES_SQL = `${DOCUMENTS_CTE},
scoped AS (
  SELECT kind, source_id, date_ad
  FROM documents
  WHERE ($4::varchar IS NULL OR kind = $4::varchar)
  ORDER BY date_ad DESC, document_no DESC
  LIMIT 2000
),
linked AS (
  SELECT s.kind, s.source_id, s.date_ad, j.id AS journal_id, j.journal_date_ad
  FROM scoped s
  JOIN gl_journals j
    ON j.journal_date_ad = s.date_ad
   AND (
     (s.kind = 'JOURNAL' AND j.id = s.source_id)
     OR (s.kind <> 'JOURNAL' AND j.source_id = s.source_id AND j.source_type = s.kind)
   )
)
SELECT
  l.kind AS "kind",
  l.source_id AS "sourceId",
  ln.line_no AS "lineNo",
  a.code AS "accountCode",
  a.name AS "accountName",
  a.subledger_type AS "subledgerType",
  sl.party_name AS "subledgerName",
  ln.debit::float8 AS "debit",
  ln.credit::float8 AS "credit"
FROM linked l
JOIN gl_journal_lines ln
  ON ln.journal_id = l.journal_id AND ln.journal_date_ad = l.journal_date_ad
JOIN gl_accounts a ON a.id = ln.account_id
LEFT JOIN gl_subledger_entries sl
  ON sl.journal_line_id = ln.id AND sl.entry_date_ad = ln.journal_date_ad
ORDER BY l.date_ad DESC, l.source_id, ln.line_no ASC
`;
