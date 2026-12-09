/**
 * Shard-plan drift guard (scripts/check_shard_drift.ts).
 *
 * `check:shard-plan` proves the plan is complete and reproducible; it cannot see
 * the duration table age, or the allocation drift out of balance as suites grow.
 * Those are the two failures this monthly guard exists for, so these tests pin
 * the window, the ratio and the real files.
 */
import { test, describe } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';

import { MAX_AGE_DAYS, MAX_RATIO, driftProblems } from '../scripts/check_shard_drift';

const today = new Date('2026-12-09T00:00:00Z');
const plan = (totals: number[]) => ({
  shardCount: totals.length,
  shards: totals.map((totalMs, index) => ({ shard: index + 1, files: [], totalMs })),
});

describe('shard drift guard — staleness', () => {
  test('a table measured inside the window passes', () => {
    assert.deepEqual(driftProblems({ plan: plan([1000, 1000]), measuredAt: '2026-12-09', today }), []);
    assert.deepEqual(driftProblems({ plan: plan([1000, 1000]), measuredAt: '2026-09-11', today }), [], '89 days');
  });

  test('a table older than the window fails and names the age', () => {
    const problems = driftProblems({ plan: plan([1000, 1000]), measuredAt: '2026-09-09', today });
    assert.equal(problems.length, 1);
    assert.match(problems[0], new RegExp(`${MAX_AGE_DAYS + 1} days`));
  });

  test('a missing or unreadable date fails', () => {
    assert.match(driftProblems({ plan: plan([1000, 1000]), measuredAt: null, today })[0], /no measuredAt date/);
    assert.match(driftProblems({ plan: plan([1000, 1000]), measuredAt: '9 Dec 2026', today })[0], /YYYY-MM-DD/);
  });
});

describe('shard drift guard — balance', () => {
  test('an even split passes and a lopsided one fails', () => {
    assert.deepEqual(driftProblems({ plan: plan([1000, 1400]), measuredAt: '2026-12-09', today }), []);
    const problems = driftProblems({ plan: plan([1000, 1600]), measuredAt: '2026-12-09', today });
    assert.equal(problems.length, 1);
    assert.match(problems[0], /heaviest shard is 1\.60x the lightest/);
  });

  test('a plan with no shards or no totals fails', () => {
    assert.match(driftProblems({ plan: {}, measuredAt: '2026-12-09', today })[0], /holds no shards/);
    assert.match(
      driftProblems({ plan: plan([1000, 0]), measuredAt: '2026-12-09', today })[0],
      /no measured total/
    );
  });
});

describe('shard drift guard — this repository', () => {
  test('the committed plan and table are current', () => {
    const table = JSON.parse(readFileSync('scripts/testDurations.json', 'utf8'));
    const committed = JSON.parse(readFileSync('scripts/testShardPlan.json', 'utf8'));
    assert.deepEqual(
      driftProblems({ plan: committed, measuredAt: table.measuredAt ?? null, today: new Date() }),
      []
    );
  });
});
