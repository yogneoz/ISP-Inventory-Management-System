/**
 * Cheque register read model.
 *
 * Cheque number and cheque date already live on the posted voucher header; what
 * the books never stored is the instrument's lifecycle. This model derives it
 * from evidence the ledger already holds, so the register cannot drift from the
 * vouchers it lists:
 *
 *   CLEARED    a bank statement line has been matched to one of the voucher's
 *              journal lines (the bank reconciliation workspace made the match)
 *   PENDING    the cheque date is still in the future (post-dated)
 *   UNCLEARED  dated today or earlier and no statement line has matched it
 *
 * Direction follows the voucher type: a cash/bank receipt is money received, a
 * payment is money issued. Any other cheque-bearing voucher is shown as a
 * voucher rather than guessed at.
 */
export type ChequeStatus = 'CLEARED' | 'UNCLEARED' | 'PENDING';
export type ChequeDirection = 'RECEIVED' | 'ISSUED' | 'VOUCHER';

export const CHEQUE_STATUSES: ChequeStatus[] = ['CLEARED', 'UNCLEARED', 'PENDING'];

export interface ChequeQuery {
  fromDateAD: string;
  toDateAD: string;
  branchId?: string;
  status?: ChequeStatus;
}

export interface ChequeRow {
  journalId: string;
  journalNo: string;
  voucherType: string;
  direction: ChequeDirection;
  chequeNo: string;
  chequeDateAD: string;
  chequeDateBS: string | null;
  journalDateAD: string;
  party: string | null;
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
WITH cheques AS (
  SELECT
    j.id AS journal_id,
    j.journal_no,
    j.voucher_type,
    j.cheque_no,
    COALESCE(j.cheque_date_ad, j.journal_date_ad) AS cheque_date_ad,
    j.cheque_date_bs,
    j.journal_date_ad,
    j.branch_id,
    b.name AS branch_name,
    j.memo,
    COALESCE(SUM(l.debit), 0) AS amount,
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
), flagged AS (
  SELECT
    cheques.*,
    CASE
      WHEN cleared THEN 'CLEARED'
      WHEN cheque_date_ad > CURRENT_DATE THEN 'PENDING'
      ELSE 'UNCLEARED'
    END AS status,
    (CURRENT_DATE - cheque_date_ad) AS age_days
  FROM cheques
)
SELECT
  journal_id AS "journalId",
  journal_no AS "journalNo",
  voucher_type AS "voucherType",
  CASE voucher_type
    WHEN 'CASH_RECEIPT' THEN 'RECEIVED'
    WHEN 'BANK_RECEIPT' THEN 'RECEIVED'
    WHEN 'CASH_PAYMENT' THEN 'ISSUED'
    WHEN 'BANK_PAYMENT' THEN 'ISSUED'
    ELSE 'VOUCHER'
  END AS "direction",
  cheque_no AS "chequeNo",
  cheque_date_ad::text AS "chequeDateAD",
  cheque_date_bs AS "chequeDateBS",
  journal_date_ad::text AS "journalDateAD",
  party AS "party",
  branch_id AS "branchId",
  branch_name AS "branchName",
  amount::float8 AS "amount",
  memo AS "memo",
  status AS "status",
  age_days::int AS "ageDays"
FROM flagged
WHERE ($4::varchar IS NULL OR status = $4::varchar)
ORDER BY cheque_date_ad ASC, journal_no ASC
LIMIT 2000
`;
