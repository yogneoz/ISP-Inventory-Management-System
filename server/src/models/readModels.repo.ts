/**
 * Read-model SQL (SCALE-3): the pre-aggregated stock position and the
 * closed-year snapshot.
 *
 * All SQL for the read models lives here, like every other repository, so the
 * `check:no-inline-sql` gate and the `check:branch-predicates` gate can see it.
 * The maintenance functions themselves are in `scripts/migrations/0041_read_models.sql`;
 * these constants are the read/queries and command entry points.
 */

/**
 * The shell/stock-on-hand read: one branch's positions, newest valuation last.
 * `branch_id` is the caller's scope, never a client-supplied value.
 */
export const BRANCH_STOCK_BALANCES_SQL = `SELECT
  product_id AS "productId",
  quantity,
  value::numeric AS value,
  source_txn_id AS "sourceTxnId",
  source_timestamp AS "sourceTimestamp",
  updated_at AS "updatedAt"
FROM branch_stock_balances
WHERE branch_id = $1
ORDER BY product_id ASC
LIMIT $2`;

/** One branch's total stock value — the badge number, no product scan. */
export const BRANCH_STOCK_VALUE_SQL = `SELECT
  COALESCE(SUM(value), 0)::numeric AS value,
  COALESCE(SUM(quantity), 0)::bigint AS quantity,
  COUNT(*)::int AS "productCount"
FROM branch_stock_balances
WHERE branch_id = $1`;

/** Pending read-model work: the observable "is the queue stuck?" number. */
export const READ_MODEL_PENDING_COUNT_SQL = `SELECT
  COUNT(*)::int AS pending,
  MIN(created_at) AS "oldestCreatedAt",
  MAX(attempts)::int AS "maxAttempts"
FROM read_model_outbox
WHERE applied_at IS NULL`;

/** The oldest pending rows, so a stuck queue names what it is stuck on. */
export const READ_MODEL_PENDING_LIST_SQL = `SELECT
  id,
  model,
  key_json AS key,
  attempts,
  last_error AS "lastError",
  created_at AS "createdAt"
FROM read_model_outbox
WHERE applied_at IS NULL
ORDER BY id ASC
LIMIT $1`;

/** Replay queued work. Returns applied/failed/remaining in one round trip. */
export const READ_MODEL_FLUSH_SQL = `SELECT applied, failed, remaining
FROM flush_read_model_outbox($1)`;

/** Recompute the stock position from the ledger (truncate + latest row per key). */
export const STOCK_BALANCE_REBUILD_SQL = `SELECT rebuild_branch_stock_balances() AS rows`;

/** Recompute one closed year's snapshot from the ledger. */
export const FISCAL_YEAR_BALANCES_REBUILD_SQL = `SELECT rebuild_fiscal_year_balances($1) AS rows`;

/** Queue a read-model write that could not be applied inline. */
export const READ_MODEL_ENQUEUE_SQL = `SELECT enqueue_read_model_write($1, $2::jsonb, $3::jsonb, $4) AS id`;

/**
 * Period balances for one branch: opening, turnover and closing per account and
 * period, maintained from `gl_journal_lines`. Signed, debit-positive — the same
 * convention as `ACCOUNT_BALANCE_ROWS_SQL`. `$2` narrows to a fiscal year and
 * `$3` to one account; both NULL reads the branch's whole history.
 *
 * Deliberately no LIMIT: the row set is the chart of accounts × periods, which
 * the caller narrows with `$2`/`$3`, and a silent truncation would drop accounts
 * from a trial balance without saying so.
 */
export const GL_PERIOD_BALANCES_SQL = `SELECT
  account_id AS "accountId",
  period_id AS "periodId",
  period_key AS "periodKey",
  fiscal_year_id AS "fiscalYearId",
  period_start_ad AS "periodStartAd",
  opening_balance::numeric AS "openingBalance",
  period_debit::numeric AS "periodDebit",
  period_credit::numeric AS "periodCredit",
  closing_balance::numeric AS "closingBalance",
  updated_at AS "updatedAt"
FROM gl_period_balances
WHERE branch_id = $1
  AND ($2::varchar IS NULL OR fiscal_year_id = $2::varchar)
  AND ($3::varchar IS NULL OR account_id = $3::varchar)
  ORDER BY account_id ASC, period_start_ad ASC, period_id ASC`;

