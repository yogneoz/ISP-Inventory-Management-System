/**
 * Unit tests for the docs-count gate (scripts/docsTestCounts.ts).
 *
 * The gate itself runs in scripts/run_tests.mjs right after the suite
 * passes: it compares every CURRENT-STATE test-count claim in
 * README.md / handoff.md / SESSION_NOTES.md against the run's real suite
 * size, so a stale number fails `npm test` instead of misleading the next
 * reader. These tests pin the classification contract: which phrasings
 * count as current-state claims (and must therefore be kept fresh), and
 * which are historical records that must stay legal forever.
 */
import { test, describe } from 'node:test';
import assert from 'node:assert/strict';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import {
  DOCS_FILES,
  checkDocsCounts,
  checkScreenClaims,
  collectClaims,
  findCountClaims,
  findScreenClaims,
} from '../scripts/docsTestCounts';
import { EXPECTED_SHARDS, aggregate, readSummaries } from '../scripts/docsCountGate';

describe('docs-count gate — current-state claim detection', () => {
  test('every current-state phrasing is detected with file:line and value', () => {
    const text = [
      '_Date: 2026-10-03 · Tests: 548/548 green with a DB_', // both halves of the pair
      '  full 548-test suite against a PostgreSQL 16 service container',
      '  drift/concurrency guards — 548 tests; CI runs',
      '2. `npm test` — 548 tests against a real PostgreSQL 16 service container',
      '  key coverage; suite now 548 tests, 0 fail). Live-verified:',
      '  explicit SSE-wiring decision. Suite now 548 tests, 0 fail.',
    ].join('\n');

    const claims = findCountClaims(text, 'x.md');
    assert.deepEqual(
      claims.map((c) => c.count),
      [548, 548, 548, 548, 548, 548, 548]
    );
    assert.deepEqual(
      claims.map((c) => c.line),
      [1, 1, 2, 3, 4, 5, 6]
    );
    // All agree with the real suite size → gate passes.
    assert.deepEqual(checkDocsCounts(548, [{ file: 'x.md', text }]), []);
  });

  test('a stale number fails naming file:line, the claim and the real count', () => {
    const text = '2. `npm test` — 433 tests against a real PostgreSQL 16';
    const errors = checkDocsCounts(554, [{ file: 'README.md', text }]);
    assert.equal(errors.length, 1);
    assert.match(errors[0], /README\.md:1 claims 433 tests but this run executed 554/);
    assert.match(errors[0], /CI gate list/);
  });

  test('a split Tests: N/N header pair is caught even when the first half matches', () => {
    const text = '_Date: Tests: 554/548 green with a DB_';
    const errors = checkDocsCounts(554, [{ file: 'SESSION_NOTES.md', text }]);
    assert.equal(errors.length, 1);
    assert.match(errors[0], /SESSION_NOTES\.md:1 claims 548 tests but this run executed 554/);
    assert.match(errors[0], /2nd half/);
  });

  test('historical records are NOT current-state claims — they stay legal forever', () => {
    const text = [
      '504/504 tests, bundle budget OK (275.7/320 kB gz startup).',
      'absent. Production smoke + 433/433 tests pass.',
      '- Tests: +3 (lock SQL shape, dedup/broadcast params) → 367/367.',
      '  --noEmit + 522 node:test tests, 0 fail), npm run build,',
      'Guard: `tests/schemaSource.parity.test.ts` (3 tests: no inline DDL in',
      'flawless. +2 tests → 376/376.',
      '- Tests: +18 (damage-pool ledger, PI id uniqueness) → 340/340.',
    ].join('\n');
    assert.deepEqual(findCountClaims(text), []);
    // Even with a wildly different real count, nothing is flagged.
    assert.deepEqual(checkDocsCounts(9999, [{ file: 'SESSION_NOTES.md', text }]), []);
  });

  test('the real docs agree with each other on one current suite size', () => {
    // Live cross-doc consistency: every current-state claim in the three
    // docs must be the same number. (run_tests.mjs then pins that number
    // to the real suite size on every `npm test`.)
    const docs = DOCS_FILES.map((file) => ({
      file,
      text: fs.readFileSync(path.resolve(process.cwd(), file), 'utf8'),
    }));
    const claims = collectClaims(docs);
    // Sanity check that every doc still carries at least one current-state
    // claim; the count itself is not pinned (historical entries are reworded
    // as they age, and a doc may legitimately carry one or several).
    assert.ok(
      claims.length >= DOCS_FILES.length,
      `expected at least one current-state claim per doc, found ${claims.length}`
    );
    for (const file of DOCS_FILES) {
      assert.ok(
        claims.some((c) => c.file === file),
        `${file} no longer carries a current-state suite-size claim`
      );
    }
    const disagreements = claims.filter((c) => c.count !== claims[0].count);
    assert.deepEqual(
      disagreements.map((c) => `${c.file}:${c.line}=${c.count}`),
      [],
      `docs disagree about the suite size: ${claims
        .map((c) => `${c.file}:${c.line}=${c.count}`)
        .join(', ')}`
    );
  });
});

