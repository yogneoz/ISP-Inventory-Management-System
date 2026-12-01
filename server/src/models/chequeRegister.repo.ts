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
 *   MANUAL   a cheque the office wrote down by hand (cheque_instruments). It has
 *            no voucher and no invoice behind it by design. It is UNCLEARED
 *            until an operator records the bank advice, or PENDING while its
 *            cheque date is still in the future.
 *
 * Direction follows the voucher type for a voucher (a receipt is money received,
 * a payment is money issued) and the stored direction for a manual instrument.
 */
export type ChequeStatus = 'CLEARED' | 'UNCLEARED' | 'PENDING';
export type ChequeDirection = 'RECEIVED' | 'ISSUED' | 'VOUCHER';
export type ChequeSource = 'VOUCHER' | 'MANUAL';

export const CHEQUE_STATUSES: ChequeStatus[] = ['CLEARED', 'UNCLEARED', 'PENDING'];
/** What a manual instrument may be stored as; PENDING is derived, never stored. */
export const CHEQUE_INSTRUMENT_STATUSES: Array<'UNCLEARED' | 'CLEARED'> = ['UNCLEARED', 'CLEARED'];
export const CHEQUE_DIRECTIONS: Array<'ISSUED' | 'RECEIVED'> = ['ISSUED', 'RECEIVED'];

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
  bankName: string | null;
  branchId: string;
  branchName: string | null;
  amount: number;
  memo: string | null;
  status: ChequeStatus;
  /** Days since the cheque date; negative for a post-dated instrument. */
  ageDays: number;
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
    ) AS cleared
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
    c.party AS party,
    (c.status = 'CLEARED') AS cleared
  FROM cheque_instruments c
  JOIN branches b ON b.id = c.branch_id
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
  bank_name AS "bankName",
  branch_id AS "branchId",
  branch_name AS "branchName",
  amount::float8 AS "amount",
  memo AS "memo",
  status AS "status",
  age_days::int AS "ageDays"
FROM flagged
WHERE ($4::varchar IS NULL OR status = $4::varchar)
ORDER BY cheque_date_ad ASC, cheque_no ASC
LIMIT 2000
`;

export const CHEQUE_INSTRUMENT_INSERT_SQL = `
INSERT INTO cheque_instruments
  (id, branch_id, cheque_no, cheque_date_ad, cheque_date_bs, direction, party,
   bank_name, amount, memo, created_by)
VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11)
RETURNING id, status, cheque_date_bs AS "chequeDateBS"
`;

export const CHEQUE_INSTRUMENT_EXISTS_SQL = `
SELECT id FROM cheque_instruments WHERE branch_id = $1 AND cheque_no = $2
`;

export const CHEQUE_INSTRUMENT_BY_ID_SQL = `
SELECT id, branch_id AS "branchId", status, cheque_no AS "chequeNo"
FROM cheque_instruments
WHERE id = $1
`;

export const CHEQUE_INSTRUMENT_STATUS_SQL = `
UPDATE cheque_instruments
   SET status = $2,
       updated_at = CURRENT_TIMESTAMP
 WHERE id = $1
RETURNING id, status
`;
