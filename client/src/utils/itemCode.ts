/**
 * Item-code rules shared by the client and the server.
 *
 * One item code stands for one catalogue model. The server's
 * `itemCode.service.ts` imports these two functions, so the CSV import preview
 * and the database unique indexes compare codes with exactly the same rule:
 *
 *   - `normaliseItemCode`: trim + upper (the stored value);
 *   - `itemCodeComparisonKey`: trim + upper, and a purely numeric tail of 1–5
 *     digits after the last `-` is zero-padded to the generator's six digits,
 *     so `CPE-123` and `CPE-000123` name the same item.
 */
export const ITEM_CODE_DIGITS = 6;

/** Trim + upper: the same expression the unique index enforces. */
export function normaliseItemCode(value: unknown): string {
  return String(value ?? '').trim().toUpperCase();
}

/**
 * The key two codes are compared on when looking for a twin.
 *
 * Uniqueness itself is `upper(btrim(sku))`, but that leaves one way to type the
 * same code twice: the digits. A generated code is `CPE-000123`, so an operator
 * who types `CPE-123` would otherwise create a second catalogue row for the same
 * item — the same number, spelled without its padding. The key therefore pads a
 * purely numeric tail back to the six digits the generator writes, and leaves
 * every other code alone (legacy `ADP-SC`, `SWT-008`, `INV-2024-001` keep their
 * identity; `SWT-008` and `SWT-000008` are the same code and collide).
 */
export function itemCodeComparisonKey(value: unknown): string {
  const normalised = normaliseItemCode(value);
  const dash = normalised.lastIndexOf('-');
  if (dash <= 0) return normalised;
  const tail = normalised.slice(dash + 1);
  if (!/^[0-9]+$/.test(tail) || tail.length >= ITEM_CODE_DIGITS) return normalised;
  return `${normalised.slice(0, dash)}-${tail.padStart(ITEM_CODE_DIGITS, '0')}`;
}