describe('docs-count gate — screen-count claims', () => {
  test('every screen-tally phrasing is classified (total / table / pinned-elsewhere)', () => {
    const text = [
      '- **All 50 feature screens pinned** — a coverage table', // total
      '- **Feature-screen coverage (audit, all 50 screens)** — a `SCREEN_SURFACE_PINS`', // total
      '  table pins the 41 screens not covered above (the other 9 are pinned by the dedicated', // table + pinned
      '  (2) NEW — all 50 screens under client/src/features are pinned: a', // total
      '  SCREEN_SURFACE_PINS table (41 screens) + the 9 pinned above; an unpinned', // table + pinned
    ].join('\n');

    const claims = findScreenClaims(text, 'x.md');
    assert.deepEqual(
      claims.map((c) => `${c.line}:${c.kind}=${c.count}`),
      [
        '1:total=50',
        '2:total=50',
        '3:table=41',
        '3:pinnedElsewhere=9',
        '4:total=50',
        '5:table=41',
        '5:pinnedElsewhere=9',
      ]
    );
    const real = { total: 50, table: 41, pinnedElsewhere: 9 };
    assert.deepEqual(checkScreenClaims([{ file: 'x.md', text }], real), []);
  });

  test('a screen added without updating the docs fails the claim check', () => {
    const text = '- **All 50 feature screens pinned**';
    const errors = checkScreenClaims([{ file: 'README.md', text }], {
      total: 51,
      table: 42,
      pinnedElsewhere: 9,
    });
    assert.equal(errors.length, 1);
    assert.match(errors[0], /README\.md:1 claims 50 total screens but the real count is 51/);
  });

  test('reclassifying a screen (table <-> pinned-elsewhere) fails the split claims', () => {
    const text = '  table pins the 41 screens not covered above (the other 9 are pinned';
    const errors = checkScreenClaims([{ file: 'handoff.md', text }], {
      total: 50,
      table: 42,
      pinnedElsewhere: 8,
    });
    assert.equal(errors.length, 2);
    assert.match(errors[0], /claims 41 table screens but the real count is 42/);
    assert.match(errors[1], /claims 9 pinnedElsewhere screens but the real count is 8/);
  });
});

/** A summary shaped like the one scripts/run_tests.mjs writes per shard. */
function summary(shard: number, tests: number, overrides: Record<string, number> = {}) {
  return { shard, tests, pass: tests, fail: 0, cancelled: 0, skipped: 0, ...overrides };
}

/** Write one JSON summary per entry into a throwaway directory. */
function summariesDir(summaries: ReturnType<typeof summary>[]): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'docs-count-gate-'));
  summaries.forEach((entry, index) => {
    fs.writeFileSync(path.join(dir, `shard-${index}.json`), JSON.stringify(entry), 'utf8');
  });
  return dir;
}

describe('docs-count gate — shard aggregation (scripts/docsCountGate.ts)', () => {
  const clean = [534, 560, 623, 544, 595, 497];

  test('six clean summaries pass and their counts are summed', () => {
    const dir = summariesDir(clean.map((tests, index) => summary(index + 1, tests)));
    try {
      const summaries = readSummaries(dir);
      assert.equal(summaries.length, EXPECTED_SHARDS);
      const totals = aggregate(summaries);
      assert.deepEqual(totals, { tests: 3353, pass: 3353, cancelled: 0, skipped: 0 });
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  test('five summaries are refused — a missing shard is not a smaller suite', () => {
    const dir = summariesDir(clean.slice(0, 5).map((tests, index) => summary(index + 1, tests)));
    try {
      assert.throws(() => readSummaries(dir), /expected 6 shard summaries, found 5/);
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  test('a shard reporting a failure is refused and names the shard', () => {
    const summaries = clean.map((tests, index) => summary(index + 1, tests));
    summaries[3] = summary(4, 544, { pass: 543, fail: 1 });
    assert.throws(() => aggregate(summaries), /shard 4 reported 1 failure\(s\)/);
  });

  test('a shard reporting a cancelled test is refused, not counted as a pass', () => {
    const summaries = clean.map((tests, index) => summary(index + 1, tests));
    summaries[1] = summary(2, 560, { pass: 558, cancelled: 2 });
    assert.throws(
      () => aggregate(summaries),
      /shard 2 cancelled 2 test\(s\) - a test that never ran is not a pass/
    );
  });
});
