/**
 * Imports-declared guard.
 *
 * Commit 387c6b1 declared `rimraf` after a test had imported it for months on
 * the strength of npm hoisting it in. These tests pin the guard that keeps the
 * next one out — in both directions: an undeclared package fails, and every
 * specifier that is not a package (relative file, `@/` alias, `node:` builtin,
 * URL scheme) passes. The last test runs the same scan CI runs, so the real
 * tree is checked here too.
 */
import { test, describe } from 'node:test';
import assert from 'node:assert/strict';

import {
  declaredPackages,
  findUndeclaredImports,
  importSpecifiers,
  maskNonCode,
  packageNameFor,
  scanProject,
  trackedSourceFiles,
} from '../scripts/check_imports_declared';

const DECLARED = new Set(['express', 'react', 'rimraf', '@types/node', '@fontsource/noto-sans']);

describe('imports declared — detection', () => {
  test('a bare package the manifest does not declare is a violation', () => {
    const source = "import rimraf from 'rimraf';\nimport leftPad from 'left-pad';\n";
    const violations = findUndeclaredImports(source, 'tests/x.test.ts', DECLARED);
    assert.equal(violations.length, 1);
    assert.equal(violations[0].packageName, 'left-pad');
    assert.equal(violations[0].line, 2);
    assert.equal(violations[0].manifest, 'package.json');
  });

  test('every import form is read: side effect, type-only, re-export, require and dynamic', () => {
    const source = [
      "import 'left-pad';",
      "import type { Thing } from 'left-pad';",
      "export * from 'left-pad';",
      "export type { Thing } from 'left-pad';",
      "const pad = require('left-pad');",
      "const later = await import('left-pad');",
    ].join('\n');
    const violations = findUndeclaredImports(source, 'x.ts', DECLARED);
    assert.equal(violations.length, 6);
    assert.deepEqual(
      violations.map((violation) => violation.line),
      [1, 2, 3, 4, 5, 6]
    );
  });

  test('relative files, the @/ alias, builtins and URL schemes are not packages', () => {
    const source = [
      "import a from './a';",
      "import b from '../b/c';",
      "import c from '@/shared/bsCalendar';",
      "import d from 'node:fs';",
      "import e from 'fs';",
      "import f from '/absolute/file';",
      "import g from 'data:text/javascript,export default 1';",
    ].join('\n');
    assert.deepEqual(findUndeclaredImports(source, 'x.ts', DECLARED), []);
    assert.equal(packageNameFor('@fontsource/noto-sans/400.css'), '@fontsource/noto-sans');
    assert.equal(packageNameFor('react-dom/client'), 'react-dom');
    assert.equal(packageNameFor('@types/node'), '@types/node');
  });

  test('a subpath import is judged by its package', () => {
    assert.deepEqual(findUndeclaredImports("import x from 'react-dom/client';", 'x.tsx', DECLARED).length, 1);
    const declared = findUndeclaredImports("import x from 'react/jsx-runtime';", 'x.tsx', DECLARED);
    assert.deepEqual(declared, []);
  });

  test('comments are prose, not imports — including a // inside a string', () => {
    const source = [
      "// import x from 'left-pad';",
      '/* import y from "left-pad"; */',
      "const url = 'https://example.test/import/from/left-pad';",
      "const real = require('left-pad');",
    ].join('\n');
    const occurrences = importSpecifiers(source);
    assert.deepEqual(
      occurrences.map((occurrence) => occurrence.line),
      [4]
    );
    // Masked, not merely commented out: the URL's own path is not an import.
    assert.equal(maskNonCode(source).includes('left-pad'), false);
    assert.equal(maskNonCode(source).split('\n').length, source.split('\n').length);
  });

  test('an import shape quoted inside a regex literal is not an import', () => {
    // The source-scanning tests quote the very shape this guard reads. Only a
    // line-start `import`/`export` is a declaration; a regex body is prose.
    const source = "assert.match(app, /import \\{ x \\} from '\\.\\/utils\\/tabStorage'/, 'msg');";
    assert.deepEqual(findUndeclaredImports(source, 'x.test.ts', DECLARED), []);
    assert.deepEqual(importSpecifiers(source), []);
  });

  test('a quote inside a regex literal does not open a string', () => {
    // The regression: a regex body like `[^;'"]` used to be read as a string
    // opening, which ran past the end of the line and turned the comment lines
    // below into code. The guard then reported the import shapes in its own
    // comments, once those files were tracked.
    const source = [
      'const re = /[^;\'"]/;',
      "// import y from 'left-pad';",
      "// const later = await import('left-pad');",
      "import rimraf from 'rimraf';",
    ].join('\n');
    assert.deepEqual(
      importSpecifiers(source).map((occurrence) => occurrence.line),
      [4]
    );
  });

  test('an import shape inside a string or a template literal is not an import', () => {
    const source = [
      "const sample = \"import x from 'left-pad';\";",
      'const block = `',
      "import y from 'left-pad';",
      '`;',
      "const real = require('express');",
    ].join('\n');
    assert.deepEqual(
      importSpecifiers(source).map((occurrence) => occurrence.line),
      [5]
    );
  });

  test('all four dependency fields count as declared', () => {
    const declared = declaredPackages({
      dependencies: { express: '^4.21.2' },
      devDependencies: { tsx: '^4.20.0' },
      optionalDependencies: { pg: '^8.13.1' },
      peerDependencies: { react: '^19.0.0' },
    });
    assert.deepEqual([...declared].sort(), ['express', 'pg', 'react', 'tsx']);
  });
});

describe('imports declared — the real tree', () => {
  test('every tracked source file imports only packages its own manifest declares', () => {
    const result = scanProject();
    assert.ok(result.files > 400, `scanned ${result.files} tracked source files`);
    assert.deepEqual(
      result.violations.map((violation) => `${violation.file}:${violation.line} ${violation.specifier}`),
      []
    );
    assert.ok(result.manifests.includes('package.json'), 'the root manifest is scanned');
    assert.ok(result.manifests.includes('mobile-expo/package.json'), 'the Expo app manifest is scanned');
  });

  test('the Expo app is judged by its own manifest, not the root one', () => {
    const files = trackedSourceFiles().filter((file) => file.startsWith('mobile-expo/'));
    assert.ok(files.length > 0, 'the Expo app has tracked sources');
    const result = scanProject();
    assert.deepEqual(
      result.violations.filter((violation) => violation.file.startsWith('mobile-expo/')),
      []
    );
  });
});
