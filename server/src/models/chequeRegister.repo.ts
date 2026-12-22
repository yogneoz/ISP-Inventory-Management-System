/**
 * Cheque register read model.
 *
 * Two sources, one register:
 *
 *   VOUCHER  a posted journal header that carries a cheque number. Its lifecycle
 *            is derived from evidence the ledger already holds — a matched bank
 *            statement line is CLEARED, a cheque date in the future is PENDING,
 *            anything else is UNCLEARED — so the register cannot drift from the
 *            vouchers it lists.
 *   MANUAL   a cheque the office recorded as a document (cheque_instruments):
 *            captured by hand, or captured from the credit sale / credit purchase
 *            it arrived with. It is UNCLEARED until the operator records the bank
 *            advice, PENDING while its cheque date is still in the future, and
 *            CANCELLED when the settlement turned out to be cash instead.
 *
 * A manual cheque is deliberately NOT a posting. A credit sale or purchase does
 * not touch the ledger when the paper changes hands; the money moves only when
 * the operator posts the cleared cheque, which writes the journal and links it
 * back through `posted_journal_id`.
 *
 * Direction follows the voucher type for a voucher (a receipt is money received,
 * a payment is money issued) and the stored direction for a manual instrument.
 */
export type ChequeStatus = 'CLEARED' | 'UNCLEARED' | 'PENDING' | 'CANCELLED';
export type ChequeDirection = 'RECEIVED' | 'ISSUED' | 'VOUCHER';
export type ChequeSource = 'VOUCHER' | 'MANUAL';
export type ChequeInstrumentStoredStatus = 'UNCLEARED' | 'CLEARED' | 'CANCELLED';
export type ChequeSourceDocType = 'SALES_INVOICE' | 'PURCHASE_INVOICE';

export const CHEQUE_STATUSES: ChequeStatus[] = ['CLEARED', 'UNCLEARED', 'PENDING', 'CANCELLED'];
/** What a manual instrument may be stored as; PENDING is derived, never stored. */
export const CHEQUE_INSTRUMENT_STATUSES: ChequeInstrumentStoredStatus[] = [
  'UNCLEARED',
  'CLEARED',
  'CANCELLED',
];
export const CHEQUE_DIRECTIONS: Array<'ISSUED' | 'RECEIVED'> = ['ISSUED', 'RECEIVED'];
export const CHEQUE_SOURCE_DOC_TYPES: ChequeSourceDocType[] = ['SALES_INVOICE', 'PURCHASE_INVOICE'];

export interface ChequeQuery {
  fromDateAD: string;
  toDateAD: string;
  branchId?: string;
  status?: ChequeStatus;
}

export interface ChequeRow {
  /** Journal id for a voucher cheque, instrument id for a manual one. */
  journalId: string;
  source: ChequeSource;
  instrumentId: string | null;
  journalNo: string;
  voucherType: string;
  direction: ChequeDirection;
  chequeNo: string;
  chequeDateAD: string;
  chequeDateBS: string | null;
  journalDateAD: string;
  party: string | null;
  partyId: string | null;
  bankName: string | null;
  branchId: string;
  branchName: string | null;
  amount: number;
  memo: string | null;
  status: ChequeStatus;
  /** Days since the cheque date; negative for a post-dated instrument. */
  ageDays: number;
  /** The day the bank cleared it, as recorded by the operator. */
  clearedOn: string | null;
  cancelledOn: string | null;
  cancelReason: string | null;
  sourceDocType: ChequeSourceDocType | null;
  sourceDocId: string | null;
  sourceDocNo: string | null;
  /** The journal that settled the invoice when the cleared cheque was posted. */
  postedJournalId: string | null;
  postedJournalNo: string | null;
  postedJournalDateAD: string | null;
  settlementAccountId: string | null;
}

/**
 * `$4` filters the derived status after it is computed, so the status rule is
 * written once. Statement matches are looked up by journal id, which covers a
 * voucher whose money line is the one the reconciliation matched.
 */