/**
 * Resolve the read path for one statement request in a single round trip:
 * the fiscal-year bounds, the effective opening date, and whether the
 * closed-year snapshot or the period model can serve the window.
 *
 * `$1` is the closing date, `$2` the explicit opening date (NULL when the
 * caller wants the fiscal-year default or a balance-sheet as-of read), and
 * `$3` is TRUE for the balance-sheet shape (`from = NULL`).
 *
 * Both model paths stay off while an accounting read-model write is queued:
 * a queued row means the maintained table is behind the ledger for at least one
 * key, so the raw ledger is the only safe read until the row is replayed.
 *
 * A closed-year snapshot is eligible only when its sealed row count matches the
 * rows actually present and is non-zero; a partial snapshot falls back to the
 * ledger. The period model is eligible only when every period through `to` is
 * a contiguous run from the earliest period with no overlaps or gaps, `to` is
 * the last period's end, `from` is a period start (for a window), and no posted
 * journal is dated before the first period.
 */
export const STATEMENT_READ_PATH_SQL = `WITH fy AS (
  SELECT id, start_date_ad, end_date_ad, is_closed, snapshot_row_count
  FROM fiscal_years
  WHERE $1::date BETWEEN start_date_ad AND end_date_ad
  ORDER BY start_date_ad DESC
  LIMIT 1
  FOR SHARE
), dirty AS (
  SELECT EXISTS (
    SELECT 1
    FROM read_model_outbox
    WHERE applied_at IS NULL
      AND model IN ('gl_period_balances', 'fiscal_year_balances')
  ) AS models_dirty
), effective AS (
  SELECT
    $1::date AS to_date,
    $2::date AS explicit_from,
    $3::boolean AS from_inception,
    CASE
      WHEN $3::boolean THEN NULL
      WHEN $2::date IS NOT NULL THEN $2::date
      ELSE (SELECT start_date_ad FROM fy)
    END AS from_date
), period_history AS (
  SELECT
    COUNT(*)::int AS period_count,
    MIN(start_date_ad) AS first_start,
    MAX(end_date_ad) AS last_end,
    SUM((end_date_ad - start_date_ad) + 1)::int AS covered_days,
    COALESCE(BOOL_AND(prev_end IS NULL OR prev_end + 1 = start_date_ad), FALSE) AS contiguous
  FROM (
    SELECT
      p.start_date_ad,
      p.end_date_ad,
      LAG(p.end_date_ad) OVER (ORDER BY p.start_date_ad, p.id) AS prev_end
    FROM gl_periods p
    CROSS JOIN effective e
    WHERE p.end_date_ad <= e.to_date
  ) ordered
), boundaries AS (
  SELECT
    EXISTS (
      SELECT 1
      FROM gl_periods p
      CROSS JOIN effective e
      WHERE p.start_date_ad <= e.to_date
        AND p.end_date_ad > e.to_date
    ) AS crosses_end,
    EXISTS (
      SELECT 1
      FROM gl_periods p
      CROSS JOIN effective e
      WHERE e.from_date IS NOT NULL
        AND p.start_date_ad = e.from_date
        AND p.end_date_ad <= e.to_date
    ) AS from_on_period_start,
    EXISTS (
      SELECT 1
      FROM gl_journals j
      WHERE j.status = 'POSTED'
        AND j.journal_date_ad < (SELECT MIN(start_date_ad) FROM gl_periods)
    ) AS early_posted
), period_ok AS (
  SELECT
    (e.from_date IS NULL OR b.from_on_period_start) AS boundary_ok,
    h.period_count > 0
      AND h.last_end = e.to_date
      AND h.contiguous
      AND h.covered_days = (e.to_date - h.first_start) + 1
      AS run_ok
  FROM effective e
  CROSS JOIN period_history h
  CROSS JOIN boundaries b
)
SELECT
  (SELECT id FROM fy) AS "fiscalYearId",
  (SELECT start_date_ad::text FROM fy) AS "startDateAD",
  CASE
    WHEN d.models_dirty THEN NULL
    WHEN fy.id IS NULL THEN NULL
    WHEN fy.is_closed IS NOT TRUE THEN NULL
    WHEN fy.end_date_ad <> e.to_date THEN NULL
    WHEN NOT e.from_inception
      AND (e.from_date IS NULL OR fy.start_date_ad <> e.from_date)
      THEN NULL
    WHEN fy.snapshot_row_count IS NULL OR fy.snapshot_row_count <= 0 THEN NULL
    WHEN fy.snapshot_row_count <> (
      SELECT COUNT(*)::int
      FROM fiscal_year_balances b
      WHERE b.fiscal_year_id = fy.id
    ) THEN NULL
    ELSE fy.id
  END AS "snapshotFiscalYearId",
  CASE
    WHEN d.models_dirty THEN FALSE
    WHEN NOT p.run_ok OR NOT p.boundary_ok THEN FALSE
    WHEN b.crosses_end OR b.early_posted THEN FALSE
    ELSE TRUE
  END AS "periodBalances"
FROM effective e
CROSS JOIN dirty d
CROSS JOIN boundaries b
CROSS JOIN period_ok p
LEFT JOIN fy ON TRUE`;

