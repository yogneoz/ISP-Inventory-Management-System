/**
 * Serial Log Register — the "in use" lines.
 *
 * serial_log says a unit is CUSTOMER_ASSIGNED or POP_LOCATION_ASSIGNED, and it
 * names the customer, but it does not say WHICH POP location the unit sits in
 * or what the operator wrote when the unit went out. Those facts live on the
 * deployment row in fixed_assets (`assigned_location_name`, `assignment_notes`)
 * and, for a CPE installed without a fixed asset, on the customer device record
 * (`notes`), both keyed by the device serial.
 *
 * The register pages, so the merge is one lookup per page, not per row, and it
 * is pure: `mergeSerialUsage` takes the deployment rows and returns the same
 * rows with the usage lines, which keeps the display rules testable without a
 * database. A serial with no deployment comes back untouched, so a unit on the
 * shelf never grows an empty "POP:" line.
 */
import { SERIAL_LOG_USAGE_BY_SERIALS_SQL } from '../models/inventory.repo';

/** One deployment record, as the register reads it. */
export interface SerialUsageLookupRow {
  serialKey: string;
  usageCustomerName?: string | null;
  popLocationName?: string | null;
  remarks?: string | null;
}

/** The two fields this merge adds to a register row. */
export interface SerialUsageFields {
  customerName?: string;
  /** The POP/network site of the deployment (fixed asset `assigned_location_name`). */
  popLocationName?: string;
  /** Deployment remarks (`assignment_notes`) or the CPE install notes. */
  remarks?: string;
}

/** The one query shape this module needs — `pgPool.query` in production, a stub in tests. */
export type SerialLogUsageExecutor = (sql: string, params: unknown[]) => Promise<{ rows: any[] }>;

/** Serial identity is case- and space-insensitive everywhere else; keep it that way here. */
function serialKey(value: unknown): string {
  return String(value ?? '').trim().toLowerCase();
}

function text(value: unknown): string {
  return String(value ?? '').trim();
}

/**
 * Merge deployment records into register rows.
 *
 * The register's own `customerName` wins: it is the attribution the serial flip
 * wrote (a sale names its customer), and the deployment row is only the
 * fallback for a unit whose serial_log row never got one.
 */
export function mergeSerialUsage<T extends { deviceSerial?: string | null } & SerialUsageFields>(
  rows: T[],
  usageRows: SerialUsageLookupRow[]
): T[] {
  if (!rows || rows.length === 0) return rows || [];
  if (!usageRows || usageRows.length === 0) return rows;
  const byKey = new Map<string, SerialUsageLookupRow>();
  for (const usage of usageRows) {
    const key = serialKey(usage.serialKey);
    if (key) byKey.set(key, usage);
  }
  return rows.map((row) => {
    const usage = byKey.get(serialKey(row.deviceSerial));
    if (!usage) return row;
    const customerName = text(usage.usageCustomerName);
    const popLocationName = text(usage.popLocationName);
    const remarks = text(usage.remarks);
    if (!customerName && !popLocationName && !remarks) return row;
    return {
      ...row,
      customerName: row.customerName || customerName || undefined,
      popLocationName: popLocationName || undefined,
      remarks: remarks || undefined,
    };
  });
}

/**
 * Attach the usage lines to the rows of one register page.
 *
 * An empty page (or a page whose serials are all blank) issues no query at all:
 * the register's first read on a fresh database must not pay for a lookup that
 * cannot match anything.
 */
export async function attachSerialUsage<T extends { deviceSerial?: string | null } & SerialUsageFields>(
  rows: T[],
  query: SerialLogUsageExecutor
): Promise<T[]> {
  if (!rows || rows.length === 0) return rows || [];
  const keys = [...new Set(rows.map((row) => serialKey(row.deviceSerial)).filter(Boolean))];
  if (keys.length === 0) return rows;
  const result = await query(SERIAL_LOG_USAGE_BY_SERIALS_SQL, [keys]);
  return mergeSerialUsage(rows, (result?.rows || []) as SerialUsageLookupRow[]);
}
