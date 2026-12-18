/**
 * Database-exclusive suite guard — the runner gives each test file its own
 * process and runs several at once against ONE database, so a suite that acts on
 * the database as a whole must be taken out of the parallel phase. That
 * classification lives in `scripts/testDbExclusive.mjs`; this guard proves it is
 * still true.
 *
 * PROVES:
 *   1. Every listed suite exists. A renamed or deleted file must not leave a
 *      stale entry behind that silently protects nothing.
 *   2. The list is sorted and duplicate-free, so a second entry cannot hide.
 *   3. No unlisted test file performs one of the global-scope operations. This is
 *      the one that matters: without it, the next suite to close a ledger
 *      period, truncate a shared table or count the live tables during a dump
 *      re-introduces exactly the collisions the serial phase exists to remove.
 *   4. Every file is in exactly one phase, and every listed file is in the serial
 *      head — a listed suite that the runner quietly runs in parallel would be
 *      the same bug with a green guard.
 *
 * The operation patterns are also run against a fixture string, so a scanner
 * that stops matching can never make this guard pass vacuously.
 */
import { test, describe } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import {
  DB_EXCLUSIVE_FILES,
  GLOBAL_SCOPE_OPERATIONS,
  findUnclassifiedGlobalScopeFiles,
  partitionDbExclusive,
} from '../scripts/testDbExclusive.mjs';
import {
  findIsolationViolations,
  queryLiterals,
  runnerIsolationProblems,
  unscopedMutations,
} from '../scripts/check_test_isolation';

const root = process.cwd();

const readDir = (dir: string) => fs.readdirSync(dir);
const readFile = (file: string) => fs.readFileSync(file, 'utf8');

describe('database-exclusive suites', () => {
  test('every listed suite exists', () => {
    const missing = DB_EXCLUSIVE_FILES.filter((file) => !fs.existsSync(path.join(root, file)));
    assert.deepEqual(missing, [], `listed but not on disk: ${missing.join(', ')}`);
  });

  test('the list is sorted and duplicate-free', () => {
    const sorted = [...DB_EXCLUSIVE_FILES].sort();
    assert.deepEqual(DB_EXCLUSIVE_FILES, sorted, 'keep the list sorted, so diffs stay readable');
    assert.equal(new Set(DB_EXCLUSIVE_FILES).size, DB_EXCLUSIVE_FILES.length, 'a suite is listed twice');
  });

  test('no unlisted suite performs a global-scope operation', () => {
    const unclassified = findUnclassifiedGlobalScopeFiles(root, readDir, readFile);
    const report = unclassified.map(({ file, operations }) => `  ${file}: ${operations.join('; ')}`).join('\n');
    assert.deepEqual(
      unclassified,
      [],
      'these suites act on the whole database and must be added to DB_EXCLUSIVE_FILES ' +
        `in scripts/testDbExclusive.mjs (they would run in the parallel phase and collide):\n${report}`
    );
  });

  test('the runner puts every listed suite in the serial phase, and no file in both', () => {
    const allFiles = readDir(path.join(root, 'tests'))
      .filter((name) => name.endsWith('.test.ts'))
      .sort()
      .map((name) => `tests/${name}`);
    const { exclusive, parallel } = partitionDbExclusive(allFiles);

    assert.deepEqual(
      [...exclusive].sort(),
      [...DB_EXCLUSIVE_FILES].sort(),
      'the serial phase must hold exactly the listed suites'
    );
    assert.equal(exclusive.length + parallel.length, allFiles.length, 'every test file runs in exactly one phase');
    assert.equal(
      new Set([...exclusive, ...parallel]).size,
      allFiles.length,
      'a file runs in both phases, so it would execute twice'
    );
  });

  test('the isolation guard flags unscoped mutations but not scoped, upsert or throwaway queries', () => {
    assert.equal(unscopedMutations("DELETE FROM products").length, 1);
    assert.equal(unscopedMutations("UPDATE employees SET name = 'x'").length, 1);
    assert.equal(unscopedMutations('DELETE FROM products WHERE id = $1').length, 0);
    assert.equal(
      unscopedMutations('INSERT INTO t (id) VALUES ($1) ON CONFLICT (id) DO UPDATE SET name = $2').length,
      0,
      'an upsert is not an unscoped UPDATE'
    );
    assert.equal(queryLiterals("describe('Update Branch', () => {});").length, 0);

    const baseFile = { path: 'tests/fake.api.test.ts', source: "import pg from 'pg'; await pool.query('DELETE FROM products');" };
    const violations = findIsolationViolations([baseFile], [], 'scripts/check_test_isolation.ts');
    assert.equal(violations.length, 1);
    assert.equal(violations[0].file, 'tests/fake.api.test.ts');
    const throwaway = {
      path: 'tests/throwaway.api.test.ts',
      source: "import pg from 'pg'; const db = await createThrowawayDatabase(base, 'x'); await pool.query('DELETE FROM products');",
    };
    assert.deepEqual(findIsolationViolations([throwaway], []), [], 'throwaway databases are exempt');
    assert.deepEqual(runnerIsolationProblems(root), []);
  });

  test('the scanners still match the operations they guard', () => {
    const fixtures: Record<string, string> = {
      'dumps, restores or verifies the live database': "await run('pg_dump', ['-Fc', url]);",
      'truncates a shared table': "await pool.query('TRUNCATE branch_stock_balances');",
      'closes or reopens a ledger period': "await post(`/api/accounting/periods/${period.id}/close`, token, {});",
      'flips a fiscal year open, closed or current': "await pool.query('UPDATE fiscal_years SET is_closed = TRUE WHERE id = $1', [id]);",
    };
    for (const { name, pattern } of GLOBAL_SCOPE_OPERATIONS) {
      const fixture = fixtures[name];
      assert.ok(fixture, `no fixture for the "${name}" scanner — add one so it cannot go vacuous`);
      assert.match(fixture, pattern, `the "${name}" scanner no longer matches ${fixture}`);
    }
  });
});
