-- 0113 - make demo fixed asset costs traceable for depreciation.
--
-- The verification seed created two demo fixed assets per branch but posted
-- their cost inside the branch's generic opening journal. Depreciation posting
-- requires the asset's own journal (`gl_journals.source_id = fixed_assets.id`),
-- so this migration splits those opening amounts into one opening journal per
-- demo asset. It only touches demo rows created by `seed:verify`; if a row
-- already has an asset-linked journal it is left alone, which makes a rerun a
-- no-op. The original branch journal keeps its remaining cash, prepaid and
-- capital lines, so the trial balance and balance sheet totals do not change.

DO $$
DECLARE
  v_fixed_account_id text;
  v_equity_account_id text;
  v_branch text;
  v_open record;
  v_asset record;
  v_total numeric;
  v_fixed_line_id text;
  v_equity_line_id text;
  v_journal_id text;
  v_journal_no text;
BEGIN
  SELECT id INTO v_fixed_account_id FROM gl_accounts WHERE code = '1000' LIMIT 1;
  SELECT id INTO v_equity_account_id FROM gl_accounts WHERE code = '3010' LIMIT 1;
  IF v_fixed_account_id IS NULL OR v_equity_account_id IS NULL THEN
    RETURN;
  END IF;

  PERFORM set_config('inventory.allow_ledger_purge', 'on', true);

  FOR v_branch IN
    SELECT DISTINCT a.branch_id
      FROM fixed_assets a
     WHERE a.is_demo
       AND a.created_by = 'seed:verify'
       AND a.acquisition_cost > 0
       AND NOT EXISTS (
         SELECT 1 FROM gl_journals j
          WHERE j.source_id = a.id AND j.status = 'POSTED'
       )
     ORDER BY a.branch_id
  LOOP
    SELECT j.id, j.journal_date_ad, j.journal_date_bs, j.fiscal_year_id, j.period_id
      INTO v_open
      FROM gl_journals j
     WHERE j.branch_id = v_branch
       AND j.source_type = 'OPENING'
       AND j.source_id IS NULL
       AND j.status = 'POSTED'
       AND j.memo LIKE 'Opening balance%'
       AND EXISTS (
         SELECT 1 FROM gl_journal_lines l
           JOIN gl_accounts ga ON ga.id = l.account_id
          WHERE l.journal_id = j.id
            AND l.journal_date_ad = j.journal_date_ad
            AND ga.code = '1000'
            AND l.debit > 0
       )
     ORDER BY j.journal_date_ad, j.id
     LIMIT 1;
    IF NOT FOUND THEN
      CONTINUE;
    END IF;

    SELECT l.id INTO v_fixed_line_id
      FROM gl_journal_lines l
      JOIN gl_accounts ga ON ga.id = l.account_id
     WHERE l.journal_id = v_open.id
       AND l.journal_date_ad = v_open.journal_date_ad
       AND ga.code = '1000'
       AND l.debit > 0
     ORDER BY l.line_no
     LIMIT 1;
    SELECT l.id INTO v_equity_line_id
      FROM gl_journal_lines l
      JOIN gl_accounts ga ON ga.id = l.account_id
     WHERE l.journal_id = v_open.id
       AND l.journal_date_ad = v_open.journal_date_ad
       AND ga.code = '3010'
       AND l.credit > 0
     ORDER BY l.line_no
     LIMIT 1;
    IF v_fixed_line_id IS NULL OR v_equity_line_id IS NULL THEN
      CONTINUE;
    END IF;

    v_total := 0;
    FOR v_asset IN
      SELECT a.id, a.tag_number, a.name, a.branch_id, a.acquisition_cost
        FROM fixed_assets a
       WHERE a.branch_id = v_branch
         AND a.is_demo
         AND a.created_by = 'seed:verify'
         AND a.acquisition_cost > 0
         AND NOT EXISTS (
           SELECT 1 FROM gl_journals j
            WHERE j.source_id = a.id AND j.status = 'POSTED'
         )
       ORDER BY a.tag_number, a.id
    LOOP
      v_journal_id := 'glj-open-' || left(v_asset.id, 40);
      v_journal_no := left('JV-OPEN-' || v_asset.tag_number, 50);
      IF EXISTS (SELECT 1 FROM gl_journals WHERE id = v_journal_id AND journal_date_ad = v_open.journal_date_ad)
         OR EXISTS (SELECT 1 FROM gl_journals WHERE journal_no = v_journal_no AND journal_date_ad = v_open.journal_date_ad)
      THEN
        CONTINUE;
      END IF;

      -- The gl_journals trigger inserts the journal registry row.
      INSERT INTO gl_journals (
        id, journal_no, journal_date_ad, journal_date_bs, fiscal_year_id, period_id, branch_id,
        source_type, source_id, memo, status, posted_by, is_demo
      ) VALUES (
        v_journal_id, v_journal_no, v_open.journal_date_ad, v_open.journal_date_bs,
        v_open.fiscal_year_id, v_open.period_id, v_asset.branch_id,
        'OPENING', v_asset.id,
        'Opening fixed asset - ' || v_asset.tag_number || ' ' || v_asset.name,
        'POSTED', 'migration:0113', TRUE
      );
      INSERT INTO gl_journal_lines (
        id, journal_id, journal_date_ad, journal_date_bs, line_no, account_id, branch_id, debit, credit, memo
      ) VALUES (
        'gll-open-' || left(v_asset.id, 34) || '-1',
        v_journal_id, v_open.journal_date_ad, v_open.journal_date_bs, 1, v_fixed_account_id,
        v_asset.branch_id, v_asset.acquisition_cost, 0, v_asset.name
      ), (
        'gll-open-' || left(v_asset.id, 34) || '-2',
        v_journal_id, v_open.journal_date_ad, v_open.journal_date_bs, 2, v_equity_account_id,
        v_asset.branch_id, 0, v_asset.acquisition_cost, 'Capital introduced'
      );
      v_total := v_total + v_asset.acquisition_cost;
    END LOOP;

    IF v_total > 0 THEN
      UPDATE gl_journal_lines
         SET debit = debit - v_total
       WHERE id = v_fixed_line_id
         AND journal_date_ad = v_open.journal_date_ad
         AND debit > v_total;
      DELETE FROM gl_journal_lines
       WHERE id = v_fixed_line_id
         AND journal_date_ad = v_open.journal_date_ad
         AND debit <= v_total;
      UPDATE gl_journal_lines
         SET credit = credit - v_total
       WHERE id = v_equity_line_id
         AND journal_date_ad = v_open.journal_date_ad
         AND credit >= v_total;
    END IF;
  END LOOP;
END $$;
