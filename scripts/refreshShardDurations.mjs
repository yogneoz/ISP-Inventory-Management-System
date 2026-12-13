/**
 * Refreshes scripts/testDurations.json from real CI shard timings.
 *
 * The plan is only as good as the numbers behind it. `npm run test:durations`
 * measures them on one developer machine, in one process, against one database;
 * the shards run six VMs with six databases, and the heaviest suites are exactly
 * the ones a workstation under-measures (it runs the files in parallel, CI runs
 * a shard's files in parallel against one server).
 *
 * Every shard now writes `shard-durations-<n>.json` and uploads it as an
 * artifact. This merges those files (per file, the slowest observation wins) and
 * rewrites the table:
 *
 *   gh run download <run-id> -p 'shard-durations-*' -D shard-timings
 *   npm run shards:refresh -- shard-timings
 *   npm run shards:build
 *   git add scripts/testDurations.json scripts/testShardPlan.json && git commit
 *
 * It refuses a table that does not cover every test file, because a file with no
 * duration silently leaves the plan and never runs in CI again.
 */
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { DURATIONS_FILE, coverageErrors, listTestFiles, readDurations } from './testShardPlan.mjs';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');

/** Every JSON file under `dir`, recursively (gh writes one subdirectory per artifact). */
function jsonFiles(dir) {
  const found = [];
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) found.push(...jsonFiles(full));
    else if (entry.name.endsWith('.json')) found.push(full);
  }
  return found.sort();
}

const dir = path.resolve(process.argv[2] || '');
if (!process.argv[2] || !fs.existsSync(dir) || !fs.statSync(dir).isDirectory()) {
  console.error('shards:refresh: pass the directory of downloaded shard-durations-*.json files');
  console.error('  gh run download <run-id> -p \'shard-durations-*\' -D shard-timings');
  console.error('  npm run shards:refresh -- shard-timings');
  process.exit(2);
}

const byFile = new Map();
let measuredAt = '';
let read = 0;
for (const file of jsonFiles(dir)) {
  let table;
  try {
    table = JSON.parse(fs.readFileSync(file, 'utf8'));
  } catch (error) {
    console.error(`shards:refresh: ${path.relative(dir, file)} is not readable JSON — ${error.message}`);
    process.exit(1);
  }
  if (!Array.isArray(table?.files)) continue;
  read += 1;
  if (typeof table.measuredAt === 'string' && table.measuredAt > measuredAt) measuredAt = table.measuredAt;
  for (const entry of table.files) {
    const name = String(entry?.file ?? '').split(String.fromCharCode(92)).join('/');
    const durationMs = Number(entry?.durationMs);
    if (!name || !Number.isFinite(durationMs) || durationMs < 0) continue;
    byFile.set(name, Math.max(byFile.get(name) ?? 0, durationMs));
  }
}

if (read === 0) {
  console.error(`shards:refresh: no shard duration table in ${dir}`);
  process.exit(1);
}

const testFiles = listTestFiles(root);
const problems = coverageErrors(testFiles, byFile);
if (problems.length > 0) {
  for (const problem of problems) console.error(`✖ ${problem}`);
  console.error('\nshards:refresh: refusing to write a table that does not cover every test file.');
  process.exit(1);
}

const files = [...byFile.entries()]
  .map(([file, durationMs]) => ({ file, durationMs: Math.round(durationMs) }))
  .sort((a, b) => (a.file < b.file ? -1 : a.file > b.file ? 1 : 0));
const table = { measuredAt: measuredAt || new Date().toISOString().slice(0, 10), files };
fs.writeFileSync(path.join(root, DURATIONS_FILE), JSON.stringify(table, null, 2) + '\n');

const totalMs = files.reduce((sum, entry) => sum + entry.durationMs, 0);
console.log(
  `shards:refresh: ${read} shard table(s) merged — ${files.length} file(s), ` +
    `${(totalMs / 1000).toFixed(1)} s measured (${table.measuredAt})`
);
const previous = readDurations(root);
const grew = files.filter((entry) => (previous.byFile.get(entry.file) ?? 0) > 0);
console.log(`shards:refresh: ${grew.length} file(s) already had a duration; the slowest observation won`);
console.log('next: npm run shards:build   (then commit scripts/testDurations.json and scripts/testShardPlan.json)');
