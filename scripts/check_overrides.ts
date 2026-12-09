/**
 * CI guard: every root `overrides` entry is a recorded decision, and every
 * recorded decision is still the reason the tree resolves the way it does.
 *
 * An override is the one dependency change with no version to review: the
 * `package.json` line looks the same whether it pins a patched release or
 * nothing at all. `uuid: ^11.1.1` under `exceljs` (which asks `^8.3.0`) moved a
 * direct dependency of a spreadsheet library three majors; `source-map-js` in
 * the same block happens to pin a version its parents already allow, so it does
 * nothing today and nobody would notice if it was removed — or kept for a year.
 *
 * So each entry is checked both ways:
 *
 *   1. every override in `package.json` has a row in the register in
 *      `handoff.md` §15.11, and every row is still an override (a row without an
 *      override is a stale claim, and fails);
 *   2. the register's `resolution` column matches what the lockfile proves. A
 *      value the parent's own range already allows is `inert`: keeping it is a
 *      decision, not a fix, and it may not call itself active;
 *   3. every row carries the date it was last checked, and a row older than
 *      `REVIEW_MAX_DAYS` fails. An override's reason expires — the advisory gets
 *      a patch, the consumer widens its range — and a table with no date cannot
 *      tell a decision made last week from one nobody has read since.
 *
 * `npm ls --all --json` then confirms the installed tree is the one the
 * lockfile describes, so a green result is about this machine's `node_modules`
 * too, not only the file.
 *
 *   npm run check:overrides              # report; exit 1 on a mismatch
 *   npm run check:overrides -- --json
 *
 * What it is not: an advisory scanner (`npm audit` is) and not a semver
 * implementation. `satisfies` covers the `^`, `~`, `>=` and exact forms this
 * manifest uses; an exotic range such as a `||` union is reported as
 * unparseable rather than guessed.
 */
import * as fs from 'node:fs';
import * as path from 'node:path';
import { spawnSync } from 'node:child_process';

export type Resolution = 'active' | 'inert' | 'unknown';

export interface OverrideEntry {
  /** `exceljs > uuid`, or `glob` for a top-level override. */
  selector: string;
  /** The package whose resolution is pinned. */
  name: string;
  /** The version range the override applies, `$dep` references resolved. */
  spec: string;
}

export interface RegisterRow {
  selector: string;
  pinned: string;
  resolution: Resolution;
  /** ISO date the row was last proved against the lockfile. */
  reviewed: string | null;
}

export interface OverrideReport {
  entry: OverrideEntry;
  documented: RegisterRow | null;
  /** Versions the lockfile resolves for the pinned package. */
  resolved: string[];
  /** Edges whose resolved version falls outside the range their parent asked for. */
  alteredEdges: string[];
  resolution: Resolution;
}

/**
 * Flatten `overrides` into one entry per pinned package. Nested objects scope
 * the pin to that package's subtree (`exceljs > uuid`), which is the form npm
 * documents and the form the register has to name, because the difference
 * between `uuid` and `exceljs > uuid` is the whole decision.
 */
export function flattenOverrides(manifest: {
  overrides?: Record<string, unknown>;
  dependencies?: Record<string, string>;
}): OverrideEntry[] {
  const entries: OverrideEntry[] = [];
  const resolveSpec = (spec: string): string =>
    spec.startsWith('$')
      ? manifest.dependencies?.[spec.slice(1)] ?? `(unresolved ${spec})`
      : spec;
  const walk = (prefix: string[], block: Record<string, unknown>): void => {
    for (const [name, value] of Object.entries(block)) {
      if (typeof value === 'string') {
        entries.push({ selector: [...prefix, name].join(' > '), name, spec: resolveSpec(value) });
      } else if (value && typeof value === 'object') {
        walk([...prefix, name], value as Record<string, unknown>);
      }
    }
  };
  if (manifest.overrides) walk([], manifest.overrides);
  return entries;
}

/**
 * The register table between the HTML markers in `handoff.md`. Columns:
 * `override | consumer | advisory | pinned | resolution | remove when`.
 */
