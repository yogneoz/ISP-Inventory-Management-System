/**
 * Toolchain agreement guard (scripts/check_toolchain_agreement.ts).
 *
 * The Node version is declared in `.nvmrc`, `engines.node`, the `Dockerfile` and
 * every workflow. Each declaration is valid on its own, so a bump that updates
 * one and forgets the rest passes every other gate. These tests pin the parsers
 * that read the four forms, then assert this repository agrees with itself.
 */
import { test, describe } from 'node:test';
import assert from 'node:assert/strict';

import {
  checkToolchain,
  majorOf,
  parseDockerfileTags,
  parseEnginesNode,
  parseNvmrc,
  parseWorkflowNodeVersions,
} from '../scripts/check_toolchain_agreement';

describe('toolchain guard — parsers', () => {
  test('reads the major from every form the files use', () => {
    assert.equal(majorOf('24'), 24);
    assert.equal(majorOf('v24.22.3'), 24);
    assert.equal(majorOf('24.x'), 24);
    assert.equal(majorOf('lts/*'), null, 'a moving alias names no major');
    assert.equal(majorOf('24-alpine'), null, 'a Docker tag suffix is not a version');
  });

  test('.nvmrc: the first line that is not a comment', () => {
    assert.equal(parseNvmrc('# pinned for the release build\n24\n'), '24');
    assert.equal(parseNvmrc('24.22.3\r\n'), '24.22.3');
    assert.equal(parseNvmrc('# nothing but comments\n'), null);
  });

  test('engines: the lower major and the exclusive upper bound', () => {
    assert.deepEqual(parseEnginesNode('>=24 <25'), { major: 24, upper: 25 });
    assert.deepEqual(parseEnginesNode('^24.22.3'), { major: 24, upper: null });
    assert.deepEqual(parseEnginesNode('>=24'), { major: 24, upper: null });
    assert.deepEqual(parseEnginesNode('latest'), { major: null, upper: null });
  });

  test('Dockerfile: every FROM node tag, and nothing else', () => {
    const text = [
      'FROM node:24.22.3-alpine AS builder',
      'FROM postgres:18 AS db',
      '  from node:24.22.3-alpine AS runner',
    ].join('\n');
    assert.deepEqual(parseDockerfileTags(text), ['24.22.3-alpine', '24.22.3-alpine']);
  });

  test('workflows: every node-version value, quoted or bare', () => {
    const text = ['          node-version: 24', "          node-version: '24.22.3'", '          node-version: 24 # comment'].join('\n');
    assert.deepEqual(parseWorkflowNodeVersions(text), ['24', '24.22.3', '24']);
  });
});

describe('toolchain guard — this repository', () => {
  test('every declaration names the same major', () => {
    const report = checkToolchain(process.cwd());
    assert.deepEqual(report.problems, []);
    assert.ok(report.sources.length >= 4, `expected four declarations, found ${report.sources.length}`);
    const majors = new Set(report.sources.map((source) => source.major));
    assert.equal(majors.size, 1, `majors in use: ${[...majors].join(', ')}`);
  });
});
