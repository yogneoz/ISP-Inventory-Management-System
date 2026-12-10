/**
 * SCALE-2 — opaque keyset cursor contract.
 *
 * Large tables are read by a stable composite key instead of LIMIT/OFFSET so a
 * row inserted or removed between two page reads can never shift later rows
 * (the duplicate/skip failure of offset pagination). The cursor carries only
 * the last row's key values, is base64url-encoded and HMAC-signed, and is
 * bound to the endpoint's table name so a cursor from one register cannot be
 * replayed against another.
 */
import { createHmac, timingSafeEqual } from 'node:crypto';

export type CursorScalar = string | number;
export type CursorValues = CursorScalar[];

interface CursorBody {
  v: 1;
  t: string;
  k: CursorValues;
  /**
   * Rows the walk that issued this cursor has already returned. Only a
   * consolidated (no-branch) walk carries it, so the guard can cap the total
   * rows one unbranched read may page. Absent on every other cursor.
   */
  r?: number;
}

const CURSOR_VERSION = 1;
const MAX_CURSOR_LENGTH = 2048;

/**
 * Bounds for a consolidated (no-branch) keyset read.
 *
 * A register opened on "All Branches (Consolidated)" has no branch to pin the
 * read to, so the read is bounded instead of refused: a page bound on every
 * request and a total-row cap on the whole walk. The cap is what keeps a
 * consolidated register a bounded read rather than a full-table scan.
 */
export const UNBRANCHED_MAX_WALK_ROWS = 2000;
/** Widest date window a consolidated read may claim (a fiscal year + slack). */
export const UNBRANCHED_MAX_WINDOW_DAYS = 400;

function cursorSecret(): string {
  return (
    process.env.KEYSET_CURSOR_SECRET ||
    process.env.AUTH_TOKEN_SECRET ||
    'isp-keyset-cursor-v1-development'
  );
}

function sign(body: string): string {
  return createHmac('sha256', cursorSecret()).update(body).digest('base64url');
}

/**
 * Encodes the last row's composite key as an opaque, signed cursor.
 *
 * `rowsSoFar` is the number of rows the walk has already returned. A register
 * that pages a consolidated (no-branch) read passes it so the next cursor
 * carries the running total the guard caps; every other caller omits it and
 * the cursor stays byte-identical to the pre-cap shape.
 */
export function encodeKeysetCursor(
  table: string,
  key: CursorValues,
  rowsSoFar = 0
): string {
  const rows = Math.floor(Number(rowsSoFar));
  const body = Buffer.from(
    JSON.stringify({
      v: CURSOR_VERSION,
      t: table,
      k: key,
      ...(Number.isFinite(rows) && rows > 0 ? { r: rows } : {}),
    } satisfies CursorBody),
    'utf8'
  ).toString('base64url');
  return `${body}.${sign(body)}`;
}

/**
 * Decodes a cursor's body after checking its signature and table binding.
 * Returns null for anything malformed, signed with another secret or issued
 * for another table.
 */
function decodeCursorBody(raw: unknown, table: string): CursorBody | null {
  if (typeof raw !== 'string' || !raw.trim() || raw.length > MAX_CURSOR_LENGTH) return null;
  const dot = raw.lastIndexOf('.');
  if (dot <= 0 || dot === raw.length - 1) return null;
  const body = raw.slice(0, dot);
  const signature = raw.slice(dot + 1);
  const expected = sign(body);
  const actualBuffer = Buffer.from(signature, 'utf8');
  const expectedBuffer = Buffer.from(expected, 'utf8');
  if (
    actualBuffer.length !== expectedBuffer.length ||
    !timingSafeEqual(actualBuffer, expectedBuffer)
  ) {
    return null;
  }
  try {
    const parsed = JSON.parse(Buffer.from(body, 'base64url').toString('utf8')) as CursorBody;
    if (parsed?.v !== CURSOR_VERSION || parsed?.t !== table || !Array.isArray(parsed.k)) {
      return null;
    }
    return parsed;
  } catch {
    return null;
  }
}

/**
 * Rows a walk has already returned, read from its own signed cursor. A cursor
 * that fails verification answers 0: the guard then counts only this page, and
 * the endpoint's own cursor check refuses the tampered cursor.
 */
export function keysetRowsSoFar(raw: unknown, table: string): number {
  const body = decodeCursorBody(raw, table);
  const rows = Math.floor(Number(body?.r));
  return Number.isFinite(rows) && rows > 0 ? rows : 0;
}

/**
 * Decodes and validates a cursor. Returns null for anything malformed, signed
 * with another secret, issued for another table, or carrying the wrong number
 * of key values. Callers answer a 400 rather than silently starting over,
 * because starting over can duplicate rows on an infinite-scroll register.
 */
export function decodeKeysetCursor(
  raw: unknown,
  table: string,
  arity: number
): CursorValues | null {
  const parsed = decodeCursorBody(raw, table);
  if (!parsed) return null;
  if (parsed.k.length !== arity) return null;
  if (!parsed.k.every((value) => typeof value === 'string' || typeof value === 'number')) {
    return null;
  }
  return parsed.k;
}

/** Clamped page size for keyset reads; the cap is the register's hard bound. */
export function keysetLimit(value: unknown, fallback = 50, max = 500): number {
  const requested = Math.floor(Number(value));
  return Number.isFinite(requested) && requested > 0
    ? Math.min(max, requested)
    : fallback;
}

