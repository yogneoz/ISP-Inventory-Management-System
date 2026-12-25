#!/usr/bin/env node
/**
 * Slowest test files report (2026-12-24).
 *
 * Reads scripts/testDurations.json and scripts/testShardPlan.json and prints
 * the slowest files, their shard, and how much measured time sits in the serial
 * database-exclusive phase versus the parallel body. Use it to decide what to
 * measure or optimise before running the whole 20+ minute suite.
 *
 *   npm run test:slowest
 *   npm run test:slowest -- --limit 10 --json
 *   npm run test:slowest -- --phase exclusive
 */
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { DURATIONS_FILE, PLAN_FILE } from './testShardPlan.mjs';
import { DB_EXCLUSIVE_FILES } from './testDbExclusive.mjs';

/** Sort measured files slowest first; ties break by path for determinism. */
export function topSlowest(files, limit = 20) {
  const clean = Array.isArray(files)
    ? files
        .map((entry) => ({ file: String(entry?.file || ''), durationMs: Number(entry?.durationMs) }))
        .filter((entry) => entry.file && Number.isFinite(entry.durationMs))
    : [];
  clean.sort((a, b) => b.durationMs - a.durationMs || (a.file < b.file ? -1 : a.file > b.file ? 1 : 0));
  const n = Number.isInteger(limit) && limit > 0 ? limit : 20;
  return clean.slice(0, n);
}

/** Totals, phase split and per-file shard mapping from the committed tables. */
export function summarizeDurations(table, plan) {
  const files = Array.isArray(table?.files) ? table.files : [];
  const totalMs = files.reduce((sum, entry) => sum + Number(entry?.durationMs || 0), 0);
  const exclusiveSet = new Set(DB_EXCLUSIVE_FILES);
  let exclusiveMs = 0;
  let parallelMs = 0;
  for (const entry of files) {
    const ms = Number(entry?.durationMs || 0);
    if (exclusiveSet.has(entry?.file)) exclusiveMs += ms;
    else parallelMs += ms;
  }
  const shardByFile = new Map();
  for (const shard of Array.isArray(plan?.shards) ? plan.shards : []) {
    for (const file of Array.isArray(shard?.files) ? shard.files : []) {
      shardByFile.set(file, Number(shard.shard));
    }
  }
  const shards = (Array.isArray(plan?.shards) ? plan.shards : []).map((shard) => ({
    shard: Number(shard.shard),
    files: Array.isArray(shard.files) ? shard.files.length : 0,
    totalMs: Number(shard.totalMs || 0),
  }));
  return {
    measuredAt: table?.measuredAt || null,
    fileCount: files.length,
    totalMs,
    exclusiveFileCount: files.filter((entry) => exclusiveSet.has(entry?.file)).length,
    exclusiveMs,
    parallelMs,
    shards,
    shardByFile,
  };
}

export function formatSlowestReport(table, plan, options = {}) {
  const summary = summarizeDurations(table, plan);
  const limit = options.limit || 20;
  const phase = options.phase || 'all';
  const exclusiveSet = new Set(DB_EXCLUSIVE_FILES);
  let files = Array.isArray(table?.files) ? table.files : [];
  if (phase === 'exclusive') files = files.filter((entry) => exclusiveSet.has(entry.file));
  else if (phase === 'parallel') files = files.filter((entry) => !exclusiveSet.has(entry.file));
  const rows = topSlowest(files, limit).map((entry) => ({
    ...entry,
    shard: summary.shardByFile.get(entry.file) || null,
    phase: exclusiveSet.has(entry.file) ? 'exclusive' : 'parallel',
  }));
  const lines = [];
  lines.push(
    `slowest tests: ${summary.fileCount} files measured (${(summary.totalMs / 60000).toFixed(1)} min of file time), ` +
      `table dated ${summary.measuredAt || 'unknown'}`
  );
  lines.push(
    `phase time: exclusive ${(summary.exclusiveMs / 1000).toFixed(1)} s across ${summary.exclusiveFileCount} file(s) ` +
      `(runs serially), parallel ${(summary.parallelMs / 1000).toFixed(1)} s; ` +
      `shards: ${summary.shards.map((s) => `#${s.shard} ${(s.totalMs / 1000).toFixed(1)} s (${s.files} files)`).join(', ')}`
  );
  if (rows.length === 0) {
    lines.push(`no ${phase} files in the measured table`);
  } else {
    lines.push(`top ${rows.length} (${phase}):`);
    for (const row of rows) {
      lines.push(
        `  ${(row.durationMs / 1000).toFixed(1).padStart(6)} s  shard ${row.shard ?? '-'}  ${row.phase.padEnd(9)}  ${row.file}`
      );
    }
  }
  return lines.join('\n');
}

function main() {
  const args = process.argv.slice(2);
  const options = { limit: 20, phase: 'all', json: false };
  for (let i = 0; i < args.length; i += 1) {
    if (args[i] === '--json') options.json = true;
    else if (args[i] === '--limit') options.limit = Number(args[++i]);
    else if (args[i] === '--phase') options.phase = String(args[++i] || 'all');
    else if (args[i] === '--help') {
      console.log('Usage: npm run test:slowest -- [--limit N] [--phase all|exclusive|parallel] [--json]');
      return;
    } else {
      console.error(`slowest tests: unknown argument "${args[i]}"`);
      process.exit(2);
    }
  }
  if (!['all', 'exclusive', 'parallel'].includes(options.phase)) {
    console.error(`slowest tests: --phase must be all, exclusive or parallel (got "${options.phase}")`);
    process.exit(2);
  }
  const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
  const table = JSON.parse(fs.readFileSync(path.join(root, DURATIONS_FILE), 'utf8'));
  const plan = JSON.parse(fs.readFileSync(path.join(root, PLAN_FILE), 'utf8'));
  if (options.json) {
    const summary = summarizeDurations(table, plan);
    const exclusiveSet = new Set(DB_EXCLUSIVE_FILES);
    const files = (table.files || [])
      .filter((entry) => options.phase === 'all' || (options.phase === 'exclusive') === exclusiveSet.has(entry.file))
      .sort((a, b) => b.durationMs - a.durationMs);
    console.log(
      JSON.stringify(
        {
          measuredAt: summary.measuredAt,
          fileCount: summary.fileCount,
          totalMs: summary.totalMs,
          exclusiveMs: summary.exclusiveMs,
          parallelMs: summary.parallelMs,
          shards: summary.shards,
          slowest: topSlowest(files, options.limit).map((entry) => ({
            ...entry,
            shard: summary.shardByFile.get(entry.file) || null,
            phase: exclusiveSet.has(entry.file) ? 'exclusive' : 'parallel',
          })),
        },
        null,
        2
      )
    );
  } else {
    console.log(formatSlowestReport(table, plan, options));
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  main();
}
