/**
 * Item-code sequence — the single source of the number an auto-assigned product
 * code carries.
 *
 * The CODE (prefix, padding, normalisation) is decided in
 * `services/itemCode.service.ts`; this repo owns only the SQL, so the
 * no-inline-SQL guard stays green and no controller grows a statement of its
 * own. `CREATE SEQUENCE IF NOT EXISTS` is a lazy repair for a database whose
 * ledger predates migration 0082 (a test database built from an older schema,
 * for instance): the statement is idempotent, and the number a caller receives
 * is the same one the migration would have handed out.
 */
import { pgPool } from '../../db';

export const ITEM_CODE_SEQUENCE_NAME = 'item_code_seq';

export const ITEM_CODE_SEQUENCE_ENSURE_SQL = `CREATE SEQUENCE IF NOT EXISTS ${ITEM_CODE_SEQUENCE_NAME}`;

export const ITEM_CODE_NEXT_SQL = `SELECT nextval('${ITEM_CODE_SEQUENCE_NAME}') AS value`;

/** 42P01 = undefined_table: the sequence has not been created yet. */
const UNDEFINED_TABLE = '42P01';

/**
 * Next number from the shared sequence. Sequence values are allocated outside
 * the caller's transaction on purpose: a product save that later fails must not
 * hand the same number to the next save, and a gap in item codes is harmless.
 */
export async function nextItemCodeValue(): Promise<number> {
  try {
    const result = await pgPool.query(ITEM_CODE_NEXT_SQL);
    return Number(result.rows[0]?.value ?? 0);
  } catch (error: any) {
    if (error?.code !== UNDEFINED_TABLE) throw error;
    await pgPool.query(ITEM_CODE_SEQUENCE_ENSURE_SQL);
    const result = await pgPool.query(ITEM_CODE_NEXT_SQL);
    return Number(result.rows[0]?.value ?? 0);
  }
}
