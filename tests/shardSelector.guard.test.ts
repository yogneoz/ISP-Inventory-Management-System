/**
 * A local shard runs the same files as its CI shard.
 *
 * CI sets TEST_SHARD=N/M and the runner reads scripts/testShardPlan.json.
 * Before this, a local run could only be the whole suite (~25 minutes), so a
 * failing shard was reproduced by pushing. `npm test -- --shard 2/6` now names
 * the shard on the command line and goes through the same plan, so a local
 * shard and the CI shard execute the same file list — not a second, drifting
 * grouping.
 *
 * Three properties are proven:
 *   1. both spellings (`--shard 2/6`, `--shard=2/6`) and TEST_SHARD parse to
 *      the same spec, and the command line wins over the environment;
 *   2. an out-of-range or malformed spec is refused, not silently ignored;
 *   3. every shard's file list is the plan's list, and the shards together
 *      cover every test file exactly once — the property the plan gate checks.
 */
import { test, describe } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { resolveShardSpec } from '../scripts/run_tests.mjs';
import { listTestFiles, shardFilesFor } from '../scripts/testShardPlan.mjs';

const ROOT = process.cwd();
const PLAN = JSON.parse(fs.readFileSync(path.join(ROOT, 'scripts', 'testShardPlan.json'), 'utf8'));

describe('the local shard selector', () => {
  test('both spellings and TEST_SHARD name the same shard', () => {
    assert.equal(resolveShardSpec(['--shard', '2/6'], {}), '2/6');
    assert.equal(resolveShardSpec(['--shard=2/6'], {}), '2/6');
    assert.equal(resolveShardSpec([], { TEST_SHARD: '2/6' }), '2/6');
    // The command line is what the person at the keyboard just typed.
    assert.equal(resolveShardSpec(['--shard', '3/6'], { TEST_SHARD: '2/6' }), '3/6');
    assert.equal(resolveShardSpec([], {}), '');
  });

  test('an out-of-range or malformed shard is refused', () => {
    for (const spec of ['7/6', '0/6', '2', 'a/b', '2/6/1']) {
      assert.throws(() => resolveShardSpec(['--shard', spec], {}), /invalid shard/);
    }
    assert.throws(() => resolveShardSpec(['--watch'], {}), /unknown test runner argument/);
    assert.throws(() => resolveShardSpec(['--shard'], {}), /invalid shard/);
  });

  test('every shard runs the plan\u2019s files and the shards cover the suite once', () => {
    const allFiles = listTestFiles(ROOT);
    const seen: string[] = [];
    assert.equal(PLAN.shardCount, 6);
    for (let shard = 1; shard <= PLAN.shardCount; shard += 1) {
      const expected = PLAN.shards.find((entry: { shard: number }) => entry.shard === shard).files;
      assert.deepEqual(shardFilesFor(ROOT, `${shard}/6`), expected, `shard ${shard}/6 file list`);
      seen.push(...expected);
    }
    assert.equal(seen.length, allFiles.length);
    assert.deepEqual([...seen].sort(), allFiles);
  });
});
