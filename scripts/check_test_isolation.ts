/**
 * Test isolation guard.
 *
 * A shard owns ONE PostgreSQL database and runs its test files as parallel
 * processes (CI gives each shard its own container; locally the shard database
 * is shared by the parallel body). Two kinds of files are safe in that model:
 *
 *   - suites that use `createThrowawayDatabase` (their own database);
 *   - suites that keep to rows they created with scoped predicates;
 *   - the database-exclusive suites (serial phase, one file at a time).
 *
 * What is never safe in the parallel body is an UNSCOPED mutation on a shared
 * table: `DELETE FROM products` or `UPDATE employees SET ...` without a WHERE
 * clause wipes rows a neighbouring suite is using. This guard scans every
 * test file's SQL string literals for unscoped DELETE/UPDATE statements and
 * fails unless the file owns its database (throwaway fixture) or is listed in
 * `DB_EXCLUSIVE_FILES`.
 *
 * It complements `check:test-fixtures` (shared hardcoded business keys) and
 * `tests/dbExclusive.guard.test.ts` (TRUNCATE/period close/backup global
 * operations). Run it with:
 *
 *   npm run check:test-isolation            # report; exit 1 on a violation
 *   npm run check:test-isolation -- --json
 */
import * as fs from 'node:fs';
import * as path from 'node:path';
import { DB_EXCLUSIVE_FILES } from './testDbExclusive.mjs';

export interface IsolationViolation {
  file: string;
  line: number;
  statement: string;
  reason: string;
}

/**
 * Extract the SQL string passed as the first argument of `.query(...)` calls.
 * Only executed query arguments are inspected: SQL constants asserted in a
 * guard test or prose in a label ("Update Branch") is not a mutation.
 */