/**
 * The trial balance's account rows, read from `gl_period_balances` instead of
 * scanning `gl_journal_lines`. The columns, the join to the chart and the
 * debit-positive sign convention are `ACCOUNT_BALANCE_ROWS_SQL`'s, so every
 * statement builder consumes it unchanged: `$1` is the opening date (NULL means
 * "from inception", the balance-sheet shape), `$2` the closing date and `$3`
 * the caller's branch scope (NULL rolls every branch up).
 *
 * Opening is the sum of every period ending before `$1` (zero when `$1` is
 * NULL); turnover is the sum of the periods inside the window. The two sides
 * cannot drift apart in rounding: ledger amounts are `NUMERIC(14, 2)` and the
 * model's are `NUMERIC(16, 2)`, so summing per-period cents and summing the
 * lines both land on exact cents.
 */
export const PERIOD_BALANCE_ACCOUNT_ROWS_SQL = `WITH covered AS (
  SELECT m.account_id, m.period_debit, m.period_credit, p.end_date_ad
  FROM gl_period_balances m
  JOIN gl_periods p ON p.id = m.period_id
  WHERE ($3::varchar IS NULL OR m.branch_id = $3::varchar)
    AND p.end_date_ad <= $2::date
), balances AS (
  SELECT account_id,
    COALESCE(SUM(CASE WHEN $1::date IS NOT NULL AND end_date_ad < $1::date
      THEN period_debit - period_credit ELSE 0 END), 0) AS opening_balance,
    COALESCE(SUM(CASE WHEN $1::date IS NULL OR end_date_ad >= $1::date
      THEN period_debit ELSE 0 END), 0) AS period_debit,
    COALESCE(SUM(CASE WHEN $1::date IS NULL OR end_date_ad >= $1::date
      THEN period_credit ELSE 0 END), 0) AS period_credit
  FROM covered
  GROUP BY account_id
)
SELECT a.id AS "accountId",
  a.code,
  a.name,
  a.is_active AS "isActive",
  a.subledger_type AS "subledgerType",
  a.posting_role AS "postingRole",
  a.account_kind AS "accountKind",
  g.id AS "groupId",
  g.parent_id AS "parentGroupId",
  g.code AS "groupCode",
  g.name AS "groupName",
  g.account_type AS "accountType",
  g.statement_group AS "statementGroup",
  g.normal_balance AS "normalBalance",
  g.sort_order AS "groupSortOrder",
  COALESCE(b.opening_balance, 0)::numeric AS "openingBalance",
  COALESCE(b.period_debit, 0)::numeric AS "periodDebit",
  COALESCE(b.period_credit, 0)::numeric AS "periodCredit"
FROM gl_accounts a
JOIN gl_account_groups g ON g.id = a.group_id
LEFT JOIN balances b ON b.account_id = a.id
ORDER BY g.sort_order ASC, a.code ASC`;

