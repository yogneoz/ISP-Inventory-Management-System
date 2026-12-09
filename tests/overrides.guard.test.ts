/**
 * Override register guard (scripts/check_overrides.ts).
 *
 * `overrides` is the only dependency change that cannot be read as a version:
 * the same block pins a patched release, holds a version its parents already
 * allow, or names a package nothing resolves any more, and all three look
 * alike. The guard checks the register in handoff.md §15.11 against the
 * lockfile in both directions; these tests pin the parsing and the one piece of
 * semver it implements, then assert this repository passes.
 */
import { test, describe } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';

import {
  MANIFESTS,
  auditOverrides,
  flattenOverrides,
  governs,
  packageChain,
  parseRegister,
  resolveFrom,
  reviewProblems,
  satisfies,
} from '../scripts/check_overrides';

const REGISTER = `
| override | consumer | advisory | pinned | resolution | remove when | last reviewed |
| --- | --- | --- | --- | --- | --- | --- |
| \`exceljs > uuid\` | exceljs | none | \`^11.1.1\` | active | exceljs asks 11 | 2026-12-09 |
| \`glob\` | rimraf | none | \`^14.0.6\` | inert | rimraf moves | 2026-12-09 |
`;

describe('override guard — manifest', () => {
  test('flattens nested overrides into the selector the register names', () => {
    const entries = flattenOverrides({
      overrides: { exceljs: { uuid: '^11.1.1' }, 'source-map-js': '^1.2.2' },
      dependencies: { qs: '^6.16.0' },
    });
    assert.deepEqual(
      entries.map((entry) => `${entry.selector}=${entry.spec}`),
      ['exceljs > uuid=^11.1.1', 'source-map-js=^1.2.2']
    );
  });

  test('resolves a $dependency reference to the declared range', () => {
    const [entry] = flattenOverrides({
      overrides: { express: { qs: '$qs' } },
      dependencies: { qs: '^6.16.0' },
    });
    assert.equal(entry.selector, 'express > qs');
    assert.equal(entry.spec, '^6.16.0');
  });
});

describe('override guard — register', () => {
  test('reads the marked table and skips its header and separator', () => {
    const rows = parseRegister(`<!-- override-register:start -->${REGISTER}<!-- override-register:end -->`);
    assert.deepEqual(rows, [
      { selector: 'exceljs > uuid', pinned: '^11.1.1', resolution: 'active', reviewed: '2026-12-09' },
      { selector: 'glob', pinned: '^14.0.6', resolution: 'inert', reviewed: '2026-12-09' },
    ]);
  });

  test('a document without the markers yields no rows, so every override is unreported', () => {
    assert.deepEqual(parseRegister('## nothing here'), []);
  });
});

describe('override guard — review dates', () => {
  const today = new Date('2026-12-09T00:00:00Z');
  const row = (reviewed: string | null) => ({
    selector: 'glob',
    pinned: '^14.0.6',
    resolution: 'inert' as const,
    reviewed,
  });

  test('a row reviewed inside the window passes', () => {
    assert.deepEqual(reviewProblems([row('2026-12-09')], today), []);
    assert.deepEqual(reviewProblems([row('2026-06-13')], today), [], '179 days is inside the window');
    assert.deepEqual(reviewProblems([row('2026-06-12')], today), [], '180 days is the last day inside it');
  });

  test('a row older than 180 days fails, and the message names the row and the age', () => {
    const problems = reviewProblems([row('2026-06-11')], today);
    assert.equal(problems.length, 1);
    assert.match(problems[0], /glob/);
    assert.match(problems[0], /181 days/);
  });

  test('a missing or unreadable date fails', () => {
    assert.match(reviewProblems([row(null)], today)[0], /no last-reviewed date/);
    assert.match(reviewProblems([row('9 Dec 2026')], today)[0], /YYYY-MM-DD/);
    assert.match(reviewProblems([row('2026-02-31')], today)[0], /does not exist/);
  });

  test('a date in the future fails', () => {
    assert.match(reviewProblems([row('2027-01-01')], today)[0], /future/);
  });
});

