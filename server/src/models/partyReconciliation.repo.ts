/**
 * Party reconciliation read/write SQL.
 *
 * A session is a snapshot: the lines are copied from the posted subledger when
 * the session starts, so a later posting cannot silently change what was
 * compared. The snapshot joins the journal for its number, memo and status, and
 * the document tables for the invoice/bill number behind the entry.
 */
export type PartyReconciliationType = 'CUSTOMER' | 'SUPPLIER';

export const PARTY_RECONCILIATION_TYPES: PartyReconciliationType[] = ['CUSTOMER', 'SUPPLIER'];

export interface SnapshotRow {
  entryId: string;
  dateAD: string;
  entryDateBS: string;
  journalNo: string;
  particulars: string;
  debit: number;
  credit: number;
}

/**
 * Every posted subledger entry for one party in the period. The subledger is
 * the same source the party ledger and the aging report read, so the snapshot
 * cannot disagree with the statement the operator already trusts.
 */
export const PARTY_RECONCILIATION_SNAPSHOT_SQL = `
SELECT
  s.id AS "entryId",
  s.entry_date_ad::text AS "dateAD",
  s.entry_date_bs AS "entryDateBS",
  j.journal_no AS "journalNo",
  COALESCE(NULLIF(TRIM(j.memo), ''), COALESCE(si.invoice_number, pi.invoice_number), j.journal_no) AS "particulars",
  s.debit::float8 AS "debit",
  s.credit::float8 AS "credit"
FROM gl_subledger_entries s
JOIN gl_journals j
  ON j.id = s.journal_id AND j.journal_date_ad = s.entry_date_ad
LEFT JOIN sales_invoices si
  ON j.source_type LIKE 'SALES_INVOICE%' AND si.id = j.source_id
LEFT JOIN purchase_invoices pi
  ON j.source_type LIKE 'PURCHASE_INVOICE%' AND pi.id = j.source_id
WHERE s.subledger_type = $1
  AND s.party_id = $2
  AND j.status = 'POSTED'
  AND s.entry_date_ad BETWEEN $3::date AND $4::date
  AND ($5::varchar IS NULL OR s.branch_id = $5::varchar)
ORDER BY s.entry_date_ad ASC, j.journal_no ASC, s.id ASC
`;

export const PARTY_RECONCILIATION_SESSION_INSERT_SQL = `INSERT INTO party_reconciliation_sessions
   (id, party_type, party_id, party_name, branch_id, from_date_ad, from_date_bs,
    to_date_ad, to_date_bs, statement_closing_balance, notes, created_by)
 VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12)`;

export const PARTY_RECONCILIATION_LINE_INSERT_SQL = `INSERT INTO party_reconciliation_lines
   (id, session_id, sort_order, entry_date_ad, entry_date_bs, reference, particulars, debit, credit)
 VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9)`;

const SESSION_COLUMNS = `
  s.id,
  s.party_type AS "partyType",
  s.party_id AS "partyId",
  s.party_name AS "partyName",
  s.branch_id AS "branchId",
  s.from_date_ad::text AS "from",
  s.from_date_bs AS "fromBS",
  s.to_date_ad::text AS "to",
  s.to_date_bs AS "toBS",
  s.statement_closing_balance::float8 AS "statementClosingBalance",
  s.notes,
  s.status,
  s.created_by AS "createdBy",
  s.created_at AS "createdAt",
  s.locked_at AS "lockedAt",
  s.locked_by AS "lockedBy",
  COALESCE(SUM(l.debit - l.credit), 0)::float8 AS "ledgerBalance",
  COUNT(l.id)::int AS "lineCount",
  COUNT(l.id) FILTER (WHERE l.matched)::int AS "matchedCount"
`;

export const PARTY_RECONCILIATION_LIST_SQL = `
SELECT ${SESSION_COLUMNS}
FROM party_reconciliation_sessions s
LEFT JOIN party_reconciliation_lines l ON l.session_id = s.id
WHERE ($1::varchar IS NULL OR s.branch_id = $1::varchar)
  AND ($2::varchar IS NULL OR s.party_type = $2::varchar)
  AND ($3::varchar IS NULL OR s.party_id = $3::varchar)
GROUP BY s.id
ORDER BY s.created_at DESC
LIMIT 200
`;

export const PARTY_RECONCILIATION_GET_SQL = `
SELECT ${SESSION_COLUMNS}
FROM party_reconciliation_sessions s
LEFT JOIN party_reconciliation_lines l ON l.session_id = s.id
WHERE s.id = $1
  AND ($2::varchar IS NULL OR s.branch_id = $2::varchar)
GROUP BY s.id
`;

export const PARTY_RECONCILIATION_LINES_SQL = `
SELECT
  id,
  sort_order AS "sortOrder",
  entry_date_ad::text AS "entryDateAD",
  entry_date_bs AS "entryDateBS",
  reference,
  particulars,
  debit::float8 AS "debit",
  credit::float8 AS "credit",
  matched,
  note
FROM party_reconciliation_lines
WHERE session_id = $1
ORDER BY sort_order ASC, entry_date_ad ASC, id ASC
`;

export const PARTY_RECONCILIATION_LINE_UPDATE_SQL = `UPDATE party_reconciliation_lines
   SET matched = $3, note = COALESCE($4, note)
 WHERE id = $1 AND session_id = $2`;

export const PARTY_RECONCILIATION_LOCK_SQL = `UPDATE party_reconciliation_sessions
   SET status = 'LOCKED', locked_at = CURRENT_TIMESTAMP, locked_by = $2
 WHERE id = $1 AND status = 'OPEN'`;

/** Branch-scoped status read: a branch user cannot open another branch's session. */
export const PARTY_RECONCILIATION_STATUS_SQL = `SELECT status
  FROM party_reconciliation_sessions
 WHERE id = $1
   AND ($2::varchar IS NULL OR branch_id = $2::varchar)`;
