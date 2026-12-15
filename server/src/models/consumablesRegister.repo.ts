/**
 * SQL for the consumables issue register (GET /api/consumables/register).
 *
 * One resolved window owns the read (docs/dual-date-reporting-plan.md §8):
 *   - rows are CONSUMABLE_ISSUE stock operations whose `date_ad` falls inside
 *     [from, to] (both bounds inclusive);
 *   - the status pill (Logged / Reversed) is read AS OF the window's last day:
 *     a reversal recorded after that day does not change the window, so the
 *     operation still reads LOGGED there and is counted as logged;
 *   - the status filter, the filtered count, the KPI counts and the `all=1`
 *     CSV walk all use the same window and the same as-of day.
 */
export interface ConsumableRegisterOptions {
  /** Branches the caller may read (non-global accounts). */
  branchScope?: string[];
  /** Global branch filter: a branch id, or 'ALL' / undefined for every branch. */
  branchId?: unknown;
  /** LOGGED / CANCELLED (the two pills) or ALL. */
  status?: unknown;
  /** Free-text search over reference, technician, work order, reason and items. */
  query?: unknown;
  /** Inclusive lower bound on the operation day (`date_ad`), AD YYYY-MM-DD. */
  from: string;
  /** Inclusive upper bound on the operation day (`date_ad`), AD YYYY-MM-DD. */
  to: string;
  /** The window's last day: the status is read as of this day. */
  asOf?: string;
}

/** The business time zone a reversal day is dated in (immutable install zone). */
const BUSINESS_TZ = 'Asia/Kathmandu';

function statusFilterOf(opts: ConsumableRegisterOptions): string | null {
  const raw = typeof opts.status === 'string' ? opts.status.trim().toUpperCase() : '';
  return raw && raw !== 'ALL' ? raw : null;
}

/**
 * The status AS OF the window's last day. A reversal stamps `updated_at`
 * (STOCK_OPERATION_CANCEL_SQL sets it to CURRENT_TIMESTAMP), so a CANCELLED
 * row whose reversal falls after the window still reads LOGGED inside it.
 * Without an as-of day the read falls back to today, which is the live row.
 */
function stateSqlFor(asOfSql: string): string {
  return `CASE WHEN status = 'CANCELLED' AND (updated_at AT TIME ZONE '${BUSINESS_TZ}')::date > ${asOfSql} THEN 'LOGGED' ELSE COALESCE(status, 'LOGGED') END`;
}

interface WhereOptions {
  /** True when the statement prints or filters on the status expression. */
  needsState: boolean;
  /** False for the KPI summary, which counts the whole window by status. */
  applyStatus: boolean;
}

function buildWhere(
  opts: ConsumableRegisterOptions,
  { needsState, applyStatus }: WhereOptions
): { whereSql: string; params: unknown[]; stateSql: string } {
  const params: unknown[] = [];
  let whereSql = ' WHERE 1=1';
  params.push('CONSUMABLE_ISSUE');
  whereSql += ` AND type = $${params.length}`;
  if (opts.branchScope) {
    if (opts.branchScope.length === 0) {
      whereSql += ' AND FALSE';
    } else {
      params.push(opts.branchScope);
      whereSql += ` AND (branch_id = ANY($${params.length}) OR destination_warehouse_id = ANY($${params.length}))`;
    }
  } else if (opts.branchId && opts.branchId !== 'ALL') {
    params.push(String(opts.branchId));
    whereSql += ` AND (branch_id = $${params.length} OR destination_warehouse_id = $${params.length})`;
  }
  params.push(opts.from);
  whereSql += ` AND date_ad >= $${params.length}::date`;
  params.push(opts.to);
  whereSql += ` AND date_ad <= $${params.length}::date`;
  let stateSql = "COALESCE(status, 'LOGGED')";
  if (needsState) {
    if (opts.asOf) {
      params.push(opts.asOf);
      stateSql = stateSqlFor(`$${params.length}::date`);
    } else {
      stateSql = stateSqlFor('CURRENT_DATE');
    }
  }
  if (applyStatus) {
    const status = statusFilterOf(opts);
    if (status) {
      params.push(status);
      whereSql += ` AND (${stateSql}) = $${params.length}`;
    }
  }
  if (opts.query && typeof opts.query === 'string' && opts.query.trim()) {
    params.push(`%${opts.query.trim().toLowerCase()}%`);
    whereSql += ` AND search_text LIKE $${params.length}`;
  }
  return { whereSql, params, stateSql };
}

