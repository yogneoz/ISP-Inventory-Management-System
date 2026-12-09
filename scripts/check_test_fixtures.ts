/**
 * CI guard: two suites must not insert the same hardcoded business key.
 *
 * The shards run test files in parallel processes against ONE database per
 * shard, so two suites that both create the product `ONT-1`, the work order
 * `WO-9001` or the asset tag `TAG-7` do not fail where the mistake is — the
 * second one gets a `23505 unique violation` (or, worse, silently adopts the
 * neighbour's row) and the failure lands on whichever file happened to run
 * second, in a shard that has nothing to do with the change.
 *
 * The keys that are safe to share are the ones the schema seeds or the fixtures
 * derive: `WH001` is reference data, `2080-81` is a fiscal year, `42P01` is a
 * SQLSTATE in a simulated failure. They are not per-suite identifiers, so the
 * guard only looks at values with a generated-key shape — a letter prefix, a
 * dash and a digit (`ONT-9001`, `BGT-6100`, `SKU-1`) — assigned to a column the
 * schema declares UNIQUE.
 *
 *   npm run check:test-fixtures            # report; exit 1 on a collision
 *   npm run check:test-fixtures -- --json
 *
 * Scope: every `tests/**\/*.test.ts` that reaches the database (raw SQL, the
 * HTTP API, a `*.repo` module or `pool.query`). A render test asserting over an
 * in-memory object cannot collide with anyone, so its literals are not keys.
 *
 * What it is not: a fixture provider and not a routing tool. It does not prove a
 * key is unique *within* one file (a suite may seed the same code twice on
 * purpose across two tables), and it cannot see a key that a helper computes at
 * run time. Two suites that must share an identifier should call the shared
 * provider in `tests/fixtures/` instead of agreeing on a literal here.
 */
import * as fs from 'node:fs';
import * as path from 'node:path';

export interface KeyOccurrence {
  column: string;
  value: string;
  line: number;
}

export interface FixtureCollision {
  value: string;
  columns: string[];
  files: string[];
}

/**
 * Columns the schema marks UNIQUE but that are labels, not identifiers: every
 * suite names a role "HR Manager" or a user "admin@example.com", those rows live
 * in different databases and tables, and a shared label has never collided.
 */
export const DISPLAY_COLUMNS = ['name', 'email', 'token_hash'];

/**
 * A generated key: a letter prefix, then one or more `-`-separated groups, at
 * least one of which carries a digit. `ONT-9001` and `SKU-1` match; `WH001`,
 * `2080-81`, `FIB` and `42P01` do not, by design (see the header).
 */
export const GENERATED_KEY = /^[A-Za-z][A-Za-z0-9]*(?:-[A-Za-z0-9]+)+$/;

/**
 * A test file that writes business data, as opposed to one that only renders an
 * in-memory object. Each pattern is a way a suite in this repo reaches the
 * database or the API that owns it.
 */
export const DATABASE_ACCESS =
  /INSERT INTO|insert into|\/api\/|pool\.query|\bfrom\s+'(?:\.\.[^']*)?\.repo'|\bfrom\s+'(?:\.\.[^']*)?\.repo'/;

/**
 * Shared keys that are checked on purpose, with the reason. An entry here is a
 * claim that the two files never insert the same row, not a promise that the
 * value is unused elsewhere. Add an entry only after finding out why the same
 * literal is in both files; the default fix is to derive the key per suite.
 */
export const KNOWN_SHARED_KEYS: Record<string, string> = {
  'BGT-6100': 'accountingWorkspaceRoute renders a mocked budget row; budgetVariance.api inserts its own',
  'BGT-6200': 'accountingWorkspaceRoute renders a mocked budget row; budgetVariance.api inserts its own',
  'BGT-6300': 'accountingWorkspaceRoute renders a mocked budget row; budgetVariance.api inserts its own',
  'BGT-6400': 'accountingWorkspaceRoute renders a mocked budget row; budgetVariance.api inserts its own',
  'SKU-1': 'damage.service and masterdata.repo each create the product inside their own database transaction',
};

/** Columns the schema declares UNIQUE, minus the display labels. */
export function uniqueColumns(schemaSql: string): Set<string> {
  const columns = new Set<string>();
  const tables = schemaSql.split(/CREATE TABLE\s+(?:IF NOT EXISTS\s+)?(?:public\.)?[a-z_][a-z0-9_]*/i);
  for (const block of tables.slice(1)) {
    const body = block.split(/\);/)[0];
    for (const raw of body.split(/\r?\n/)) {
      const line = raw.trim();
      const inline = line.match(/^([a-z_][a-z0-9_]*)\s+.*\bUNIQUE\b/i);
      if (inline && !DISPLAY_COLUMNS.includes(inline[1])) columns.add(inline[1]);
      const composite = line.match(/^UNIQUE\s*\(([^)]*)\)/i);
      if (composite) {
        for (const column of composite[1].split(',')) {
          const name = column.trim();
          if (name && !DISPLAY_COLUMNS.includes(name)) columns.add(name);
        }
      }
    }
  }
  return columns;
}

