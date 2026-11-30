-- BAK-2/BAK-3 shared ledger assertions.
-- One row: company-wide totals, per-journal imbalances, deterministic
-- trial-balance checksum and net. The table-count comparison lives in
-- restore_verify.mjs / the drill and uses the same parent-only rule as BAK-1.
--
-- R3 (docs/erp-invariant-review-2026-11-29.md) closes the gap this file used to
-- have: it compared the restore to the BACKUP, so a source that was
-- wrong-but-consistent reproduced its drift exactly and passed. The four
-- trailing columns assert the ERP's own invariants instead:
--
--   control_mismatches  every control account's GL balance vs its subledger
--   period_mismatches   every gl_period_balances row vs its journal lines
--
-- Both are a count plus the first offending code, so a failure names the
-- account or the period rather than only a total. A database with no subledger
-- rows and no period balances reports 0/0, which is why an empty restore passes.
WITH balances AS (
  SELECT account_id, sum(debit - credit)::numeric(16, 2) AS balance
  FROM gl_journal_lines
  GROUP BY account_id
),
bad AS (
  SELECT journal_id
  FROM gl_journal_lines
  GROUP BY journal_id, journal_date_ad
  HAVING sum(debit) <> sum(credit)
),
posted_bad AS (
  SELECT j.id
  FROM gl_journals j
  LEFT JOIN gl_journal_lines l
    ON l.journal_id = j.id AND l.journal_date_ad = j.journal_date_ad
  WHERE j.status = 'POSTED'
  GROUP BY j.id
  HAVING COALESCE(sum(l.debit), 0) <> COALESCE(sum(l.credit), 0)
),
totals AS (
  SELECT COALESCE(sum(debit), 0)::text AS debit,
         COALESCE(sum(credit), 0)::text AS credit
  FROM gl_journal_lines
),
trial AS (
  SELECT md5(string_agg(account_id || ':' || balance::text,
                        '|' ORDER BY account_id COLLATE "C")) AS checksum,
         COALESCE(sum(balance), 0)::text AS net
  FROM balances
),
-- The rule the Control Account Agreement report uses: a POSTED journal's lines
-- on one side, the party subledger on the other, over the whole history.
control_gl AS (
  SELECT l.account_id, sum(l.debit - l.credit)::numeric(16, 2) AS balance
  FROM gl_journal_lines l
  JOIN gl_journals j ON j.id = l.journal_id
  WHERE j.status = 'POSTED'
  GROUP BY l.account_id
),
control_sl AS (
  SELECT account_id, sum(debit - credit)::numeric(16, 2) AS balance
  FROM gl_subledger_entries
  GROUP BY account_id
),
control_bad AS (
  SELECT a.code,
         COALESCE(g.balance, 0)::numeric(16, 2) AS gl_balance,
         COALESCE(s.balance, 0)::numeric(16, 2) AS subledger_balance
  FROM gl_accounts a
  LEFT JOIN control_gl g ON g.account_id = a.id
  LEFT JOIN control_sl s ON s.account_id = a.id
  WHERE a.is_control = TRUE
    AND COALESCE(g.balance, 0) <> COALESCE(s.balance, 0)
),
-- The period model the statements read: a balance row must equal the POSTED
-- lines of its own period, branch and account.
period_lines AS (
  SELECT j.period_id, j.branch_id, l.account_id,
         sum(l.debit)::numeric(16, 2) AS debit,
         sum(l.credit)::numeric(16, 2) AS credit
  FROM gl_journal_lines l
  JOIN gl_journals j ON j.id = l.journal_id
  WHERE j.status = 'POSTED'
  GROUP BY j.period_id, j.branch_id, l.account_id
),
period_bad AS (
  SELECT pb.period_key, pb.branch_id, a.code,
         pb.period_debit::numeric(16, 2) AS balance_debit,
         pb.period_credit::numeric(16, 2) AS balance_credit,
         COALESCE(pl.debit, 0)::numeric(16, 2) AS line_debit,
         COALESCE(pl.credit, 0)::numeric(16, 2) AS line_credit
  FROM gl_period_balances pb
  JOIN gl_accounts a ON a.id = pb.account_id
  LEFT JOIN period_lines pl
    ON pl.period_id = pb.period_id
   AND pl.branch_id = pb.branch_id
   AND pl.account_id = pb.account_id
  WHERE pb.period_debit <> COALESCE(pl.debit, 0)
     OR pb.period_credit <> COALESCE(pl.credit, 0)
)
SELECT totals.debit,
       totals.credit,
       (SELECT count(*)::int FROM bad) AS imbalance_journals,
       (SELECT count(*)::int FROM posted_bad) AS posted_imbalance_journals,
       trial.checksum,
       trial.net,
       (SELECT count(*)::int FROM control_bad) AS control_mismatches,
       (SELECT COALESCE(code || ' gl=' || gl_balance || ' subledger=' || subledger_balance, '')
          FROM control_bad ORDER BY code LIMIT 1) AS control_first_mismatch,
       (SELECT count(*)::int FROM period_bad) AS period_mismatches,
       (SELECT COALESCE(period_key || ' ' || code || ' lines=' || line_debit || '/' || line_credit ||
                        ' balances=' || balance_debit || '/' || balance_credit, '')
          FROM period_bad ORDER BY period_key, code LIMIT 1) AS period_first_mismatch
FROM totals, trial;