/**
 * Columns for the register row. `status` is the as-of state, and
 * `cursorCreatedAt` ships `created_at` as UTC text with its full microsecond
 * part so the keyset cursor never truncates the row it anchored on.
 */
function selectColumns(stateSql: string): string {
  return `id, reference_number AS "referenceNumber", type, technician_name AS "technicianName",
    employee_id AS "employeeId", custody_group_id AS "custodyGroupId", work_order_ref AS "workOrderRef",
    branch_id AS "branchId", branch_name AS "branchName", destination_warehouse_id AS "destinationWarehouseId",
    destination_warehouse_name AS "destinationWarehouseName", product_id AS "productId",
    quantity_changed AS "quantityChanged", cost_per_unit AS "costPerUnit", total_value AS "totalValue",
    reason, inspector_name AS "inspectorName", date_ad AS "dateAD", date_bs AS "dateBS",
    fiscal_year AS "fiscalYear", (${stateSql}) AS "status", items,
    created_at AS "createdAt",
    to_char(created_at AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.US"Z"') AS "cursorCreatedAt"`;
}

/** SCALE-2 keyset page over `(created_at, id)` descending, one extra row for hasMore. */
export function buildConsumableRegisterKeysetQuery(
  opts: ConsumableRegisterOptions,
  cursor: [string, string] | undefined,
  limit: number
): { sql: string; params: unknown[]; limit: number } {
  const { whereSql, params, stateSql } = buildWhere(opts, { needsState: true, applyStatus: true });
  let sql = `SELECT ${selectColumns(stateSql)} FROM stock_operations${whereSql}`;
  if (cursor) {
    params.push(cursor[0], cursor[1]);
    sql += ` AND (created_at, id) < ($${params.length - 1}::timestamptz, $${params.length})`;
  }
  sql += ` ORDER BY created_at DESC, id DESC LIMIT ${limit + 1}`;
  return { sql, params, limit };
}

/** Every filtered row in the same window, for the register's CSV walk (`?all=1`). */
export function buildConsumableRegisterExportQuery(
  opts: ConsumableRegisterOptions
): { sql: string; params: unknown[] } {
  const { whereSql, params, stateSql } = buildWhere(opts, { needsState: true, applyStatus: true });
  return {
    sql: `SELECT ${selectColumns(stateSql)} FROM stock_operations${whereSql}
      ORDER BY created_at DESC, id DESC`,
    params,
  };
}

/** Filtered total for the record chip (status filter included). */
export function buildConsumableRegisterCountQuery(
  opts: ConsumableRegisterOptions
): { sql: string; params: unknown[] } {
  const status = statusFilterOf(opts);
  const { whereSql, params } = buildWhere(opts, {
    needsState: Boolean(status),
    applyStatus: Boolean(status),
  });
  return { sql: `SELECT COUNT(*)::int AS count FROM stock_operations${whereSql}`, params };
}

/** KPI counts for the whole window, ignoring the status filter (as of the window end). */
export function buildConsumableRegisterSummaryQuery(
  opts: ConsumableRegisterOptions
): { sql: string; params: unknown[] } {
  const { whereSql, params, stateSql } = buildWhere(opts, { needsState: true, applyStatus: false });
  return {
    sql: `SELECT COUNT(*)::int AS total,
        COUNT(*) FILTER (WHERE (${stateSql}) = 'LOGGED')::int AS logged,
        COUNT(*) FILTER (WHERE (${stateSql}) = 'CANCELLED')::int AS reversed
      FROM stock_operations${whereSql}`,
    params,
  };
}