/**
 * Period balances grouped by branch for the branch comparison. Same semantics
 * as PERIOD_BALANCE_ACCOUNT_ROWS_SQL, but `$3` is the requested branch list and
 * each row carries its branch so one query serves every branch column.
 */
export const PERIOD_BALANCE_ACCOUNT_ROWS_BY_BRANCH_SQL = `WITH covered AS (
  SELECT m.branch_id, m.account_id, m.period_debit, m.period_credit, p.end_date_ad
  FROM gl_period_balances m
  JOIN gl_periods p ON p.id = m.period_id
  WHERE m.branch_id = ANY($3::varchar[])
    AND p.end_date_ad <= $2::date
), balances AS (
  SELECT branch_id, account_id,
    COALESCE(SUM(CASE WHEN $1::date IS NOT NULL AND end_date_ad < $1::date
      THEN period_debit - period_credit ELSE 0 END), 0) AS opening_balance,
    COALESCE(SUM(CASE WHEN $1::date IS NULL OR end_date_ad >= $1::date
      THEN period_debit ELSE 0 END), 0) AS period_debit,
    COALESCE(SUM(CASE WHEN $1::date IS NULL OR end_date_ad >= $1::date
      THEN period_credit ELSE 0 END), 0) AS period_credit
  FROM covered
  GROUP BY branch_id, account_id
)
SELECT b.branch_id AS "branchId",
  a.id AS "accountId",
  a.code,
  a.name,
  a.is_active AS "isActive",
  a.subledger_type AS "subledgerType",
  a.posting_role AS "postingRole",
  a.account_kind AS "accountKind",
  g.id AS "groupId",
  g.parent_id AS "parentGroupId",
  g.code AS "groupCode",
  g.name AS "groupName",
  g.account_type AS "accountType",
  g.statement_group AS "statementGroup",
  g.normal_balance AS "normalBalance",
  g.sort_order AS "groupSortOrder",
  COALESCE(b.opening_balance, 0)::numeric AS "openingBalance",
  COALESCE(b.period_debit, 0)::numeric AS "periodDebit",
  COALESCE(b.period_credit, 0)::numeric AS "periodCredit"
FROM balances b
JOIN gl_accounts a ON a.id = b.account_id
JOIN gl_account_groups g ON g.id = a.group_id
ORDER BY g.sort_order ASC, a.code ASC, b.branch_id ASC`;

/**
 * Party balances for one branch: the AR/AP aging read. `$2` is the subledger
 * type, `$3` one party and `$4` one period; NULL means every value at that
 * position. Never a client-supplied branch — the caller passes its session scope.
 * No LIMIT, for the same reason as `GL_PERIOD_BALANCES_SQL`.
 *
 * Rows are sparse per period: a party with no activity in a period has no row
 * for it, and its balance is carried by its latest earlier row. An "as at
 * period" read therefore joins each party's latest row at or before the period
 * rather than filtering to the period alone.
 */
export const GL_PARTY_PERIOD_BALANCES_SQL = `SELECT
  account_id AS "accountId",
  subledger_type AS "subledgerType",
  party_id AS "partyId",
  period_id AS "periodId",
  period_key AS "periodKey",
  fiscal_year_id AS "fiscalYearId",
  period_start_ad AS "periodStartAd",
  opening_balance::numeric AS "openingBalance",
  period_debit::numeric AS "periodDebit",
  period_credit::numeric AS "periodCredit",
  closing_balance::numeric AS "closingBalance",
  updated_at AS "updatedAt"
FROM gl_party_period_balances
WHERE branch_id = $1
  AND ($2::varchar IS NULL OR subledger_type = $2::varchar)
  AND ($3::varchar IS NULL OR party_id = $3::varchar)
  AND ($4::varchar IS NULL OR period_key = $4::varchar)
  ORDER BY subledger_type ASC, party_id ASC, account_id ASC, period_start_ad ASC, period_id ASC`;