export const CHEQUE_REGISTER_SQL = `
WITH voucher_cheques AS (
  SELECT
    j.id AS source_id,
    'VOUCHER'::text AS source,
    NULL::text AS instrument_id,
    j.journal_no,
    j.voucher_type,
    CASE j.voucher_type
      WHEN 'CASH_RECEIPT' THEN 'RECEIVED'
      WHEN 'BANK_RECEIPT' THEN 'RECEIVED'
      WHEN 'CASH_PAYMENT' THEN 'ISSUED'
      WHEN 'BANK_PAYMENT' THEN 'ISSUED'
      ELSE 'VOUCHER'
    END AS direction,
    j.cheque_no,
    COALESCE(j.cheque_date_ad, j.journal_date_ad) AS cheque_date_ad,
    j.cheque_date_bs,
    j.journal_date_ad,
    j.branch_id,
    b.name AS branch_name,
    j.memo,
    COALESCE(SUM(l.debit), 0) AS amount,
    NULL::text AS bank_name,
    NULL::varchar AS party_id,
    (
      SELECT s.party_name
      FROM gl_subledger_entries s
      WHERE s.journal_id = j.id AND NULLIF(TRIM(s.party_name), '') IS NOT NULL
      LIMIT 1
    ) AS party,
    EXISTS (
      SELECT 1
      FROM bank_statement_lines bsl
      JOIN gl_journal_line_registry r ON r.id = bsl.matched_journal_line_id
      WHERE r.journal_id = j.id
    ) AS cleared,
    'UNCLEARED'::text AS stored_status,
    NULL::date AS cleared_on,
    NULL::date AS cancelled_on,
    NULL::text AS cancel_reason,
    NULL::varchar AS source_doc_type,
    NULL::varchar AS source_doc_id,
    NULL::varchar AS source_doc_no,
    NULL::varchar AS posted_journal_id,
    NULL::text AS posted_journal_no,
    NULL::date AS posted_journal_date_ad,
    NULL::varchar AS settlement_account_id
  FROM gl_journals j
  JOIN branches b ON b.id = j.branch_id
  LEFT JOIN gl_journal_lines l
    ON l.journal_id = j.id AND l.journal_date_ad = j.journal_date_ad
  WHERE j.status = 'POSTED'
    AND NULLIF(TRIM(j.cheque_no), '') IS NOT NULL
    AND COALESCE(j.cheque_date_ad, j.journal_date_ad) BETWEEN $1::date AND $2::date
    AND ($3::varchar IS NULL OR j.branch_id = $3::varchar)
  GROUP BY j.id, j.journal_date_ad, j.journal_no, j.voucher_type, j.cheque_no,
           j.cheque_date_ad, j.cheque_date_bs, j.branch_id, b.name, j.memo
),
manual_cheques AS (
  SELECT
    c.id AS source_id,
    'MANUAL'::text AS source,
    c.id AS instrument_id,
    ''::text AS journal_no,
    'MANUAL'::text AS voucher_type,
    c.direction,
    c.cheque_no,
    c.cheque_date_ad,
    c.cheque_date_bs,
    c.cheque_date_ad AS journal_date_ad,
    c.branch_id,
    b.name AS branch_name,
    c.memo,
    c.amount,
    c.bank_name,
    c.party_id,
    c.party AS party,
    (c.status = 'CLEARED') AS cleared,
    c.status AS stored_status,
    c.cleared_on,
    c.cancelled_on,
    c.cancel_reason,
    c.source_doc_type::varchar AS source_doc_type,
    c.source_doc_id::varchar AS source_doc_id,
    c.source_doc_no::varchar AS source_doc_no,
    c.posted_journal_id::varchar AS posted_journal_id,
    pj.journal_no AS posted_journal_no,
    pj.journal_date_ad AS posted_journal_date_ad,
    c.settlement_account_id::varchar AS settlement_account_id
  FROM cheque_instruments c
  JOIN branches b ON b.id = c.branch_id
  LEFT JOIN gl_journals pj ON pj.id = c.posted_journal_id
  WHERE c.cheque_date_ad BETWEEN $1::date AND $2::date
    AND ($3::varchar IS NULL OR c.branch_id = $3::varchar)
),
combined AS (
  SELECT * FROM voucher_cheques
  UNION ALL
  SELECT * FROM manual_cheques
),
flagged AS (
  SELECT
    combined.*,
    CASE
      WHEN stored_status = 'CANCELLED' THEN 'CANCELLED'
      WHEN cleared THEN 'CLEARED'
      WHEN cheque_date_ad > CURRENT_DATE THEN 'PENDING'
      ELSE 'UNCLEARED'
    END AS status,
    (CURRENT_DATE - cheque_date_ad) AS age_days
  FROM combined
)
SELECT
  source_id AS "journalId",
  source AS "source",
  instrument_id AS "instrumentId",
  journal_no AS "journalNo",
  voucher_type AS "voucherType",
  direction AS "direction",
  cheque_no AS "chequeNo",
  cheque_date_ad::text AS "chequeDateAD",
  cheque_date_bs AS "chequeDateBS",
  journal_date_ad::text AS "journalDateAD",
  party AS "party",
  party_id AS "partyId",
  bank_name AS "bankName",
  branch_id AS "branchId",
  branch_name AS "branchName",
  amount::float8 AS "amount",
  memo AS "memo",
  status AS "status",
  age_days::int AS "ageDays",
  cleared_on::text AS "clearedOn",
  cancelled_on::text AS "cancelledOn",
  cancel_reason AS "cancelReason",
  source_doc_type AS "sourceDocType",
  source_doc_id AS "sourceDocId",
  source_doc_no AS "sourceDocNo",
  posted_journal_id AS "postedJournalId",
  posted_journal_no AS "postedJournalNo",
  posted_journal_date_ad::text AS "postedJournalDateAD",
  settlement_account_id AS "settlementAccountId"
FROM flagged
WHERE ($4::varchar IS NULL OR status = $4::varchar)
ORDER BY cheque_date_ad ASC, cheque_no ASC
LIMIT 2000
`;

