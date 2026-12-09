/**
 * CI guard: the Node version is named in four places, and they must agree.
 *
 * `.nvmrc` is what a developer's shell reads, `engines.node` is what npm refuses
 * to install outside, the `Dockerfile` is what production runs, and every
 * `node-version:` in `.github/workflows/*.yml` is what CI proves the change on.
 * The December 2026 toolchain work set all four by hand; nothing kept them equal
 * afterwards. A bump that updates one and forgets the rest passes every other
 * gate, because each file is valid on its own — and the release then runs a Node
 * that no test in this repository executed.
 *
 * The Dockerfile is checked harder than the rest: a floating tag
 * (`node:24-alpine`) moves across Node minors between two releases, which is the
 * failure the pin exists to prevent, so a tag without a patch number fails here.
 *
 *   npm run check:toolchain            # report; exit 1 on a disagreement
 *   npm run check:toolchain -- --json
 *
 * What it is not: a check that the installed Node equals the pin. `engines`
 * already refuses an install outside the range, and CI installs what the
 * workflow names — this guard is about the four declarations, not the machine.
 */
import * as fs from 'node:fs';
import * as path from 'node:path';

/** One place that names a Node version, and the major it names. */
export interface ToolchainSource {
  /** Repo-relative file the value came from. */
  file: string;
  /** What the file says, verbatim. */
  value: string;
  /** The Node major it names, or null when the value cannot be read. */
  major: number | null;
}

export interface ToolchainReport {
  sources: ToolchainSource[];
  problems: string[];
}

/** The major a version string names: `24`, `v24.22.3`, `24.x`. */
export function majorOf(value: string): number | null {
  const match = /^v?(\d+)(?:\.\d+){0,2}(?:\.x)?$/.exec(value.trim());
  return match ? Number(match[1]) : null;
}

/** The first non-comment line of `.nvmrc`. */
export function parseNvmrc(text: string): string | null {
  for (const line of text.split(/\r?\n/)) {
    const value = line.trim();
    if (value && !value.startsWith('#')) return value;
  }
  return null;
}

/**
 * The major `engines.node` names, plus the exclusive upper bound when it has
 * one. `>=24 <25` names one major; `>=24` alone would allow 25 tomorrow.
 */
export function parseEnginesNode(range: string): { major: number | null; upper: number | null } {
  const lower = /(?:^|[\s|])(?:\^|~|>=|=)?v?(\d+)/.exec(range.trim());
  const upper = /<\s*(\d+)/.exec(range);
  return { major: lower ? Number(lower[1]) : null, upper: upper ? Number(upper[1]) : null };
}

/** Every `FROM node:<tag>` in the Dockerfile, in file order. */
export function parseDockerfileTags(text: string): string[] {
  return [...text.matchAll(/^\s*FROM\s+node:(\S+)/gim)].map((match) => match[1]);
}

/** Every `node-version:` value in a workflow file. */
export function parseWorkflowNodeVersions(text: string): string[] {
  return [...text.matchAll(/^\s*node-version:\s*['"]?([^'"\s#]+)['"]?/gm)].map((match) => match[1]);
}

