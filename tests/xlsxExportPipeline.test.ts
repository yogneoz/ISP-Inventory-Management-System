/**
 * XLSX export pipeline guard: the export does not depend on exceljs alone.
 *
 * exceljs writes through `archiver`, whose `archiver-utils` expands directory
 * and glob entries with `glob.sync`; it reads through `unzipper`, whose
 * `fstream` deletes temporary paths with `rimraf` (which calls
 * `glob.hasMagic` and `glob.sync`). A transitively pinned `glob` major
 * (package.json `overrides`) can drop either API without any TypeScript error
 * — neither package has types — and the first symptom would be a customer's
 * download producing an empty or corrupt file.
 *
 * So this file writes a real workbook and drives both consumers directly:
 *   - buildTemplateWorkbook emits a complete OOXML package that reads back;
 *   - archiver expands `**\/*.txt` through archiver-utils' glob and zips it;
 *   - rimraf deletes a glob pattern and a concrete path (fstream's usage).
 * A dependency bump that breaks the export goes red here instead.
 */
import { test, describe } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createRequire } from 'node:module';

import { buildTemplateWorkbook, readFirstSheetRows } from '../client/src/utils/excel';

const requireFromProject = createRequire(import.meta.url);
const archiver = requireFromProject('archiver');
const archiverUtils = requireFromProject('archiver-utils');
const rimraf = requireFromProject('rimraf');

/** A temp directory removed whatever the assertions do. */
function withTempDir(run: (dir: string) => Promise<void> | void): () => Promise<void> {
  return async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'xlsx-export-'));
    try {
      await run(dir);
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  };
}

/** The bytes of a finished archiver stream. */
function collect(archive: unknown): Promise<Buffer> {
  return new Promise((resolve, reject) => {
    const chunks: Buffer[] = [];
    (archive as { on: (event: string, cb: (arg: never) => void) => void }).on('data', (chunk) =>
      chunks.push(chunk as unknown as Buffer)
    );
    (archive as { on: (event: string, cb: (arg: unknown) => void) => void }).on('error', reject);
    (archive as { on: (event: string, cb: () => void) => void }).on('end', () => resolve(Buffer.concat(chunks)));
  });
}

describe('XLSX export pipeline (exceljs + archiver + rimraf)', () => {
  test('buildTemplateWorkbook writes a complete OOXML package that reads back', async () => {
    const rows: (string | number)[][] = [
      ['BS Year', 'Month', 'Days'],
      [2082, 'Shrawan', 32],
    ];
    const bytes = Buffer.from(await buildTemplateWorkbook('BS Calendar', rows));

    assert.ok(bytes.length > 1024, `expected a real workbook, got ${bytes.length} bytes`);
    assert.equal(bytes.subarray(0, 2).toString('binary'), 'PK', 'workbook is a ZIP container');
    for (const part of ['[Content_Types].xml', 'xl/workbook.xml', 'xl/worksheets/sheet1.xml', 'xl/sharedStrings.xml']) {
      assert.ok(bytes.includes(part), `workbook is missing its ${part} part`);
    }

    const arrayBuffer = bytes.buffer.slice(bytes.byteOffset, bytes.byteOffset + bytes.byteLength) as ArrayBuffer;
    const back = await readFirstSheetRows(arrayBuffer);
    assert.equal(back.length, 1);
    assert.equal(back[0]['BS Year'], '2082');
    assert.equal(back[0].Month, 'Shrawan');
    assert.equal(back[0].Days, '32');
  });

  test(
    'archiver expands a glob through archiver-utils and zips the matches',
    withTempDir(async (dir) => {
      fs.mkdirSync(path.join(dir, 'nested'));
      fs.writeFileSync(path.join(dir, 'a.txt'), 'a');
      fs.writeFileSync(path.join(dir, 'b.txt'), 'b');
      fs.writeFileSync(path.join(dir, 'nested', 'c.txt'), 'c');
      fs.writeFileSync(path.join(dir, 'skip.md'), 'd');

      // The exact call archiver-utils makes: glob.sync(pattern, options).
      const expanded = archiverUtils.file.expand({ cwd: dir, nodir: true }, ['**/*.txt']);
      assert.deepEqual([...expanded].sort(), ['a.txt', 'b.txt', 'nested/c.txt']);

      const archive = archiver('zip', { zlib: { level: 1 } });
      const finished = collect(archive);
      archive.glob('**/*.txt', { cwd: dir }, { prefix: 'payload' });
      archive.finalize();

      const zip = await finished;
      assert.ok(zip.length > 0);
      assert.equal(zip.subarray(0, 2).toString('binary'), 'PK', 'archiver emitted a ZIP');
      for (const entry of ['payload/a.txt', 'payload/b.txt', 'payload/nested/c.txt']) {
        assert.ok(zip.includes(entry), `archive is missing ${entry}`);
      }
      assert.ok(!zip.includes('payload/skip.md'), 'the glob did not add unmatched files');
    })
  );

  test(
    'rimraf deletes a glob pattern and a concrete path',
    withTempDir(async (dir) => {
      const globDir = path.join(dir, 'glob');
      fs.mkdirSync(globDir);
      fs.writeFileSync(path.join(globDir, 'one.txt'), 'x');
      fs.writeFileSync(path.join(globDir, 'two.txt'), 'x');
      fs.writeFileSync(path.join(globDir, 'keep.md'), 'x');

      // glob.hasMagic + glob.sync.
      rimraf.sync(path.join(globDir, '*.txt'));
      assert.deepEqual(fs.readdirSync(globDir), ['keep.md']);

      // The concrete-path callback form fstream uses to clean a temp directory.
      const plainDir = path.join(dir, 'plain');
      fs.mkdirSync(path.join(plainDir, 'inner'), { recursive: true });
      fs.writeFileSync(path.join(plainDir, 'inner', 'file.txt'), 'x');
      await new Promise<void>((resolve, reject) => {
        rimraf(plainDir, (err: NodeJS.ErrnoException | null) => (err ? reject(err) : resolve()));
      });
      assert.equal(fs.existsSync(plainDir), false);
    })
  );
});