/** Accounting read-model work waiting in the durable outbox. */
export const ACCOUNTING_READ_MODEL_PENDING_COUNT_SQL = `SELECT
  COUNT(*)::int AS pending
FROM read_model_outbox
WHERE applied_at IS NULL
  AND model IN ('gl_period_balances', 'fiscal_year_balances')`;

/** Closed years whose snapshot should be reconciled against the ledger. */
export const RECONCILE_FISCAL_YEAR_IDS_SQL = `SELECT fy.id
FROM fiscal_years fy
WHERE fy.is_closed = TRUE
   OR EXISTS (
     SELECT 1
     FROM fiscal_year_balances b
     WHERE b.fiscal_year_id = fy.id
   )
ORDER BY fy.id`;

/**
 * Compare every maintained period balance with the row function that defines
 * it from the ledger. Read-only: no table is changed.
 */
export const GL_PERIOD_BALANCES_RECONCILE_SQL = `WITH expected AS (
  SELECT branch_id, account_id, period_id, fiscal_year_id, period_key,
         period_start_ad, opening_balance, period_debit, period_credit,
         closing_balance, updated_at
  FROM gl_period_balance_rows(NULL, NULL)
), actual AS (
  SELECT branch_id, account_id, period_id, fiscal_year_id, period_key,
         period_start_ad, opening_balance, period_debit, period_credit,
         closing_balance, updated_at
  FROM gl_period_balances
)
SELECT
  COUNT(*) FILTER (WHERE a.branch_id IS NULL)::int AS "missingRows",
  COUNT(*) FILTER (WHERE e.branch_id IS NULL)::int AS "extraRows",
  COUNT(*) FILTER (
    WHERE a.branch_id IS NOT NULL
      AND e.branch_id IS NOT NULL
      AND (
        a.fiscal_year_id, a.period_key, a.period_start_ad,
        a.opening_balance, a.period_debit, a.period_credit,
        a.closing_balance, a.updated_at
      ) IS DISTINCT FROM (
        e.fiscal_year_id, e.period_key, e.period_start_ad,
        e.opening_balance, e.period_debit, e.period_credit,
        e.closing_balance, e.updated_at
      )
  )::int AS "changedRows",
  COUNT(*)::int AS "comparedRows"
FROM actual a
FULL OUTER JOIN expected e
  ON e.branch_id = a.branch_id
 AND e.account_id = a.account_id
 AND e.period_id = a.period_id`;

/**
 * Compare one closed year's stored snapshot with the same definition the close
 * and rebuild use, computed from the ledger. Read-only: no table is changed.
 */