/** Converts a pg timestamp/date value to the text form used by a cursor. */
export function cursorTimestamp(value: unknown): string {
  if (value instanceof Date) return value.toISOString();
  const text = String(value ?? '');
  // A calendar day column (::date) is already a stable YYYY-MM-DD string.
  return text.length >= 10 && /^\d{4}-\d{2}-\d{2}/.test(text) ? text : text;
}

/**
 * Lexicographic row comparison for a composite key, appending its parameters.
 * `columns` may be expressions (e.g. COALESCE) as long as they match `dir`.
 */
export function keysetPredicate(
  columns: string[],
  dir: 'ASC' | 'DESC',
  values: CursorValues,
  params: unknown[]
): string {
  const placeholders = values.map((value) => {
    params.push(value);
    return `$${params.length}`;
  });
  return `(${columns.join(', ')}) ${dir === 'DESC' ? '<' : '>'} (${placeholders.join(', ')})`;
}

/**
 * The one response shape for keyset reads. `data`/`page`/`pageSize` remain as
 * compatibility aliases while the paged registers migrate to `items`.
 */
export function keysetEnvelope<T>(
  items: T[],
  nextCursor: string | null,
  hasMore: boolean,
  extra: Record<string, unknown> = {}
): Record<string, unknown> & {
  items: T[];
  data: T[];
  nextCursor: string | null;
  hasMore: boolean;
} {
  return {
    ...extra,
    items,
    data: items,
    page: 1,
    pageSize: items.length,
    nextCursor,
    hasMore,
  };
}

/** Whole days between two ISO dates, or null when either is not a date. */
function windowDays(from: string, to: string): number | null {
  const start = Date.parse(from);
  const end = Date.parse(to);
  if (!Number.isFinite(start) || !Number.isFinite(end) || end < start) return null;
  return Math.floor((end - start) / 86_400_000);
}

/**
 * SCALE-2 scope guard for a large-table read.
 *
 * A read is legitimate when it is SCOPED (one branch, one customer, or a
 * both-ended date window) or, for a consolidated register, when it is BOUNDED:
 * the caller declares the keyset walk it is paging (`table` + a positive
 * `limit`), so every request is one page and the whole walk is capped at
 * `UNBRANCHED_MAX_WALK_ROWS`. A request that declares neither is still refused
 * with `SCOPE_REQUIRED` — a national table is never read unbounded.
 *
 * `code` is stable so the client can show a scope picker instead of a generic
 * error.
 */
export function requireLargeTableScope(
  res: { status: (code: number) => { json: (body: unknown) => unknown } },
  options: {
    branchId?: unknown;
    dateFrom?: unknown;
    dateTo?: unknown;
    customerId?: unknown;
    report: boolean;
    /** Table the cursor belongs to; declaring it opts into a bounded walk. */
    table?: string;
    /** The walk's cursor, when this is a later page. */
    cursor?: unknown;
    /** The page bound the caller asked for. */
    limit?: unknown;
  }
): boolean {
  if (!options.report) return true;
  const branch = typeof options.branchId === 'string' ? options.branchId.trim() : '';
  const hasBranch = Boolean(branch) && branch !== 'ALL';
  const hasFrom = typeof options.dateFrom === 'string' && options.dateFrom.trim() !== '';
  const hasTo = typeof options.dateTo === 'string' && options.dateTo.trim() !== '';
  // A single customer's invoice history is a selective scope too: it is the
  // key the statement already filters on, and the customer ledger's receipt
  // picker must page it without forcing the operator to pick one branch.
  const hasCustomer = typeof options.customerId === 'string' && options.customerId.trim() !== '';
  if (hasBranch || hasCustomer) return true;

  if (hasFrom && hasTo) {
    const days = windowDays(String(options.dateFrom).trim(), String(options.dateTo).trim());
    if (days === null || days > UNBRANCHED_MAX_WINDOW_DAYS) {
      res.status(400).json({
        code: 'SCOPE_REQUIRED',
        message:
          `A consolidated read is limited to ${UNBRANCHED_MAX_WINDOW_DAYS} days. ` +
          'Narrow the date range or pick a branch and retry.',
      });
      return false;
    }
    return true;
  }

  // No window: a consolidated register is legitimate only as a bounded walk.
  const table = typeof options.table === 'string' ? options.table.trim() : '';
  const requested = Math.floor(Number(options.limit));
  const boundedWalk = table !== '' && Number.isFinite(requested) && requested > 0;
  if (!boundedWalk) {
    res.status(400).json({
      code: 'SCOPE_REQUIRED',
      message:
        'This request needs a branch_id, a bounded date range or one customer. Add one and retry; ' +
        'a national table is never read without a scope.',
    });
    return false;
  }
  const rowsSoFar = keysetRowsSoFar(options.cursor, table);
  if (rowsSoFar + requested > UNBRANCHED_MAX_WALK_ROWS) {
    res.status(400).json({
      code: 'SCOPE_REQUIRED',
      message:
        `This consolidated read reached its ${UNBRANCHED_MAX_WALK_ROWS}-row limit. ` +
        'Pick a branch or narrow the date range to read further.',
    });
    return false;
  }
  return true;
}
