/**
 * CI guard: `npm run ci:local` and `.github/workflows/ci.yml` run the same steps.
 *
 * The local runner exists so a change can be validated without a GitHub token,
 * and a runner whose steps drift from the workflow is worse than none: it
 * reports a green the workflow would not give. `tests/ciLocal.test.ts` pins the
 * job list and the local→workflow direction. This guard is the other direction,
 * which is the one that rots silently — a step added to the workflow and not to
 * the runner is a gate every local run skips, and nobody notices until the push
 * goes red on something the developer believed they had checked.
 *
 * Two allowlists keep it honest, and both are decisions rather than silence:
 * `CI_ONLY_JOBS` for a job no local machine can reproduce (a Docker daemon, the
 * six-shard merge, the scheduled restore drill), and `CI_ONLY_STEPS` for a step
 * that would be wrong to run implicitly on a developer machine (a destructive
 * demo seed, a CI service-container preflight).
 *
 *   npm run check:ci-parity
 */
import * as fs from 'node:fs';
import * as path from 'node:path';
import { spawnSync } from 'node:child_process';

/** One `run:` command in a workflow, with the job it belongs to. */
export interface WorkflowStep {
  job: string;
  command: string;
}

/**
 * Workflow jobs the local runner deliberately does not reproduce, with the
 * reason. A job listed here is skipped in both directions.
 */
export const CI_ONLY_JOBS: Record<string, string> = {
  'docker-build':
    'needs a Docker daemon; it builds the Dockerfile a release uses and boots the image, which no local run can prove on a machine without Docker',
  'docs-count-gate':
    'merges the six shard summaries; locally test-suite runs the same docs gate over one run',
  'test-suite-unsharded':
    'scheduled job: the whole suite in one process against one database, to catch interactions the six shards hide; the local test-suite job already runs the full suite',
  'static-checks-windows':
    'runs the same steps as static-checks on windows-latest to catch path and CRLF assumptions; the local runner already runs on the developer platform',
  'restore-drill':
    'scheduled job: it seeds the demo database, takes a real backup and runs the drill with --boot; tests/restoreDrill.test.ts drives the same script locally',
};

/**
 * Workflow steps that must not run inside `ci:local`, with the reason. Matched
 * by prefix, so a step whose arguments change stays covered.
 */
export const CI_ONLY_STEPS: Record<string, string> = {
  'npm ci':
    'the local tree is already installed; a reinstall proves npm, not the change',
  'psql "$DATABASE_URL"':
    'the local runner applies the schema inside the job that needs it (partition_alarm.sh, verify_fresh_install.mjs, run_tests.mjs)',
  'npm run check:redis':
    'the local runner uses the Redis named by .env; the preflight exists to fail a broken CI service container',
  'npm run verify:permissions-fanout':
    'needs two OS processes and a real Redis; run it on demand with npm run verify:permissions-fanout',
  'npm run setup:pg -- --force --skip-backup-check':
    'destructive demo seed; never run implicitly on a developer machine',
  'npm run check:control-agreement':
    'reads the demo database the seed above creates',
  'npx tsx scripts/seedShardCalendar.ts':
    "seeds a shard's own CI database; locally the suite seeds its own calendar",
};

/** Collapse whitespace so a re-indented step is still the same command. */
export function normalize(command: string): string {
  return command.replace(/\s+/g, ' ').trim();
}

/**
 * Every `run:` command in a workflow file, in file order. Hand-parsed because
 * the repository has no YAML dependency and this needs two things only: the job
 * a step belongs to, and the command it runs.
 */
export function workflowSteps(text: string): WorkflowStep[] {
  const steps: WorkflowStep[] = [];
  const lines = text.split(/\r?\n/);
  let inJobs = false;
  let job = '';
  for (let index = 0; index < lines.length; index += 1) {
    const line = lines[index];
    if (/^jobs:\s*$/.test(line)) {
      inJobs = true;
      continue;
    }
    if (!inJobs) continue;
    if (/^\S/.test(line)) {
      inJobs = false;
      continue;
    }
    const jobMatch = /^ {2}([A-Za-z][\w-]*):\s*$/.exec(line);
    if (jobMatch) {
      job = jobMatch[1];
      continue;
    }
    const runMatch = /^\s*(?:-\s*)?run:\s*(.*)$/.exec(line);
    if (!runMatch) continue;
    const value = runMatch[1].trim();
    if (value === '|' || value === '>' || value === '|-' || value === '>-') {
      const indent = line.length - line.trimStart().length;
      const block: string[] = [];
      for (let next = index + 1; next < lines.length; next += 1) {
        const candidate = lines[next];
        if (candidate.trim() === '') continue;
        const candidateIndent = candidate.length - candidate.trimStart().length;
        if (candidateIndent <= indent) break;
        block.push(candidate.trim());
        index = next;
      }
      steps.push({ job, command: block.join(' ') });
    } else if (value) {
      steps.push({ job, command: value });
    }
  }
  return steps;
}

/** The commands `node scripts/ci_local.mjs --list` prints. */
export function localCommands(list: string): string[] {
  return list
    .split(/\r?\n/)
    .filter((line) => line.startsWith('  $ '))
    .map((line) => line.slice(4).replace(/\s+\[opt-in\]$/, '').trim());
}

/** Every step one side runs and the other does not ([] = they agree). */
export function parityProblems(workflowText: string, localList: string): string[] {
  const problems: string[] = [];
  const local = new Set(localCommands(localList).map(normalize));
  const workflow = workflowSteps(workflowText);
  const covered = new Set<string>();
  const allowlisted = (command: string): boolean =>
    Object.keys(CI_ONLY_STEPS).some((prefix) => command.startsWith(normalize(prefix)));

  for (const step of workflow) {
    if (step.job in CI_ONLY_JOBS) continue;
    const command = normalize(step.command);
    covered.add(command);
    if (local.has(command) || allowlisted(command)) continue;
    problems.push(`ci.yml runs "${command}" in ${step.job}, and ci:local has no step for it`);
  }
  for (const command of local) {
    if (covered.has(command) || allowlisted(command)) continue;
    problems.push(`ci:local runs "${command}", which no workflow job runs`);
  }
  return problems;
}

function main(): void {
  const root = process.cwd();
  const workflow = fs.readFileSync(path.join(root, '.github', 'workflows', 'ci.yml'), 'utf8');
  const run = spawnSync(process.execPath, ['scripts/ci_local.mjs', '--list'], {
    cwd: root,
    encoding: 'utf8',
  });
  if (run.status !== 0) {
    console.error(`✖ ci parity: ci_local.mjs --list failed\n${run.stderr || run.stdout}`);
    process.exit(1);
  }
  const problems = parityProblems(workflow, run.stdout);
  if (problems.length > 0) {
    console.error(`✖ ci parity: ${problems.length} step(s) differ:\n`);
    for (const problem of problems) console.error(`  ${problem}`);
    console.error(
      '\nAdd the step to scripts/ci_local.mjs, or record why it cannot run locally in ' +
        'CI_ONLY_JOBS / CI_ONLY_STEPS in scripts/check_ci_parity.ts.'
    );
    process.exit(1);
  }
  const steps = workflowSteps(workflow).length;
  const local = localCommands(run.stdout).length;
  console.log(`✅ ci parity — ${steps} workflow step(s) and ${local} local command(s) agree.`);
}

if (
  process.argv[1] &&
  path.resolve(process.argv[1]) === path.resolve(new URL(import.meta.url).pathname.replace(/^\/([A-Za-z]:)/, '$1'))
) {
  main();
}
