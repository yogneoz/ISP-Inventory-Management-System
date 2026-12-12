/**
 * Docs-count gate: sum the shard summaries, then check the docs against it.
 *
 * The test matrix uploads one summary per shard, so the real suite size is
 * their sum, and every current-state claim in the project docs must equal it.
 * Both halves run here, in one committed file.
 *
 * This used to be an inline `node -e '...'` string in ci.yml. A single
 * apostrophe inside one of its messages closed the shell string early, so node
 * received a truncated script and the gate died with
 * `SyntaxError: Expected ',', got '<eof>'` before it summed anything. A
 * committed script has no shell quoting to break, and the total no longer
 * travels through `$(...)` into a second command.
 *
 * Usage: node scripts/docsCountGate.ts [summariesDir]
 */
import * as fs from 'node:fs';
import * as path from 'node:path';
import { fileURLToPath } from 'node:url';
import { DOCS_FILES, checkDocsCounts } from './docsTestCounts.ts';

/** One shard's summary, as scripts/run_tests.mjs writes it. */
export interface ShardSummary {
  shard: number;
  tests: number;
  pass: number;
  fail: number;
  cancelled?: number;
  skipped: number;
}

/** Summed totals over every shard. */
export interface GateTotals {
  tests: number;
  pass: number;
  cancelled: number;
  skipped: number;
}

/** The matrix runs six shards; a summary per shard must arrive. */
export const EXPECTED_SHARDS = 6;

/** Read every summary in `dir`, refusing a count other than the matrix size. */
export function readSummaries(dir: string): ShardSummary[] {
  const files = fs.readdirSync(dir).filter((name) => name.endsWith('.json'));
  if (files.length !== EXPECTED_SHARDS) {
    throw new Error(`expected ${EXPECTED_SHARDS} shard summaries, found ${files.length}`);
  }
  return files.map(
    (name) => JSON.parse(fs.readFileSync(path.join(dir, name), 'utf8')) as ShardSummary
  );
}

/** Sum the shards, refusing a failed shard or a cancelled test. */
export function aggregate(summaries: ShardSummary[]): GateTotals {
  const totals: GateTotals = { tests: 0, pass: 0, cancelled: 0, skipped: 0 };
  for (const summary of summaries) {
    if (summary.fail !== 0) {
      throw new Error(`shard ${summary.shard} reported ${summary.fail} failure(s)`);
    }
    if ((summary.cancelled ?? 0) !== 0) {
      throw new Error(
        `shard ${summary.shard} cancelled ${summary.cancelled} test(s) ` +
          `- a test that never ran is not a pass`
      );
    }
    totals.tests += summary.tests;
    totals.pass += summary.pass;
    totals.cancelled += summary.cancelled ?? 0;
    totals.skipped += summary.skipped;
  }
  return totals;
}

/** CLI entry: node scripts/docsCountGate.ts [summariesDir] */
if ((process.argv[1] ?? '').endsWith('docsCountGate.ts')) {
  const dir = process.argv[2] ?? 'test-summaries';
  let shards = 0;
  let totals: GateTotals = { tests: 0, pass: 0, cancelled: 0, skipped: 0 };
  try {
    const summaries = readSummaries(dir);
    shards = summaries.length;
    totals = aggregate(summaries);
  } catch (error) {
    console.error(`docs-count gate: ${(error as Error).message}`);
    process.exit(1);
  }
  console.error(
    `docs-count gate: ${shards} shards, ${totals.tests} tests, ${totals.pass} pass, ` +
      `${totals.cancelled} cancelled, ${totals.skipped} skipped`
  );

  const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
  const docs = DOCS_FILES.map((file) => ({
    file,
    text: fs.readFileSync(path.join(root, file), 'utf8'),
  }));
  const errors = checkDocsCounts(totals.tests, docs);
  if (errors.length > 0) {
    console.error(
      `\ndocs-count gate: ${errors.length} stale test-count claim(s) vs the real suite size of ${totals.tests}:\n`
    );
    for (const error of errors) console.error(`  x ${error}`);
    console.error(
      '\nUpdate each number (SESSION_NOTES header + "suite now" bullets, README CI bullet, handoff tree + gate list).'
    );
    process.exit(1);
  }
  console.log(
    `docs-count gate: ${DOCS_FILES.length} docs scanned - every current-state test count matches ${totals.tests}.`
  );
}
