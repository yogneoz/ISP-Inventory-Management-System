-- Monthly partition provisioning must not run DDL when the month already exists.
--
-- `ensure_journal_month_partition()` called `ensure_subledger_month_partition()`
-- on every posting, and both that helper and `ensure_log_month_partition()`
-- recreated the child's append-only trigger with `CREATE OR REPLACE TRIGGER`.
-- Even when the child existed, PostgreSQL took ShareRowExclusiveLock on the
-- child for that statement. ShareRowExclusiveLock conflicts with the
-- RowExclusiveLock an INSERT takes, so every journal or audit write serialised
-- against the same month and two transactions holding other row locks could
-- close a deadlock (40P01). The write paths now check the child (and trigger)
-- first and skip DDL when it is already there; the locking is unchanged for a
-- missing month, where the CREATE still runs.
CREATE OR REPLACE FUNCTION ensure_log_month_partition(p_table TEXT, p_ts TIMESTAMPTZ)
RETURNS void AS $$
DECLARE
  v_start DATE := date_trunc('month', COALESCE(p_ts, CURRENT_TIMESTAMP))::date;
  v_end DATE := (date_trunc('month', COALESCE(p_ts, CURRENT_TIMESTAMP)) + INTERVAL '1 month')::date;
  v_name TEXT := p_table || '_' || to_char(COALESCE(p_ts, CURRENT_TIMESTAMP), 'YYYYMM');
BEGIN
  IF p_table NOT IN ('audit_logs', 'transaction_logs') THEN
    RAISE EXCEPTION 'ensure_log_month_partition: % is not a log table this function owns', p_table;
  END IF;
  IF to_regclass(v_name) IS NULL THEN
    EXECUTE format(
      'CREATE TABLE IF NOT EXISTS %I PARTITION OF %I FOR VALUES FROM (%L) TO (%L)',
      v_name, p_table, v_start, v_end
    );
  END IF;
  IF p_table = 'audit_logs' AND NOT EXISTS (
    SELECT 1 FROM pg_trigger
     WHERE tgrelid = to_regclass(v_name)
       AND tgname = v_name || '_append_only'
  ) THEN
    EXECUTE format(
      'CREATE OR REPLACE TRIGGER %I BEFORE UPDATE OR DELETE ON %I FOR EACH ROW EXECUTE FUNCTION reject_audit_log_mutation()',
      v_name || '_append_only', v_name
    );
  END IF;
END;
$$ LANGUAGE plpgsql;

CREATE OR REPLACE FUNCTION ensure_sales_invoice_month_partition(p_date DATE)
RETURNS void AS $$
DECLARE
  v_start DATE := date_trunc('month', p_date)::date;
  v_end DATE := (date_trunc('month', p_date) + INTERVAL '1 month')::date;
  v_name TEXT := 'sales_invoices_' || to_char(p_date, 'YYYYMM');
BEGIN
  IF to_regclass(v_name) IS NULL THEN
    EXECUTE format(
      'CREATE TABLE IF NOT EXISTS %I PARTITION OF sales_invoices FOR VALUES FROM (%L) TO (%L)',
      v_name, v_start, v_end
    );
  END IF;
END;
$$ LANGUAGE plpgsql;

CREATE OR REPLACE FUNCTION ensure_serial_log_month_partition(p_date DATE)
RETURNS void AS $$
DECLARE
  v_start TIMESTAMPTZ := (date_trunc('month', p_date)::timestamp) AT TIME ZONE 'UTC';
  v_end TIMESTAMPTZ := ((date_trunc('month', p_date) + INTERVAL '1 month')::timestamp) AT TIME ZONE 'UTC';
  v_name TEXT := 'serial_log_' || to_char(p_date, 'YYYYMM');
BEGIN
  IF to_regclass(v_name) IS NOT NULL THEN
    RETURN;
  END IF;
  -- A row written before its month had a child sits in the DEFAULT catch-all,
  -- and PostgreSQL refuses to create the child while it is there: the new bound
  -- would contradict the DEFAULT partition's own constraint
  -- (check_default_partition_contents, SQLSTATE 23514). That used to be a
  -- one-way door — the month could never be provisioned again, so every later
  -- serial write for it failed and the edit endpoint answered 500.
  --
  -- The month is skipped instead: the rows stay in the catch-all, where every
  -- read still finds them and every write still lands, and the child appears on
  -- the next call once the month has been emptied (a retention purge, an
  -- archive, or the boot window passing over it again). Failing the caller to
  -- protect a partition that cannot legally be created is the worse trade.
  BEGIN
    EXECUTE format(
      'CREATE TABLE IF NOT EXISTS %I PARTITION OF serial_log FOR VALUES FROM (%L) TO (%L)',
      v_name, v_start, v_end
    );
  EXCEPTION
    WHEN check_violation THEN
      RETURN;
  END;
