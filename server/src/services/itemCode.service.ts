/**
 * The one item-code generator.
 *
 * An ISP catalogue is model-level: one code per ONU/router/cable type, while the
 * individual unit is identified by its serial or MAC. That makes the code a
 * grouping key, not a retail SKU — so the project keeps the `sku` column and API
 * field but calls it an *item code*, and never invents one from a timestamp or a
 * random number (the old `SKU-${Date.now()}` and `INV-######` forms).
 *
 * Every blank code is allocated here: the number comes from one PostgreSQL
 * sequence (`item_code_seq`, migration 0082) and the prefix comes from the
 * product group, so a create is `CPE-000123`, `MAT-000456`, `ITM-000007` and two
 * concurrent saves can never receive the same number. The product form and the
 * CSV stock import both reach this by leaving the code blank on
 * `POST /api/products`; neither client can mint a code of its own.
 *
 * Uniqueness is enforced by the database (a unique index on
 * `upper(btrim(sku))`), and `normaliseItemCode` below is exactly that
 * expression: trim + upper, applied to every write.
 */
import { getIsPgConnected } from '../../db';
import { nextItemCodeValue } from '../models/itemCode.repo';

const CODE_DIGITS = 6;

/**
 * Curated prefixes for the groups an ISP actually keeps. A group an operator
 * adds later still gets a deterministic prefix (see `itemCodePrefix`), so this
 * map is a convenience, never a gate.
 */
const PREFIX_BY_GROUP_NAME: Record<string, string> = {
  'PRODUCT ITEM': 'ITM',
  'CONSUMABLE ITEM': 'CON',
  'FIXED ASSET': 'AST',
  CPE: 'CPE',
  'CUSTOMER PREMISES EQUIPMENT': 'CPE',
  'NETWORK EQUIPMENT': 'CPE',
  'ROUTERS & ONTS': 'CPE',
  MATERIALS: 'MAT',
  MATERIAL: 'MAT',
  CABLE: 'MAT',
  CABLES: 'MAT',
  FIBER: 'MAT',
  FIBRE: 'MAT',
  CONSUMABLES: 'CON',
  SPLITTERS: 'SPL',
  ACCESSORIES: 'ACC',
};

/** Fallback by product-group behaviour, the field the group master owns. */
const PREFIX_BY_BEHAVIOUR: Record<string, string> = {
  STOCK_ITEM: 'ITM',
  CONSUMABLE: 'CON',
  FIXED_ASSET: 'AST',
};

/**
 * The prefix a group's codes carry: the curated name, else the group name's
 * initials, else the behaviour, else `ITM`. Always two or three A-Z0-9
 * characters so a code is `PREFIX-NNNNNN` without exception.
 */
export function itemCodePrefix(groupName?: string | null, behaviour?: string | null): string {
  const name = String(groupName ?? '').trim().toUpperCase();
  if (name && PREFIX_BY_GROUP_NAME[name]) return PREFIX_BY_GROUP_NAME[name];

  const words = name.split(/[^A-Z0-9]+/).filter(Boolean);
  if (words.length > 1) return words.map((word) => word[0]).join('').slice(0, 3);
  if (words.length === 1) return words[0].slice(0, 3);

  return PREFIX_BY_BEHAVIOUR[String(behaviour ?? '').trim().toUpperCase()] ?? 'ITM';
}

/** `CPE-000123` — six digits, growing naturally past 999999. */
export function formatItemCode(prefix: string, value: number): string {
  const digits = String(Math.max(0, Math.trunc(Number.isFinite(value) ? value : 0))).padStart(
    CODE_DIGITS,
    '0'
  );
  return `${prefix}-${digits}`;
}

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
  if (!/^[0-9]+$/.test(tail) || tail.length >= CODE_DIGITS) return normalised;
  return `${normalised.slice(0, dash)}-${tail.padStart(CODE_DIGITS, '0')}`;
}

/**
 * Non-PostgreSQL (demo/in-memory) allocation. Deterministic and gap-free, with
 * no clock and no randomness; `taken` skips codes the in-memory catalogue
 * already holds, which is the only collision source in that mode.
 */
let memorySequence = 0;

export interface NextItemCodeOptions {
  groupName?: string | null;
  behaviour?: string | null;
  /** Skip codes already present in an in-memory catalogue. */
  taken?: (code: string) => boolean;
}

export async function nextItemCode(options: NextItemCodeOptions = {}): Promise<string> {
  const prefix = itemCodePrefix(options.groupName, options.behaviour);
  const taken = options.taken ?? (() => false);

  for (let attempt = 0; attempt < 100; attempt += 1) {
    const value = getIsPgConnected() ? await nextItemCodeValue() : (memorySequence += 1);
    const code = formatItemCode(prefix, value);
    if (!taken(code)) return code;
  }

  throw new Error('Could not allocate an item code: every candidate in this range is already taken.');
}

/** Test hook: the in-memory sequence is module state. */
export function resetItemCodeMemorySequenceForTests(): void {
  memorySequence = 0;
}