describe('override guard — ranges', () => {
  test('decides the forms this manifest uses', () => {
    assert.equal(satisfies('11.1.1', '^8.3.0'), false, 'a caret range does not cross a major');
    assert.equal(satisfies('1.2.2', '^1.2.1'), true);
    assert.equal(satisfies('6.17.0', '~6.16.0'), false, 'a tilde range holds the minor');
    assert.equal(satisfies('6.17.0', '^6.16.1'), true);
    assert.equal(satisfies('14.0.7', '^7.1.3'), false);
    assert.equal(satisfies('1.2.2', '1.2.2'), true);
    assert.equal(satisfies('1.2.2', 'workspace:*'), null, 'an unknown form is not guessed');
  });
});

describe('override guard — resolution', () => {
  const lock = {
    packages: {
      '': { dependencies: { exceljs: '^4.4.0', rimraf: '^3.0.2' } },
      'node_modules/exceljs': { version: '4.4.0', dependencies: { uuid: '^8.3.0' } },
      'node_modules/exceljs/node_modules/uuid': { version: '11.1.1' },
      'node_modules/rimraf': { version: '3.0.2', dependencies: { glob: '^7.1.3' } },
      'node_modules/glob': { version: '14.0.7' },
    },
  };

  test('a nested override governs only its own subtree', () => {
    assert.equal(governs('exceljs > uuid', ['exceljs'], 'uuid'), true);
    assert.equal(governs('exceljs > uuid', ['other'], 'uuid'), false);
    assert.equal(governs('exceljs > uuid', ['exceljs'], 'minimatch'), false);
    // Hoisted: readdir-glob installs at the root and is still inside exceljs's
    // subtree, which is the scope npm applies a nested override to.
    assert.equal(governs('exceljs > minimatch', ['exceljs', 'archiver', 'readdir-glob'], 'minimatch'), true);
  });

  test('resolves a requirement to the nearest installed copy', () => {
    assert.deepEqual(resolveFrom(lock.packages, 'node_modules/exceljs', 'uuid'), {
      path: 'node_modules/exceljs/node_modules/uuid',
      version: '11.1.1',
    });
    assert.deepEqual(resolveFrom(lock.packages, 'node_modules/rimraf', 'glob'), {
      path: 'node_modules/glob',
      version: '14.0.7',
    });
    assert.deepEqual(packageChain('node_modules/a/node_modules/b'), ['a', 'b']);
  });

  test('calls an override active only when it changes what the parent asked for', () => {
    const reports = auditOverrides(
      { overrides: { exceljs: { uuid: '^11.1.1' }, glob: '^14.0.6' } },
      lock,
      [
        { selector: 'exceljs > uuid', pinned: '^11.1.1', resolution: 'active', reviewed: '2026-12-09' },
        { selector: 'glob', pinned: '^14.0.6', resolution: 'active', reviewed: '2026-12-09' },
      ]
    );
    assert.equal(reports[0].resolution, 'active', 'exceljs asks ^8.3.0 and gets 11.1.1');
    assert.equal(reports[0].alteredEdges.length, 1);
    assert.equal(reports[1].resolution, 'active');
  });
});

describe('override guard — this repository', () => {
  const register = parseRegister(readFileSync('handoff.md', 'utf8'));
  const reports = MANIFESTS.flatMap((manifest) =>
    auditOverrides(
      JSON.parse(readFileSync(`${manifest.dir}/package.json`, 'utf8')),
      JSON.parse(readFileSync(`${manifest.dir}/package-lock.json`, 'utf8')),
      register
    )
  );

  test('every override has a register row, and every row is an override', () => {
    assert.ok(reports.length >= 8, `expected both manifests' overrides, found ${reports.length}`);
    for (const report of reports) {
      assert.ok(report.documented, `${report.entry.selector} is missing from the register`);
      assert.equal(report.documented.pinned, report.entry.spec);
      assert.equal(report.documented.resolution, report.resolution);
    }
    const selectors = new Set(reports.map((report) => report.entry.selector));
    for (const row of register) assert.ok(selectors.has(row.selector), `${row.selector} is a stale register row`);
  });

  test('every pinned version is what the lockfile resolves', () => {
    for (const report of reports) {
      assert.ok(report.resolved.length > 0, `${report.entry.selector} resolves nothing`);
      for (const version of report.resolved) {
        assert.notEqual(satisfies(version, report.entry.spec), false, `${report.entry.selector} resolved ${version}`);
      }
    }
  });
});