END;
$$ LANGUAGE plpgsql;

CREATE OR REPLACE FUNCTION ensure_stock_operation_month_partition(p_date DATE)
RETURNS void AS $$
DECLARE
  v_start DATE := date_trunc('month', p_date)::date;
  v_end DATE := (date_trunc('month', p_date) + INTERVAL '1 month')::date;
  v_name TEXT := 'stock_operations_' || to_char(p_date, 'YYYYMM');
BEGIN
  IF to_regclass(v_name) IS NULL THEN
    EXECUTE format(
      'CREATE TABLE IF NOT EXISTS %I PARTITION OF stock_operations FOR VALUES FROM (%L) TO (%L)',
      v_name, v_start, v_end
    );
  END IF;
END;
$$ LANGUAGE plpgsql;

CREATE OR REPLACE FUNCTION ensure_subledger_month_partition(p_date DATE)
RETURNS void AS $$
DECLARE
  v_start DATE := date_trunc('month', p_date)::date;
  v_end DATE := (date_trunc('month', p_date) + INTERVAL '1 month')::date;
  v_name TEXT := 'gl_subledger_entries_' || to_char(p_date, 'YYYYMM');
BEGIN
  IF to_regclass(v_name) IS NULL THEN
    EXECUTE format(
      'CREATE TABLE IF NOT EXISTS %I PARTITION OF gl_subledger_entries FOR VALUES FROM (%L) TO (%L)',
      v_name, v_start, v_end
    );
  END IF;
  -- A row-level trigger on a partitioned parent does not fire for DML aimed
  -- directly at a child, so the append-only guard is attached to each month as
  -- well; otherwise DELETE FROM gl_subledger_entries_202608 would bypass it.
  -- Only create it when missing: replacing an existing trigger takes
  -- ShareRowExclusiveLock on the child even though the definition is unchanged.
  IF NOT EXISTS (
    SELECT 1 FROM pg_trigger
     WHERE tgrelid = to_regclass(v_name)
       AND tgname = v_name || '_append_only'
  ) THEN
    EXECUTE format(
      'CREATE OR REPLACE TRIGGER %I BEFORE UPDATE OR DELETE ON %I FOR EACH ROW EXECUTE FUNCTION reject_posted_ledger_mutation()',
      v_name || '_append_only', v_name
    );
  END IF;
END;
$$ LANGUAGE plpgsql;

CREATE OR REPLACE FUNCTION ensure_journal_month_partition(p_date DATE)
RETURNS void AS $$
DECLARE
  v_start DATE := date_trunc('month', p_date)::date;
  v_end DATE := (date_trunc('month', p_date) + INTERVAL '1 month')::date;
  v_journal_name TEXT := 'gl_journals_' || to_char(p_date, 'YYYYMM');
  v_lines_name TEXT := 'gl_journal_lines_' || to_char(p_date, 'YYYYMM');
BEGIN
  IF to_regclass(v_journal_name) IS NULL THEN
    EXECUTE format(
      'CREATE TABLE IF NOT EXISTS %I PARTITION OF gl_journals FOR VALUES FROM (%L) TO (%L)',
      v_journal_name, v_start, v_end
    );
  END IF;
  IF to_regclass(v_lines_name) IS NULL THEN
    EXECUTE format(
      'CREATE TABLE IF NOT EXISTS %I PARTITION OF gl_journal_lines FOR VALUES FROM (%L) TO (%L)',
      v_lines_name, v_start, v_end
    );
  END IF;
  -- One posting date writes all three ledger tables; provisioning them
  -- together from the one function the posting path already calls keeps a
  -- subledger row from landing in DEFAULT while its journal child exists.
  PERFORM ensure_subledger_month_partition(p_date);
END;
$$ LANGUAGE plpgsql;