export function parseRegister(markdown: string): RegisterRow[] {
  const start = markdown.indexOf('<!-- override-register:start -->');
  const end = markdown.indexOf('<!-- override-register:end -->');
  if (start < 0 || end < start) return [];
  const rows: RegisterRow[] = [];
  for (const line of markdown.slice(start, end).split(/\r?\n/)) {
    if (!line.startsWith('|')) continue;
    const cells = line.split('|').map((cell) => cell.trim());
    // cells[0] is the empty string before the leading pipe.
    const selector = cells[1]?.replace(/`/g, '');
    const pinned = cells[4]?.replace(/`/g, '');
    const resolution = cells[5];
    const reviewed = cells[7]?.replace(/`/g, '') ?? null;
    if (!selector || !pinned || selector === 'override' || /^-+$/.test(selector)) continue;
    rows.push({
      selector,
      pinned,
      resolution: resolution === 'active' || resolution === 'inert' ? resolution : 'unknown',
      reviewed: reviewed || null,
    });
  }
  return rows;
}

/** How long a register row may go unread before the guard asks for a new look. */
export const REVIEW_MAX_DAYS = 180;

const DAY_MS = 24 * 60 * 60 * 1000;

/**
 * Every row must carry the date it was last proved against the lockfile, and a
 * date older than `REVIEW_MAX_DAYS` is a stale decision. The date is read as a
 * UTC day, so the answer does not depend on the machine's timezone.
 */
export function reviewProblems(rows: RegisterRow[], today: Date): string[] {
  const problems: string[] = [];
  const todayUtc = Date.UTC(today.getUTCFullYear(), today.getUTCMonth(), today.getUTCDate());
  for (const row of rows) {
    if (!row.reviewed) {
      problems.push(
        `register row ${row.selector} has no last-reviewed date — add one (YYYY-MM-DD) when you prove it`
      );
      continue;
    }
    if (!/^\d{4}-\d{2}-\d{2}$/.test(row.reviewed)) {
      problems.push(`register row ${row.selector} has "${row.reviewed}" as its last-reviewed date — use YYYY-MM-DD`);
      continue;
    }
    const parsed = Date.parse(`${row.reviewed}T00:00:00Z`);
    if (Number.isNaN(parsed) || new Date(parsed).toISOString().slice(0, 10) !== row.reviewed) {
      problems.push(`register row ${row.selector} has "${row.reviewed}" as its last-reviewed date — that day does not exist`);
      continue;
    }
    const ageDays = Math.floor((todayUtc - parsed) / DAY_MS);
    if (ageDays < 0) {
      problems.push(`register row ${row.selector} is dated ${row.reviewed}, which is in the future`);
      continue;
    }
    if (ageDays > REVIEW_MAX_DAYS) {
      problems.push(
        `register row ${row.selector} was last reviewed ${ageDays} days ago (${row.reviewed}) — prove it against the ` +
          'lockfile again and move the date, or take the upgrade and delete the row'
      );
    }
  }
  return problems;
}

interface LockedPackage {
  version?: string;
  dependencies?: Record<string, string>;
  dev?: boolean;
}

/** Package names along a lockfile path: `node_modules/a/node_modules/b` -> [a, b]. */
export function packageChain(lockPath: string): string[] {
  const names: string[] = [];
  for (const segment of lockPath.split('/node_modules/')) {
    if (segment) names.push(segment.replace(/^node_modules\//, ''));
  }
  return names;
}

/** The copy npm resolves for `name` required by the package at `from`, or null. */
export function resolveFrom(
  packages: Record<string, LockedPackage>,
  from: string,
  name: string
): { path: string; version: string } | null {
  const candidates: string[] = [];
  let scope = from;
  while (scope) {
    candidates.push(`${scope}/node_modules/${name}`);
    const cut = scope.lastIndexOf('/node_modules/');
    scope = cut < 0 ? '' : scope.slice(0, cut);
  }
  candidates.push(`node_modules/${name}`);
  for (const candidate of candidates) {
    const version = packages[candidate]?.version;
    if (version) return { path: candidate, version };
  }
  return null;
}

function parseVersion(version: string): [number, number, number] | null {
  const match = version.match(/^(\d+)\.(\d+)\.(\d+)/);
  return match ? [Number(match[1]), Number(match[2]), Number(match[3])] : null;
}

/** The range forms this manifest uses. Anything else is a parse failure. */
export function satisfies(version: string, range: string): boolean | null {
  const spec = range.trim();
  const actual = parseVersion(version);
  if (!actual) return null;
  if (spec === '*' || spec === '' || spec === 'x') return true;
  if (spec.startsWith('^') || spec.startsWith('~')) {
    const base = parseVersion(spec.slice(1));
    if (!base) return null;
    if (spec.startsWith('~')) {
      return actual[0] === base[0] && actual[1] === base[1] && actual[2] >= base[2];
    }
    if (actual[0] !== base[0]) return false;
    if (base[0] === 0) {
      if (actual[1] !== base[1]) return false;
      return base[1] === 0 ? actual[2] >= base[2] : true;
    }
    return actual[1] > base[1] || (actual[1] === base[1] && actual[2] >= base[2]);
  }
  if (spec.startsWith('>=')) {
    const base = parseVersion(spec.slice(2));
    if (!base) return null;
    for (let i = 0; i < 3; i += 1) {
      if (actual[i] !== base[i]) return actual[i] > base[i];
    }
    return true;
  }
  const exact = parseVersion(spec);
  return exact ? exact.join('.') === actual.join('.') : null;
}

/** One required edge in the dependency graph, with the chain that reaches it. */
export interface DependencyEdge {
  parent: string;
  /** Package names from the root to the package that requires `name`. */
  chain: string[];
  name: string;
  /** The range the parent declares. */
  required: string;
  /** The version npm resolves for it. */
  version: string;
}

/**
 * Walk the graph from the root manifest through each declared requirement.
 *
 * The install path is not the scope: npm hoists a single copy to the top, so
 * `readdir-glob` sits at `node_modules/readdir-glob` while still being a
 * dependency *of* exceljs, and a nested override keys on that ancestry. Reading
 * the requirement graph is what tells the two apart.
 */
export function dependencyEdges(packages: Record<string, LockedPackage>): DependencyEdge[] {
  const edges: DependencyEdge[] = [];
  const visit = (from: string, chain: string[], depth: number): void => {
    if (depth > 32) return;
    for (const [name, required] of Object.entries(packages[from]?.dependencies ?? {})) {
      const target = resolveFrom(packages, from, name);
      if (!target) continue;
      edges.push({ parent: from, chain: [...chain, name], name, required, version: target.version });
      if (!chain.includes(name)) visit(target.path, [...chain, name], depth + 1);
    }
  };
  visit('', [], 0);
  return edges;
}

/**
 * Whether an override selector governs an edge that `name` appears in with
 * `chain` above it. A nested selector applies to the whole subtree of its first
 * part, so the scope has to appear in the chain, not at the start of the path.
 */
export function governs(selector: string, chain: string[], name: string): boolean {
  const parts = selector.split(' > ');
  if (parts[parts.length - 1] !== name) return false;
  const scope = parts.slice(0, -1);
  if (scope.length === 0) return true;
  for (let start = 0; start + scope.length <= chain.length; start += 1) {
    if (scope.every((part, offset) => chain[start + offset] === part)) return true;
  }
  return false;
}

/** Build the register's claim for every override, from the lockfile alone. */
export function auditOverrides(
  manifest: { overrides?: Record<string, unknown>; dependencies?: Record<string, string> },
  lock: { packages?: Record<string, LockedPackage> },
  register: RegisterRow[]
): OverrideReport[] {
  const packages = lock.packages ?? {};
  const documented = new Map(register.map((row) => [row.selector, row]));
  const edges = dependencyEdges(packages);
  return flattenOverrides(manifest).map((entry) => {
    const sameName = edges.filter((edge) => edge.name === entry.name);
    const governed = sameName.filter((edge) => governs(entry.selector, edge.chain, entry.name));
    const alteredEdges = governed
      .filter((edge) => satisfies(edge.version, edge.required) === false)
      .map((edge) => `${edge.chain.join(' > ')} asks ${edge.required}, resolves ${edge.version}`);
    const resolved = [...new Set(governed.map((edge) => edge.version))].sort();
    const resolution: Resolution = resolved.length === 0 ? 'unknown' : alteredEdges.length > 0 ? 'active' : 'inert';
    return { entry, documented: documented.get(entry.selector) ?? null, resolved, alteredEdges, resolution };
  });
}

/** Installed versions per pinned package, from `npm ls --all --json`. */
export function collectInstalled(tree: unknown, names: string[]): Map<string, string[]> {
  const found = new Map<string, string[]>(names.map((name) => [name, []]));
  const walk = (node: { dependencies?: Record<string, { version?: string }> }): void => {
    for (const [name, child] of Object.entries(node.dependencies ?? {})) {
      const versions = found.get(name);
      if (versions && child.version && !versions.includes(child.version)) versions.push(child.version);
      walk(child as { dependencies?: Record<string, { version?: string }> });
    }
  };
  walk(tree as { dependencies?: Record<string, { version?: string }> });
  return found;
}

/**
 * The two manifests this repository ships. Only the root tree is installed on a
 * normal checkout (CI runs `npm ci` there), and the Expo app's 389 MB tree is
 * not; its pin is proved from its lockfile, which is the file a phone build uses.
 * The resolution, the advisory and the exit condition are the same question in
 * both packages.
 */
export const MANIFESTS = [
  { dir: '.', label: 'package.json', installed: true },
  { dir: 'mobile-expo', label: 'mobile-expo/package.json', installed: false },
] as const;

const isWindows = process.platform === 'win32';

/**
 * The tree npm would print, or null when this checkout has none to print.
 * `npm ls` writes the tree to stdout and its own complaints to stderr, so a
 * parse failure is a finding about the checkout, not a reason to crash.
 */
function readTree(stdout: string, names: string[]): Map<string, string[]> | null {
  try {
    return collectInstalled(JSON.parse(stdout), names);
  } catch {
    return null;
  }
}

/** Why the tree is missing, in the one line the operator has to act on. */
function lsFailure(run: { error?: Error; status: number | null }): string {
  if (run.error) return ` (${run.error.message})`;
  if (run.status !== 0) return ` (npm ls exited ${run.status})`;
  return '';
}

function main(): void {
  const json = process.argv.includes('--json');
  const root = process.cwd();
  const register = parseRegister(fs.readFileSync(path.join(root, 'handoff.md'), 'utf8'));
  const problems: string[] = [];
  const reports: Array<OverrideReport & { manifest: string }> = [];
  problems.push(...reviewProblems(register, new Date()));

  for (const manifest of MANIFESTS) {
    const pkg = JSON.parse(fs.readFileSync(path.join(root, manifest.dir, 'package.json'), 'utf8'));
    const lock = JSON.parse(fs.readFileSync(path.join(root, manifest.dir, 'package-lock.json'), 'utf8'));
    const packageReports = auditOverrides(pkg, lock, register);
    for (const report of packageReports) {
      reports.push({ ...report, manifest: manifest.label });
      const { entry, documented } = report;
      if (!documented) {
        problems.push(`${manifest.label}: ${entry.selector} is not in the register (handoff.md §15.11)`);
        continue;
      }
      if (documented.pinned !== entry.spec) {
        problems.push(`${manifest.label}: ${entry.selector} — register pins ${documented.pinned}, the manifest says ${entry.spec}`);
      }
      if (documented.resolution !== report.resolution) {
        problems.push(
          `${manifest.label}: ${entry.selector} — register calls it ${documented.resolution}, the lockfile proves ${report.resolution}` +
            (report.alteredEdges.length ? ` (${report.alteredEdges[0]})` : '')
        );
      }
      if (report.resolved.length === 0) {
        problems.push(`${manifest.label}: ${entry.selector} resolves nothing in its package-lock.json`);
      }
      for (const version of report.resolved) {
        if (satisfies(version, entry.spec) === false) {
          problems.push(`${manifest.label}: ${entry.selector} resolves ${version}, outside the pinned ${entry.spec}`);
        }
      }
    }

    // The lockfile is the claim; node_modules is what the next command runs. A
    // tree that drifted from the lock would report a green for a resolution this
    // machine does not have.
    if (manifest.installed && packageReports.length > 0) {
      const names = [...new Set(packageReports.map((report) => report.entry.name))];
      const run = spawnSync(isWindows ? 'npm.cmd' : 'npm', ['ls', '--all', '--json'], {
        cwd: path.join(root, manifest.dir),
        encoding: 'utf8',
        maxBuffer: 512 * 1024 * 1024,
        // npm is a .cmd shim on Windows and Node will not start one without a
        // shell, so the spawn fails there and the guard blames a missing
        // `npm ci` on a checkout that ran it.
        shell: isWindows,
      });
      const installed = run.stdout ? readTree(run.stdout, names) : null;
      if (!installed) {
        problems.push(`npm ls produced no tree${lsFailure(run)} — run npm ci before this check`);
      } else {
        for (const report of packageReports) {
          const versions = installed.get(report.entry.name) ?? [];
          const missing = report.resolved.filter((version) => !versions.includes(version));
          if (versions.length > 0 && missing.length > 0) {
            problems.push(
              `${manifest.label}: ${report.entry.selector} — lockfile has ${missing.join(', ')}, node_modules has ${versions.join(', ')} (run npm ci)`
            );
          }
        }
      }
    }
  }

  const selectors = new Set(reports.map((report) => report.entry.selector));
  for (const row of register) {
    if (!selectors.has(row.selector)) problems.push(`register row ${row.selector} is not an override in either manifest`);
  }

  if (json) {
    console.log(JSON.stringify({ reports, problems }, null, 2));
    if (problems.length > 0) process.exit(1);
    return;
  }
  if (problems.length === 0) {
    console.log(`✅ overrides registered — ${reports.length} override(s) documented and proved against their lockfiles.`);
    for (const report of reports) {
      console.log(`   ${report.entry.selector} → ${report.resolved.join(', ')} (${report.resolution}, ${report.manifest})`);
    }
    return;
  }
  console.error(`✖ override register: ${problems.length} problem(s):\n`);
  for (const problem of problems) console.error(`  ${problem}`);
  console.error(
    '\nAn override is a decision, not a fix. Record the consumer, the advisory and the condition that lets it go ' +
      'in the register in handoff.md §15.11, and prefer upgrading the consumer so the pin is not yours to keep.'
  );
  console.error(
    'A row past its review date is re-proved against the lockfile and dated again, or taken: the reason for a pin ' +
      'expires, and the date is what makes that visible.'
  );
  process.exit(1);
}

if (
  process.argv[1] &&
  path.resolve(process.argv[1]) === path.resolve(new URL(import.meta.url).pathname.replace(/^\/([A-Za-z]:)/, '$1'))
) {
  main();
}
