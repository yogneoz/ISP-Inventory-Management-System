/**
 * Monthly guard: the shard plan is still the plan the suite needs.
 *
 * `check:shard-plan` proves the checked-in plan is complete and reproducible
 * from `scripts/testDurations.json`. It cannot see the two ways the plan goes
 * wrong over time: the duration table ages (a suite that got slower, or a
 * machine that got faster, moves the balance without changing a single file),
 * and the allocation drifts out of balance as suites grow. Neither is a bug in
 * a commit, so neither belongs in the push gate — a gate that fails on a week
 * nobody committed anything is a gate people learn to ignore.
 *
 * This runs monthly instead, and fails when:
 *
 *   1. the measurement is older than `MAX_AGE_DAYS` (90) — the table is a
 *      measurement, not a constant, and a year-old one describes a tree that no
 *      longer exists;
 *   2. the heaviest shard is more than `MAX_RATIO` (1.5x) the lightest, which is
 *      the wall-clock cost of a bad split: the matrix waits for its slowest
 *      shard while the other five idle.
 *
 *   npm run check:shard-drift
 *   npm run check:shard-drift -- --json
 */
import * as fs from 'node:fs';
import * as path from 'node:path';

/** How old the duration table may be before it describes a tree that is gone. */
export const MAX_AGE_DAYS = 90;

/** How far apart the heaviest and lightest shard may be before the split is wrong. */
export const MAX_RATIO = 1.5;

const DAY_MS = 24 * 60 * 60 * 1000;

export interface ShardPlan {
  shardCount?: number;
  totalMs?: number;
  shards?: { shard: number; files: string[]; totalMs: number }[];
}

export interface DriftInput {
  plan: ShardPlan;
  /** The date the duration table was measured, or null when it carries none. */
  measuredAt: string | null;
  today: Date;
}

/** Every reason the plan needs a measured run ([] = it is still current). */
export function driftProblems({ plan, measuredAt, today }: DriftInput): string[] {
  const problems: string[] = [];

  if (!measuredAt) {
    problems.push(
      'scripts/testDurations.json has no measuredAt date — run `npm run test:durations` and commit the table'
    );
  } else if (!/^\d{4}-\d{2}-\d{2}$/.test(measuredAt) || Number.isNaN(Date.parse(`${measuredAt}T00:00:00Z`))) {
    problems.push(`scripts/testDurations.json has "${measuredAt}" as measuredAt — use YYYY-MM-DD`);
  } else {
    const measured = Date.parse(`${measuredAt}T00:00:00Z`);
    const todayUtc = Date.UTC(today.getUTCFullYear(), today.getUTCMonth(), today.getUTCDate());
    const ageDays = Math.floor((todayUtc - measured) / DAY_MS);
    if (ageDays > MAX_AGE_DAYS) {
      problems.push(
        `the duration table was measured ${ageDays} days ago (${measuredAt}) — re-measure with ` +
          '`npm run test:durations`, rebuild with `npm run shards:build`, and commit both'
      );
    }
  }

  const shards = Array.isArray(plan.shards) ? plan.shards : [];
  if (shards.length === 0) {
    problems.push('scripts/testShardPlan.json holds no shards');
    return problems;
  }
  const totals = shards.map((shard) => Number(shard?.totalMs));
  if (totals.some((total) => !Number.isFinite(total) || total <= 0)) {
    problems.push('scripts/testShardPlan.json has a shard with no measured total — rebuild it with `npm run shards:build`');
    return problems;
  }
  const heaviest = Math.max(...totals);
  const lightest = Math.min(...totals);
  const ratio = heaviest / lightest;
  if (ratio > MAX_RATIO) {
    problems.push(
      `the heaviest shard is ${ratio.toFixed(2)}x the lightest (${(heaviest / 1000).toFixed(0)} s vs ` +
        `${(lightest / 1000).toFixed(0)} s) — re-measure and rebuild the plan`
    );
  }
  return problems;
}

function main(): void {
  const json = process.argv.includes('--json');
  const root = process.cwd();
  const plan = JSON.parse(fs.readFileSync(path.join(root, 'scripts/testShardPlan.json'), 'utf8')) as ShardPlan;
  const table = JSON.parse(fs.readFileSync(path.join(root, 'scripts/testDurations.json'), 'utf8')) as {
    measuredAt?: string;
  };
  const measuredAt = typeof table.measuredAt === 'string' ? table.measuredAt : null;
  const problems = driftProblems({ plan, measuredAt, today: new Date() });

  if (json) {
    console.log(JSON.stringify({ measuredAt, problems }, null, 2));
    if (problems.length > 0) process.exit(1);
    return;
  }
  if (problems.length === 0) {
    const totals = (plan.shards ?? []).map((shard) => Number(shard.totalMs));
    console.log(
      `✅ shard plan is current — measured ${measuredAt}, ` +
        `${(totals.reduce((sum, total) => sum + total, 0) / 1000).toFixed(1)} s across ${totals.length} shards, ` +
        `max/min ${(Math.max(...totals) / Math.min(...totals)).toFixed(2)}`
    );
    return;
  }
  console.error(`✖ shard plan drift: ${problems.length} problem(s):\n`);
  for (const problem of problems) console.error(`  ${problem}`);
  console.error(
    '\nThe plan is a measurement of this tree. Run `npm run test:durations` (a full measured run), ' +
      'then `npm run shards:build`, and commit both files.'
  );
  process.exit(1);
}

if (
  process.argv[1] &&
  path.resolve(process.argv[1]) === path.resolve(new URL(import.meta.url).pathname.replace(/^\/([A-Za-z]:)/, '$1'))
) {
  main();
}