export const FISCAL_YEAR_BALANCES_RECONCILE_SQL = `WITH fy AS (
  SELECT start_date_ad, end_date_ad
  FROM fiscal_years
  WHERE id = $1::varchar
), opening AS (
  SELECT l.branch_id, l.account_id,
         SUM(l.debit)::numeric(16, 2) AS debit,
         SUM(l.credit)::numeric(16, 2) AS credit
  FROM gl_journal_lines l
  JOIN gl_journals j ON j.id = l.journal_id
  CROSS JOIN fy
  WHERE j.status = 'POSTED'
    AND j.journal_date_ad < fy.start_date_ad
  GROUP BY l.branch_id, l.account_id
), pre AS (
  SELECT l.branch_id, l.account_id,
         SUM(l.debit)::numeric(16, 2) AS debit,
         SUM(l.credit)::numeric(16, 2) AS credit
  FROM gl_journal_lines l
  JOIN gl_journals j ON j.id = l.journal_id
  CROSS JOIN fy
  WHERE j.status = 'POSTED'
    AND j.journal_date_ad <= fy.end_date_ad
    AND NOT (j.source_type = 'YEAR_END_CLOSE' AND j.source_id = $1::varchar)
  GROUP BY l.branch_id, l.account_id
), closing AS (
  SELECT l.branch_id, l.account_id,
         SUM(l.debit)::numeric(16, 2) AS debit,
         SUM(l.credit)::numeric(16, 2) AS credit
  FROM gl_journal_lines l
  JOIN gl_journals j ON j.id = l.journal_id
  WHERE j.status = 'POSTED'
    AND j.source_type = 'YEAR_END_CLOSE'
    AND j.source_id = $1::varchar
  GROUP BY l.branch_id, l.account_id
), keys AS (
  SELECT branch_id, account_id FROM opening
  UNION
  SELECT branch_id, account_id FROM pre
  UNION
  SELECT branch_id, account_id FROM closing
), expected AS (
  SELECT k.branch_id,
         k.account_id,
         a.code AS account_code,
         a.name AS account_name,
         g.account_type,
         round(COALESCE(op.debit, 0) - COALESCE(op.credit, 0), 2)::numeric(16, 2) AS opening_balance,
         round(
           COALESCE(pre.debit, 0) - COALESCE(op.debit, 0) + COALESCE(closing.debit, 0),
           2
         )::numeric(16, 2) AS period_debit,
         round(
           COALESCE(pre.credit, 0) - COALESCE(op.credit, 0) + COALESCE(closing.credit, 0),
           2
         )::numeric(16, 2) AS period_credit,
         COALESCE(pre.debit, 0)::numeric(16, 2) AS pre_close_debit,
         COALESCE(pre.credit, 0)::numeric(16, 2) AS pre_close_credit,
         round(COALESCE(pre.debit, 0) - COALESCE(pre.credit, 0), 2)::numeric(16, 2) AS pre_close_balance,
         COALESCE(closing.debit, 0)::numeric(16, 2) AS close_debit,
         COALESCE(closing.credit, 0)::numeric(16, 2) AS close_credit,
         round(
           COALESCE(pre.debit, 0) - COALESCE(pre.credit, 0)
           + COALESCE(closing.debit, 0) - COALESCE(closing.credit, 0),
           2
         )::numeric(16, 2) AS post_close_balance
  FROM keys k
  LEFT JOIN opening op ON op.branch_id = k.branch_id AND op.account_id = k.account_id
  LEFT JOIN pre ON pre.branch_id = k.branch_id AND pre.account_id = k.account_id
  LEFT JOIN closing ON closing.branch_id = k.branch_id AND closing.account_id = k.account_id
  JOIN gl_accounts a ON a.id = k.account_id
  JOIN gl_account_groups g ON g.id = a.group_id
), actual AS (
  SELECT branch_id, account_id, account_code, account_name, account_type,
         opening_balance, period_debit, period_credit,
         pre_close_debit, pre_close_credit, pre_close_balance,
         close_debit, close_credit, post_close_balance
  FROM fiscal_year_balances
  WHERE fiscal_year_id = $1::varchar
)
SELECT
  COUNT(*) FILTER (WHERE a.branch_id IS NULL)::int AS "missingRows",
  COUNT(*) FILTER (WHERE e.branch_id IS NULL)::int AS "extraRows",
  COUNT(*) FILTER (
    WHERE a.branch_id IS NOT NULL
      AND e.branch_id IS NOT NULL
      AND (
        a.account_code, a.account_name, a.account_type,
        a.opening_balance, a.period_debit, a.period_credit,
        a.pre_close_debit, a.pre_close_credit, a.pre_close_balance,
        a.close_debit, a.close_credit, a.post_close_balance
      ) IS DISTINCT FROM (
        e.account_code, e.account_name, e.account_type,
        e.opening_balance, e.period_debit, e.period_credit,
        e.pre_close_debit, e.pre_close_credit, e.pre_close_balance,
        e.close_debit, e.close_credit, e.post_close_balance
      )
  )::int AS "changedRows",
  COUNT(*)::int AS "comparedRows"
FROM actual a
FULL OUTER JOIN expected e
  ON e.branch_id = a.branch_id
 AND e.account_id = a.account_id`;

/** Recompute every period balance from the ledger (branch × account × period). */
export const GL_PERIOD_BALANCES_REBUILD_SQL = `SELECT rebuild_gl_period_balances() AS rows`;

/** Recompute every party balance from the subledger (account × party × period). */
export const GL_PARTY_PERIOD_BALANCES_REBUILD_SQL = `SELECT rebuild_gl_party_period_balances() AS rows`;
