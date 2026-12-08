import { bsLabel } from './verificationDataset';

export type Row = Record<string, any>;

/**
 * Rows per statement: PostgreSQL allows 65535 bound parameters, so the chunk is
 * the smaller of that limit and the row count.
 */
const MAX_BIND_PARAMS = 60000;

/**
 * Insert fixed-id fixture rows without ever duplicating an existing row.
 *
 * One multi-row statement per chunk instead of one statement per row: the demo
 * fixtures write thousands of rows, and a remote demo database would otherwise
 * pay a round trip for every one of them.
 */
export async function insertRows(
  client: any,
  table: string,
  columns: string[],
  rows: Row[]
): Promise<void> {
  if (rows.length === 0) return;
  const perStatement = Math.max(1, Math.min(rows.length, Math.floor(MAX_BIND_PARAMS / columns.length)));
  for (let start = 0; start < rows.length; start += perStatement) {
    const chunk = rows.slice(start, start + perStatement);
    const values: any[] = [];
    const tuples = chunk.map((row) => {
      const base = values.length;
      for (const column of columns) values.push(row[column] ?? null);
      return `(${columns.map((_, index) => `$${base + index + 1}`).join(', ')})`;
    });
    await client.query(
      `INSERT INTO ${table} (${columns.join(', ')}) VALUES ${tuples.join(', ')} ON CONFLICT DO NOTHING`,
      values
    );
  }
}

/** AD date -> the stored BS label the rest of the app expects. */
export function bsOn(adDate: string): string {
  const label = bsLabel(adDate);
  if (!label) throw new Error(`BS calendar has no label for ${adDate}`);
  return label;
}