/** Read the four declarations under `root` and report every disagreement. */
export function checkToolchain(root: string): ToolchainReport {
  const problems: string[] = [];
  const sources: ToolchainSource[] = [];
  const read = (file: string): string | null => {
    try {
      return fs.readFileSync(path.join(root, file), 'utf8');
    } catch {
      return null;
    }
  };

  const nvmrc = read('.nvmrc');
  const nvmrcValue = nvmrc === null ? null : parseNvmrc(nvmrc);
  const nvmrcMajor = nvmrcValue === null ? null : majorOf(nvmrcValue);
  if (nvmrc === null) {
    problems.push('.nvmrc is missing — it is the version a developer shell reads');
  } else if (nvmrcValue === null || nvmrcMajor === null) {
    problems.push(`.nvmrc does not name a Node version ("${nvmrcValue ?? ''}")`);
  } else {
    sources.push({ file: '.nvmrc', value: nvmrcValue, major: nvmrcMajor });
  }

  const manifestText = read('package.json');
  if (manifestText === null) {
    problems.push('package.json is missing');
  } else {
    const engines = JSON.parse(manifestText)?.engines?.node;
    if (typeof engines !== 'string') {
      problems.push('package.json has no engines.node — npm would install this tree on any Node');
    } else {
      const { major, upper } = parseEnginesNode(engines);
      if (major === null) {
        problems.push(`package.json engines.node "${engines}" does not name a major`);
      } else {
        sources.push({ file: 'package.json engines.node', value: engines, major });
        if (upper !== null && upper !== major + 1) {
          problems.push(
            `package.json engines.node "${engines}" spans ${upper - major} majors — the pin is one major, so the upper bound must be <${major + 1}`
          );
        }
      }
    }
  }

  const dockerfile = read('Dockerfile');
  const tags = dockerfile === null ? [] : parseDockerfileTags(dockerfile);
  if (dockerfile === null) {
    problems.push('Dockerfile is missing');
  } else if (tags.length === 0) {
    problems.push('Dockerfile has no `FROM node:` stage');
  }
  for (const tag of tags) {
    const version = /^(\d+\.\d+\.\d+)/.exec(tag)?.[1] ?? null;
    if (version === null) {
      sources.push({ file: 'Dockerfile', value: tag, major: majorOf(tag) });
      problems.push(
        `Dockerfile uses node:${tag} — a floating tag moves across Node minors; pin major.minor.patch`
      );
      continue;
    }
    sources.push({ file: 'Dockerfile', value: tag, major: majorOf(version) });
  }

  const workflowDir = path.join(root, '.github', 'workflows');
  const workflowFiles = fs.existsSync(workflowDir)
    ? fs
        .readdirSync(workflowDir)
        .filter((name) => name.endsWith('.yml') || name.endsWith('.yaml'))
        .sort()
    : [];
  if (workflowFiles.length === 0) problems.push('.github/workflows holds no workflow file');
  for (const name of workflowFiles) {
    const text = read(path.join('.github', 'workflows', name)) ?? '';
    for (const value of parseWorkflowNodeVersions(text)) {
      const major = majorOf(value);
      sources.push({ file: `.github/workflows/${name}`, value, major });
      if (major === null) {
        problems.push(`.github/workflows/${name} has node-version: ${value}, which names no major`);
      }
    }
  }

  const majors = [...new Set(sources.map((source) => source.major).filter((major): major is number => major !== null))];
  if (majors.length > 1) {
    const detail = sources.map((source) => `${source.file} = ${source.value}`).join(', ');
    problems.push(`the Node major disagrees across the toolchain: ${detail}`);
  }
  return { sources, problems };
}

function main(): void {
  const json = process.argv.includes('--json');
  const report = checkToolchain(process.cwd());
  if (json) {
    console.log(JSON.stringify(report, null, 2));
    if (report.problems.length > 0) process.exit(1);
    return;
  }
  if (report.problems.length === 0) {
    const majors = [...new Set(report.sources.map((source) => source.major))];
    console.log(
      `✅ toolchain agrees — Node ${majors.join('/')} across ${report.sources.length} declaration(s).`
    );
    for (const source of report.sources) console.log(`   ${source.file} → ${source.value}`);
    return;
  }
  console.error(`✖ toolchain: ${report.problems.length} problem(s):\n`);
  for (const problem of report.problems) console.error(`  ${problem}`);
  console.error(
    '\nMove .nvmrc, engines.node, the Dockerfile tag and every workflow node-version in one commit, ' +
      'then run `npm test` on the new version before the release build.'
  );
  process.exit(1);
}

if (
  process.argv[1] &&
  path.resolve(process.argv[1]) === path.resolve(new URL(import.meta.url).pathname.replace(/^\/([A-Za-z]:)/, '$1'))
) {
  main();
}
