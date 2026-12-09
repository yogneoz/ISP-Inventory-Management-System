/**
 * Worklist A8 — local CI truth.
 *
 * `npm run ci:local` exists so a change can be validated without a GitHub
 * token, but a runner whose steps drift from the workflow is worse than none:
 * it reports a green the workflow would not give. These tests pin the invariants
 * that can be checked without running the jobs:
 *
 *   1. it lists the workflow's local jobs, and a workflow job it does not
 *      cover must be a documented decision (not silently ignored);
 *   2. every command it would run is still a command in `.github/workflows/ci.yml`;
 *   3. job selection is strict — an unknown name fails instead of silently
 *      running everything or nothing;
 *   4. a run where every job is skipped is an error, not a green;
 *   5. the workflow and the runner run the same steps in BOTH directions
 *      (scripts/check_ci_parity.ts; the two allowlists live there).
 */
import { test, describe } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { spawnSync } from 'node:child_process';

import { CI_ONLY_JOBS, parityProblems } from '../scripts/check_ci_parity';

const WORKFLOW = readFileSync('.github/workflows/ci.yml', 'utf8');

function listOutput(): string {
  const run = spawnSync(process.execPath, ['scripts/ci_local.mjs', '--list'], { encoding: 'utf8' });
  assert.equal(run.status, 0, run.stderr);
  return run.stdout;
}

function commands(output: string): string[] {
  return output
    .split('\n')
    .filter((line) => line.startsWith('  $ '))
    .map((line) => line.slice(4).replace(/\s+\[opt-in\]$/, '').trim());
}

describe('local CI runner (A8)', () => {
  test('lists exactly the workflow jobs', () => {
    const output = listOutput();
    const jobLines = output.split('\n').filter((line) => /\(workflow: [a-z-]+\)/.test(line));
    assert.deepEqual(
      jobLines.map((line) => line.split(' ')[0]),
      ['static-checks', 'mobile-expo', 'partition-window', 'build-and-boot-timing', 'test-suite']
    );
    for (const job of jobLines) {
      const workflowJob = job.match(/\(workflow: ([a-z-]+)\)/)?.[1];
      assert.ok(workflowJob, `job line names its workflow job: ${job}`);
    }
  });

  test('every command it runs is a command in ci.yml', () => {
    const listed = commands(listOutput());
    assert.ok(listed.length >= 10, `expected the four jobs' commands, got ${listed.length}`);
    const missing = listed.filter((command) => !WORKFLOW.includes(command));
    assert.deepEqual(missing, [], `commands missing from ci.yml: ${missing.join(' | ')}`);
  });

  test('every workflow job the runner covers exists in ci.yml', () => {
    const output = listOutput();
    for (const job of ['static-checks', 'mobile-expo', 'partition-window', 'build-and-boot-timing', 'test-suite']) {
      assert.match(WORKFLOW, new RegExp(`\\n  ${job}:`), `ci.yml declares the ${job} job`);
      assert.match(output, new RegExp(`^${job} \\(workflow: ${job}\\)`, 'm'));
    }
  });

  test('a workflow job with no local counterpart must be a documented decision', () => {
    const jobsSection = WORKFLOW.slice(WORKFLOW.indexOf('\njobs:'));
    const workflowJobs = [...jobsSection.matchAll(/^  ([a-z][a-z-]*):$/gm)].map((match) => match[1]);
    assert.ok(workflowJobs.length >= 5, `parsed ${workflowJobs.length} workflow jobs`);
    const localJobs = listOutput()
      .split('\n')
      .filter((line) => /\(workflow: [a-z-]+\)/.test(line))
      .map((line) => line.split(' ')[0]);
    const uncovered = workflowJobs.filter((job) => !localJobs.includes(job) && !(job in CI_ONLY_JOBS));
    assert.deepEqual(uncovered, [],
      `workflow jobs with no local runner and no documented reason: ${uncovered.join(', ')}`);
    for (const job of Object.keys(CI_ONLY_JOBS)) {
      assert.ok(workflowJobs.includes(job), `${job} is still a workflow job (allowlist entry is stale)`);
    }
  });

  test('the runner does not leak NODE_ENV from .env into the steps', () => {
    // `vite build` with NODE_ENV=development emits the React development bundle
    // (measured 420.5 kB startup vs 324.1 kB production). CI has no .env, so the
    // local runner must not supply one.
    const run = spawnSync(
      process.execPath,
      ['-e', "import('./scripts/ci_local.mjs').then((m) => console.log(JSON.stringify(Object.keys(m.BASE_ENV))))"],
      { encoding: 'utf8' }
    );
    assert.equal(run.status, 0, run.stderr);
    const keys = JSON.parse(run.stdout.trim());
    assert.ok(!keys.includes('NODE_ENV'), 'BASE_ENV must not carry NODE_ENV');
  });

  test('an unknown job name is refused, not ignored', () => {
    const run = spawnSync(process.execPath, ['scripts/ci_local.mjs', '--only', 'static-check'], {
      encoding: 'utf8',
    });
    assert.equal(run.status, 2);
    assert.match(run.stderr, /unknown job "static-check"/);
  });

  test('the workflow and the local runner run the same steps', () => {
    assert.deepEqual(parityProblems(WORKFLOW, listOutput()), []);
  });

  test('a workflow step with no local counterpart is reported', () => {
    const workflow = [
      'jobs:',
      '  static-checks:',
      '    steps:',
      '      - run: npm run check:no-inline-sql',
      '      - run: npm run check:brand-new-gate',
    ].join('\n');
    const local = [
      'static-checks (workflow: static-checks) — typecheck plus the gates',
      '  $ npm run check:no-inline-sql',
    ].join('\n');
    const problems = parityProblems(workflow, local);
    assert.equal(problems.length, 1, problems.join(' | '));
    assert.match(problems[0], /check:brand-new-gate/);
  });

  test('skipping every job is an error, not a pass', () => {
    const run = spawnSync(process.execPath, ['scripts/ci_local.mjs', '--skip', 'static-checks,mobile-expo,partition-window,build-and-boot-timing,test-suite'], {
      encoding: 'utf8',
    });
    assert.equal(run.status, 2);
    assert.match(run.stderr, /nothing to run/);
  });
});