/**
 * Literal keys assigned to a UNIQUE column: `sku: 'ONT-1'`, `code = 'BGT-1'`.
 * The value must be a plain quoted string — a template literal, a variable or a
 * computed key is not a hardcoded fixture and is out of scope.
 */
export function keyLiterals(source: string, columns: Set<string>): KeyOccurrence[] {
  if (columns.size === 0) return [];
  const names = [...columns].map((column) => column.replace(/[.*+?^${}()|[\]\\]/g, '\\$&'));
  const pattern = new RegExp(`\\b(${names.join('|')})\\s*[:=]\\s*'([^'\\n]{2,64})'`, 'g');
  const occurrences: KeyOccurrence[] = [];
  for (const match of source.matchAll(pattern)) {
    const value = match[2];
    if (!GENERATED_KEY.test(value) || !/[0-9]/.test(value)) continue;
    const line = source.slice(0, match.index).split('\n').length;
    occurrences.push({ column: match[1], value, line });
  }
  return occurrences;
}

/** Keys used by more than one database-touching file, minus the known shares. */
export function findFixtureCollisions(
  files: Array<{ path: string; source: string }>,
  schemaSql: string,
  knownShared: Record<string, string> = KNOWN_SHARED_KEYS
): FixtureCollision[] {
  const columns = uniqueColumns(schemaSql);
  const byValue = new Map<string, { columns: Set<string>; files: Set<string> }>();
  for (const file of files) {
    if (!DATABASE_ACCESS.test(file.source)) continue;
    for (const occurrence of keyLiterals(file.source, columns)) {
      const entry = byValue.get(occurrence.value) ?? { columns: new Set<string>(), files: new Set<string>() };
      entry.columns.add(occurrence.column);
      entry.files.add(file.path);
      byValue.set(occurrence.value, entry);
    }
  }
  const collisions: FixtureCollision[] = [];
  for (const [value, entry] of byValue) {
    if (entry.files.size < 2 || value in knownShared) continue;
    collisions.push({ value, columns: [...entry.columns].sort(), files: [...entry.files].sort() });
  }
  return collisions.sort((a, b) => a.value.localeCompare(b.value));
}

/** Every `.test.ts` under the directory, relative to the root. */
export function testFiles(root: string, dir = 'tests'): Array<{ path: string; source: string }> {
  const files: Array<{ path: string; source: string }> = [];
  const walk = (relative: string): void => {
    for (const entry of fs.readdirSync(path.join(root, relative), { withFileTypes: true })) {
      const next = path.posix.join(relative, entry.name);
      if (entry.isDirectory()) walk(next);
      else if (entry.name.endsWith('.test.ts')) files.push({ path: next, source: fs.readFileSync(path.join(root, next), 'utf8') });
    }
  };
  walk(dir);
  return files;
}

function main(): void {
  const json = process.argv.includes('--json');
  const root = process.cwd();
  const files = testFiles(root);
  const collisions = findFixtureCollisions(files, fs.readFileSync(path.join(root, 'scripts/schema.sql'), 'utf8'));
  if (json) {
    console.log(JSON.stringify({ files: files.length, collisions }, null, 2));
    if (collisions.length > 0) process.exit(1);
    return;
  }
  if (collisions.length === 0) {
    console.log(`✅ fixtures unique — no key generated in two of ${files.length} test file(s) is inserted by both.`);
    return;
  }
  console.error(`✖ fixture collision: ${collisions.length} key(s) used by two or more database-touching files:\n`);
  for (const collision of collisions) {
    console.error(`  ${collision.value}  (column${collision.columns.length > 1 ? 's' : ''}: ${collision.columns.join(', ')})`);
    for (const file of collision.files) console.error(`    ${file}`);
  }
  console.error(
    '\nDerive the key per suite (a prefix from the file name, or the value the insert returns). ' +
      'Two suites that really must share an identifier should use the provider in tests/fixtures/, ' +
      'and a value that is safe to share belongs in KNOWN_SHARED_KEYS with the reason.'
  );
  process.exit(1);
}

if (
  process.argv[1] &&
  path.resolve(process.argv[1]) === path.resolve(new URL(import.meta.url).pathname.replace(/^\/([A-Za-z]:)/, '$1'))
) {
  main();
}