export function queryLiterals(source: string): Array<{ value: string; line: number }> {
  const literals: Array<{ value: string; line: number }> = [];
  const call = /\.query\s*\(\s*(['"`])/g;
  for (const match of source.matchAll(call)) {
    const quote = match[1];
    const start = (match.index ?? 0) + match[0].length;
    let end = start;
    let escaped = false;
    while (end < source.length) {
      const ch = source[end];
      if (escaped) {
        escaped = false;
      } else if (ch === '\\') {
        escaped = true;
      } else if (ch === quote) {
        break;
      }
      end += 1;
    }
    if (end >= source.length) continue;
    const value = source.slice(start, end);
    if (!/\b(?:DELETE\s+FROM|UPDATE)\b/i.test(value)) continue;
    literals.push({ value, line: source.slice(0, start).split('\n').length });
  }
  return literals;
}

/** Unscoped DELETE FROM or UPDATE statements inside one SQL string. */
export function unscopedMutations(sql: string): Array<{ statement: string; offset: number }> {
  const found: Array<{ statement: string; offset: number }> = [];
  const start = /\b(?:DELETE\s+FROM|UPDATE)\s+[a-z_][a-z0-9_]*\s+SET\b|\bDELETE\s+FROM\s+[a-z_][a-z0-9_]*\b/gi;
  for (const match of sql.matchAll(start)) {
    const from = match.index ?? 0;
    const before = sql.slice(Math.max(0, from - 12), from);
    // `INSERT ... ON CONFLICT (...) DO UPDATE SET` is an upsert, not a table
    // mutation on its own; it is scoped by the conflict target.
    if (/DO\s*$/i.test(before)) continue;
    if (!/^(?:DELETE\s+FROM|UPDATE)/i.test(match[0])) continue;
    // A dynamically named month partition (DELETE FROM stock_operations_${TEST_KEY})
    // belongs to the suite that created that month; no other suite uses it.
    if (/^DELETE\s+FROM\s+[a-z_][a-z0-9_]*\$\{/i.test(sql.slice(from))) continue;
    // Stop at the statement terminator or the end of the literal. Nested
    // dynamic clauses must still carry their own WHERE.
    const rest = sql.slice(from);
    const semi = rest.indexOf(';');
    const body = semi >= 0 ? rest.slice(0, semi) : rest;
    if (/\bWHERE\b/i.test(body)) continue;
    found.push({ statement: body.replace(/\s+/g, ' ').trim().slice(0, 180), offset: from });
  }
  return found;
}

export function findIsolationViolations(
  files: Array<{ path: string; source: string }>,
  exclusive: readonly string[] = DB_EXCLUSIVE_FILES,
  selfPath = 'scripts/check_test_isolation.ts'
): IsolationViolation[] {
  const exclusiveSet = new Set(exclusive);
  const violations: IsolationViolation[] = [];
  for (const file of files) {
    if (exclusiveSet.has(file.path)) continue;
    if (file.path.includes(selfPath) || file.path.endsWith('testIsolation.guard.test.ts')) continue;
    // A throwaway database belongs to this suite alone; broad cleanup there
    // cannot touch a neighbour. Some older suites create it directly with
    // CREATE DATABASE instead of createThrowawayDatabase.
    if (
      file.source.includes('createThrowawayDatabase') ||
      /\bCREATE\s+DATABASE\b/i.test(file.source) ||
      !/(?:\bfrom\s+['"]pg['"]|\bfetch\s*\(|\bwithDatabase\b)/.test(file.source)
    ) {
      continue;
    }
    for (const literal of queryLiterals(file.source)) {
      for (const mutation of unscopedMutations(literal.value)) {
        violations.push({
          file: file.path,
          line: literal.line,
          statement: mutation.statement,
          reason:
            'unscoped DELETE/UPDATE would touch rows owned by a parallel suite in the same shard database',
        });
      }
    }
  }
  return violations.sort((a, b) => a.file.localeCompare(b.file) || a.line - b.line);
}

export function testFiles(root: string, dir = 'tests'): Array<{ path: string; source: string }> {
  const files: Array<{ path: string; source: string }> = [];
  const walk = (relative: string): void => {
    for (const entry of fs.readdirSync(path.join(root, relative), { withFileTypes: true })) {
      const next = path.posix.join(relative, entry.name);
      if (entry.isDirectory()) walk(next);
      else if (entry.name.endsWith('.test.ts')) {
        files.push({ path: next, source: fs.readFileSync(path.join(root, next), 'utf8') });
      }
    }
  };
  walk(dir);
  return files;
}

/** Verify the runner keeps the test database separate from the dev database. */
export function runnerIsolationProblems(root: string): string[] {
  const runner = fs.readFileSync(path.join(root, 'scripts/run_tests.mjs'), 'utf8');
  const problems: string[] = [];
  if (!runner.includes('resolveTestDatabaseUrl')) {
    problems.push('scripts/run_tests.mjs must resolve a dedicated test database with resolveTestDatabaseUrl');
  }
  if (!runner.includes('partitionDbExclusive')) {
    problems.push('scripts/run_tests.mjs must run database-exclusive suites serially before parallel files');
  }
  return problems;
}

function main(): void {
  const json = process.argv.includes('--json');
  const root = process.cwd();
  const files = testFiles(root);
  const violations = findIsolationViolations(files);
  const runnerProblems = runnerIsolationProblems(root);
  if (json) {
    console.log(JSON.stringify({ files: files.length, violations, runnerProblems }, null, 2));
    if (violations.length > 0 || runnerProblems.length > 0) process.exit(1);
    return;
  }
  if (violations.length === 0 && runnerProblems.length === 0) {
    console.log(
      `✅ test isolation — no unscoped shared-table mutation in ${files.length} test file(s); the runner keeps a dedicated test database and serialises global-scope suites.`
    );
    return;
  }
  console.error('✖ test isolation guard failed:\n');
  for (const problem of runnerProblems) console.error(`  runner: ${problem}`);
  for (const violation of violations) {
    console.error(
      `  ${violation.file}:${violation.line} — ${violation.reason}\n    ${violation.statement}`
    );
  }
  console.error(
    '\nAdd a WHERE clause scoped to this suite\'s own keys, use createThrowawayDatabase for a suite ' +
      'that owns the database, or move a global-scope suite to DB_EXCLUSIVE_FILES (serial phase).'
  );
  process.exit(1);
}

if (
  process.argv[1] &&
  path.resolve(process.argv[1]) === path.resolve(new URL(import.meta.url).pathname.replace(/^\/([A-Za-z]:)/, '$1'))
) {
  main();
}
