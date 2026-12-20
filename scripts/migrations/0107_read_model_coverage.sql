-- 0107 — read-model coverage for statement reporting.
--
-- The closed-year snapshot is immutable, but a manual purge or partial restore
-- could leave a subset of its rows; a queued accounting model write means the
-- maintained period table is behind the ledger until it is replayed. This
-- migration adds the sealed snapshot row count that the close and rebuild keep
-- in step with the snapshot rows, so the statement resolver can reject a
-- partial snapshot and fall back to the ledger.
--
-- Mirrored in scripts/schema.sql (the fresh-install baseline) so both paths
-- build the same column and rebuild function.
ALTER TABLE fiscal_years ADD COLUMN IF NOT EXISTS snapshot_row_count INTEGER;

-- Backfill existing snapshots once. After this, only the close and the rebuild
-- function update the seal, so a later partial delete stops matching it.
UPDATE fiscal_years fy
   SET snapshot_row_count = b.n
  FROM (
    SELECT fiscal_year_id, COUNT(*)::int AS n
      FROM fiscal_year_balances
     GROUP BY fiscal_year_id
  ) b
 WHERE fy.id = b.fiscal_year_id;

CREATE OR REPLACE FUNCTION rebuild_fiscal_year_balances(p_fiscal_year_id VARCHAR) RETURNS BIGINT AS $$
DECLARE
    v_start DATE;
    v_end DATE;
    v_count BIGINT;
BEGIN
    SELECT start_date_ad, end_date_ad INTO v_start, v_end
      FROM fiscal_years WHERE id = p_fiscal_year_id;
    IF NOT FOUND THEN
        RAISE EXCEPTION 'fiscal year % does not exist', p_fiscal_year_id
            USING ERRCODE = 'no_data_found';
    END IF;

    PERFORM set_config('inventory.allow_ledger_purge', 'on', true);
    DELETE FROM fiscal_year_balances WHERE fiscal_year_id = p_fiscal_year_id;

    INSERT INTO fiscal_year_balances (
        fiscal_year_id, branch_id, account_id, account_code, account_name, account_type,
        opening_balance, period_debit, period_credit,
        pre_close_debit, pre_close_credit, pre_close_balance,
        close_debit, close_credit, post_close_balance
    )
    WITH opening AS (
        SELECT l.branch_id,
               l.account_id,
               SUM(l.debit)::numeric(16, 2) AS debit,
               SUM(l.credit)::numeric(16, 2) AS credit
          FROM gl_journal_lines l
          JOIN gl_journals j ON j.id = l.journal_id
         WHERE j.status = 'POSTED'
           AND j.journal_date_ad < v_start
         GROUP BY l.branch_id, l.account_id
    ), pre AS (
        SELECT l.branch_id,
               l.account_id,
               SUM(l.debit)::numeric(16, 2) AS debit,
               SUM(l.credit)::numeric(16, 2) AS credit
          FROM gl_journal_lines l
          JOIN gl_journals j ON j.id = l.journal_id
         WHERE j.status = 'POSTED'
           AND j.journal_date_ad <= v_end
           AND NOT (j.source_type = 'YEAR_END_CLOSE' AND j.source_id = p_fiscal_year_id)
         GROUP BY l.branch_id, l.account_id
    ), closing AS (
        SELECT l.branch_id,
               l.account_id,
               SUM(l.debit)::numeric(16, 2) AS debit,
               SUM(l.credit)::numeric(16, 2) AS credit
          FROM gl_journal_lines l
          JOIN gl_journals j ON j.id = l.journal_id
         WHERE j.status = 'POSTED'
           AND j.source_type = 'YEAR_END_CLOSE'
           AND j.source_id = p_fiscal_year_id
         GROUP BY l.branch_id, l.account_id
    ), keys AS (
        SELECT branch_id, account_id FROM opening
        UNION
        SELECT branch_id, account_id FROM pre
        UNION
        SELECT branch_id, account_id FROM closing
    )
    SELECT p_fiscal_year_id,
           k.branch_id,
           k.account_id,
           a.code,
           a.name,
           g.account_type,
           round(COALESCE(op.debit, 0) - COALESCE(op.credit, 0), 2),
           round(
               COALESCE(pre.debit, 0) - COALESCE(op.debit, 0) + COALESCE(closing.debit, 0),
               2
           ),
           round(
               COALESCE(pre.credit, 0) - COALESCE(op.credit, 0) + COALESCE(closing.credit, 0),
               2
           ),
           COALESCE(pre.debit, 0),
           COALESCE(pre.credit, 0),
           round(COALESCE(pre.debit, 0) - COALESCE(pre.credit, 0), 2),
           COALESCE(closing.debit, 0),
           COALESCE(closing.credit, 0),
           round(
               COALESCE(pre.debit, 0) - COALESCE(pre.credit, 0)
               + COALESCE(closing.debit, 0) - COALESCE(closing.credit, 0),
               2
           )
      FROM keys k
      LEFT JOIN opening op ON op.branch_id = k.branch_id AND op.account_id = k.account_id
      LEFT JOIN pre ON pre.branch_id = k.branch_id AND pre.account_id = k.account_id
      LEFT JOIN closing ON closing.branch_id = k.branch_id AND closing.account_id = k.account_id
      JOIN gl_accounts a ON a.id = k.account_id
      JOIN gl_account_groups g ON g.id = a.group_id;
    GET DIAGNOSTICS v_count = ROW_COUNT;
    UPDATE fiscal_years
       SET snapshot_row_count = v_count
     WHERE id = p_fiscal_year_id;
    RETURN v_count;
END;
$$ LANGUAGE plpgsql;