export const CHEQUE_INSTRUMENT_INSERT_SQL = `
INSERT INTO cheque_instruments
  (id, branch_id, cheque_no, cheque_date_ad, cheque_date_bs, direction, party,
   bank_name, amount, memo, created_by, source_doc_type, source_doc_id, source_doc_no, party_id)
VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13, $14, $15)
RETURNING id, status, cheque_date_bs AS "chequeDateBS"
`;

export const CHEQUE_INSTRUMENT_EXISTS_SQL = `
SELECT id FROM cheque_instruments WHERE branch_id = $1 AND cheque_no = $2
`;

export const CHEQUE_INSTRUMENT_BY_ID_SQL = `
SELECT id,
       branch_id AS "branchId",
       cheque_no AS "chequeNo",
       cheque_date_ad::text AS "chequeDateAD",
       cheque_date_bs AS "chequeDateBS",
       direction,
       party,
       party_id AS "partyId",
       bank_name AS "bankName",
       amount::float8 AS "amount",
       status,
       memo,
       cleared_on::text AS "clearedOn",
       cancelled_on::text AS "cancelledOn",
       cancel_reason AS "cancelReason",
       source_doc_type AS "sourceDocType",
       source_doc_id AS "sourceDocId",
       source_doc_no AS "sourceDocNo",
       posted_journal_id AS "postedJournalId",
       settlement_account_id AS "settlementAccountId"
FROM cheque_instruments
WHERE id = $1
`;

/**
 * A correction writes every editable column, because the controller merges the
 * request onto the stored row first: a partial PATCH cannot leave a field
 * behind, and the BS date always belongs to the AD date it was derived from.
 * The branch is deliberately absent — moving a cheque between branches is a
 * delete and a re-record, not an edit.
 */
export const CHEQUE_INSTRUMENT_UPDATE_SQL = `
UPDATE cheque_instruments
   SET cheque_no = $2,
       cheque_date_ad = $3,
       cheque_date_bs = $4,
       direction = $5,
       party = $6,
       bank_name = $7,
       amount = $8,
       memo = $9,
       status = $10,
       cleared_on = $11,
       party_id = $12,
       updated_at = CURRENT_TIMESTAMP
 WHERE id = $1
RETURNING id, status, cheque_date_bs AS "chequeDateBS"
`;

/** Cancel keeps the instrument on file; a cheque number never leaves the book. */
export const CHEQUE_INSTRUMENT_CANCEL_SQL = `
UPDATE cheque_instruments
   SET status = 'CANCELLED',
       cancel_reason = $2,
       cancelled_on = $3,
       updated_at = CURRENT_TIMESTAMP
 WHERE id = $1
   AND status <> 'CANCELLED'
RETURNING id, status, cancel_reason AS "cancelReason", cancelled_on::text AS "cancelledOn"
`;

/** Link the settlement journal back to the instrument; only ever set once. */
export const CHEQUE_INSTRUMENT_POSTED_SQL = `
UPDATE cheque_instruments
   SET posted_journal_id = $2,
       settlement_account_id = $3,
       updated_at = CURRENT_TIMESTAMP
 WHERE id = $1
   AND posted_journal_id IS NULL
RETURNING id, posted_journal_id AS "postedJournalId"
`;

/** Lock and read the sales invoice a received cheque will settle. */
export const CHEQUE_SALES_INVOICE_FOR_SETTLE_SQL = `
SELECT id, branch_id AS "branchId", customer_id AS "partyId",
       customer_name AS "partyName", grand_total::float8 AS "grandTotal",
       COALESCE(amount_paid, 0)::float8 AS "amountPaid",
       payment_status AS "paymentStatus", status
  FROM sales_invoices
 WHERE id = $1 AND branch_id = $2
 LIMIT 1
 FOR UPDATE
`;

/** Lock and read the purchase invoice an issued cheque will settle. */
export const CHEQUE_PURCHASE_INVOICE_FOR_SETTLE_SQL = `
SELECT id, branch_id AS "branchId", supplier_id AS "partyId",
       supplier_name AS "partyName", grand_total::float8 AS "grandTotal",
       COALESCE(amount_paid, 0)::float8 AS "amountPaid",
       payment_status AS "paymentStatus", status
  FROM purchase_invoices
 WHERE id = $1 AND branch_id = $2
 LIMIT 1
 FOR UPDATE
`;

/** Resolve a party id from an exact, unique customer/supplier name match. */
export const CHEQUE_PARTY_BY_NAME_SQL = `
SELECT id AS "partyId"
  FROM (
    SELECT id, customer_name AS name, created_at
      FROM customer_records
     WHERE $3 = 'CUSTOMER' AND branch_id = $2
    UNION ALL
    SELECT id, name, created_at
      FROM suppliers
     WHERE $3 = 'SUPPLIER'
  ) matches
 WHERE LOWER(TRIM(name)) = LOWER(TRIM($1))
 ORDER BY created_at ASC
 LIMIT 2
`;

/** The credit invoice a received cheque settles, once the cheque has cleared. */
export const SETTLE_SALES_INVOICE_SQL = `
UPDATE sales_invoices
   SET amount_paid = COALESCE(amount_paid, 0) + $2::numeric,
       payment_status = CASE
         WHEN COALESCE(amount_paid, 0) + $2::numeric >= grand_total THEN 'PAID'
         ELSE 'PARTIAL'
       END,
       payment_method = 'CHEQUE',
       updated_at = CURRENT_TIMESTAMP
 WHERE id = $1 AND branch_id = $3
RETURNING id, amount_paid::float8 AS "amountPaid", payment_status AS "paymentStatus"
`;

/** The credit bill an issued cheque settles, once the cheque has cleared. */
export const SETTLE_PURCHASE_INVOICE_SQL = `
UPDATE purchase_invoices
   SET amount_paid = COALESCE(amount_paid, 0) + $2::numeric,
       payment_status = CASE
         WHEN COALESCE(amount_paid, 0) + $2::numeric >= grand_total THEN 'PAID'
         ELSE 'PARTIAL'
       END,
       payment_method = 'CHEQUE',
       updated_at = CURRENT_TIMESTAMP
 WHERE id = $1 AND branch_id = $3
RETURNING id, amount_paid::float8 AS "amountPaid", payment_status AS "paymentStatus"
`;

export const CHEQUE_INSTRUMENT_DELETE_SQL = `
DELETE FROM cheque_instruments WHERE id = $1 RETURNING id
`;
