#!/usr/bin/env -S npx tsx
/**
 * IRD books — real browser download check (SB, PB, SR, PR).
 *
 * WHY A BROWSER CHECK
 * `tests/irdRegister.test.ts` proves the row builders and the workbook writer,
 * but it stubs `document`/`URL.createObjectURL`: it cannot tell whether a real
 * click from a signed-in user reaches the handler, whether Chrome accepts the
 * Blob as a file, or whether the saved bytes are the bytes we wrote. This check
 * drives the PRODUCTION build in headless Chrome, signs in, opens each register,
 * clicks its IRD export button, and reads the .xlsx that Chrome actually saved.
 * It then opens that file with exceljs and asserts the sample header block, the
 * exact column row, at least one data row and the Grand Total row.
 *
 * The browser half — finding Chrome, booting the production server, signing in,
 * launching the browser with the recorded retry, and the CDP client — comes
 * from `scripts/browserHarness.mjs`, the same harness `check_boot_timing.mjs`
 * uses. This file keeps only what is specific to the four books.
 *
 * WHAT IT PROVES FOR EACH BOOK
 *   1. The button exists on that register, is enabled, and a real click starts a
 *      download — no "no data" dialog.
 *   2. The saved file name ends in `.xlsx` and starts with the book's prefix.
 *   3. The file is a real workbook (over 1 KB, opens with exceljs).
 *   4. Row 1 is the Accounting Period, row 2 the Dt/Time stamp, row 3 the
 *      company, row 4 the correct book title (never another book's), row 5 the
 *      Report Date.
 *   5. Row 7 is the exact column row for that book (from IRD_COLUMNS).
 *   6. At least one data row follows, with the AD date in column 1 and the BS
 *      date in column 2, both bare `YYYY-MM-DD` — no calendar tag.
 *   7. The last row is `Grand Total In RS`.
 *
 * USAGE
 *   npm run check:ird-registers                # needs dist/ and a running Redis
 *   npm run check:ird-registers -- --build     # build first
 *   npm run check:ird-registers -- --base-url http://localhost:3000
 *
 * ENV
 *   BOOT_TRACE_EMAIL / BOOT_TRACE_PASSWORD  demo account (superadmin@example.com / Demo@123)
 *   BOOT_TRACE_BROWSER                      browser executable
 *   BOOT_TRACE_NO_SANDBOX=1                 add --no-sandbox (CI runners)
 *   IRD_CHECK_KEEP=1                        keep the temp profile and downloads
 */
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import ExcelJS from 'exceljs';

import {
  IRD_COLUMNS,
  IRD_SHEET_NAMES,
  IRD_TITLES,
  type IrdRegisterKind,
} from '../client/src/utils/irdRegister';
import {
  BROWSER_LAUNCH_ATTEMPTS,
  BrowserCheck,
  describeLaunchOutcome,
  sleep,
} from './browserHarness.mjs';

const args = process.argv.slice(2);
const argValue = (name: string): string | undefined => {
  const index = args.indexOf(name);
  return index >= 0 ? args[index + 1] : undefined;
};
const hasFlag = (name: string): boolean => args.includes(name);

const BASE_URL_ARG = argValue('--base-url');
const DOWNLOAD_TIMEOUT_MS = 60000;

interface Book {
  kind: IrdRegisterKind;
  route: string;
  button: string;
}

/** The register each button lives on, and the button's own label. */
const BOOKS: Book[] = [
  { kind: 'SB', route: '/sales/invoices', button: 'Export SB Excel' },
  { kind: 'PB', route: '/purchasing/invoices', button: 'Export PB Excel' },
  { kind: 'SR', route: '/sales/returns', button: 'Export SR Excel' },
  { kind: 'PR', route: '/purchasing/returns', button: 'Export PR Excel' },
];

const check = new BrowserCheck({
  title: 'IRD register exports',
  profilePrefix: 'ird-registers-',
  keepTemp: process.env.IRD_CHECK_KEEP === '1',
});

/** The page-side lookup shared by "is the button there" and "click it". */
function findButtonSource(label: string): string {
  return `(() => {
    const wanted = ${JSON.stringify(label)};
    const buttons = Array.from(document.querySelectorAll('button'));
    const match = buttons.find((button) => (button.textContent || '').trim().includes(wanted));
    if (!match) return null;
    return { disabled: match.disabled === true, text: (match.textContent || '').trim() };
  })()`;
}

function clickButtonSource(label: string): string {
  return `(() => {
    const wanted = ${JSON.stringify(label)};
    const buttons = Array.from(document.querySelectorAll('button'));
    const match = buttons.find((button) => (button.textContent || '').trim().includes(wanted));
    if (!match) return 'missing';
    if (match.disabled) return 'disabled';
    match.click();
    return 'clicked';
  })()`;
}

function listXlsx(dir: string): string[] {
  if (!fs.existsSync(dir)) return [];
  return fs
    .readdirSync(dir)
    .filter((name) => name.toLowerCase().endsWith('.xlsx'))
    .map((name) => path.join(dir, name));
}

/** Waits for Chrome to finish writing the download; returns its path and bytes. */
async function waitForDownload(dir: string, timeoutMs: number): Promise<{ file: string; bytes: Buffer }> {
  const deadline = Date.now() + timeoutMs;
  let lastSize = -1;
  while (Date.now() < deadline) {
    const files = listXlsx(dir);
    if (files.length > 0) {
      const file = files[0];
      const size = fs.statSync(file).size;
      const partial = fs.readdirSync(dir).some((name) => name.endsWith('.crdownload'));
      // Two stable reads with no partial file means Chrome finished writing.
      if (!partial && size > 0 && size === lastSize) {
        return { file, bytes: fs.readFileSync(file) };
      }
      lastSize = size;
    }
    await sleep(250);
  }
  const seen = fs.existsSync(dir) ? fs.readdirSync(dir).join(', ') : '(no folder)';
  throw new Error(`no .xlsx download arrived within ${timeoutMs} ms — downloads folder held: ${seen}`);
}

// ---------------------------------------------------------------------------
// Workbook assertions
// ---------------------------------------------------------------------------
function cellValue(sheet: ExcelJS.Worksheet, row: number, column: number): unknown {
  return sheet.getRow(row).getCell(column).value ?? '';
}

async function assertWorkbook(book: Book, file: string, bytes: Buffer): Promise<{ rows: number; title: string }> {
  const name = path.basename(file);
  if (!name.toLowerCase().endsWith('.xlsx')) throw new Error(`${book.kind}: downloaded file is not .xlsx (${name})`);
  if (!name.startsWith(`${book.kind}_Register_`)) {
    throw new Error(`${book.kind}: download is named "${name}", expected a "${book.kind}_Register_…" file`);
  }
  if (bytes.length < 1024) throw new Error(`${book.kind}: downloaded workbook is only ${bytes.length} bytes`);

  const workbook = new ExcelJS.Workbook();
  await workbook.xlsx.load(bytes as any);
  const sheetName = IRD_SHEET_NAMES[book.kind];
  const sheet = workbook.getWorksheet(sheetName);
  if (!sheet) {
    const names = workbook.worksheets.map((worksheet) => worksheet.name).join(', ');
    throw new Error(`${book.kind}: workbook has no "${sheetName}" sheet (it has: ${names})`);
  }

  const expectedTitle = IRD_TITLES[book.kind];
  const otherTitles = (Object.keys(IRD_TITLES) as IrdRegisterKind[])
    .filter((kind) => kind !== book.kind)
    .map((kind) => IRD_TITLES[kind]);

  if (cellValue(sheet, 1, 1) !== 'Accounting Period') {
    throw new Error(`${book.kind}: row 1 does not start with "Accounting Period" (got "${cellValue(sheet, 1, 1)}")`);
  }
  if (!String(cellValue(sheet, 1, 2)).trim()) throw new Error(`${book.kind}: the accounting period is empty`);
  if (!/^Dt\/Time: /.test(String(cellValue(sheet, 2, 1)))) {
    throw new Error(`${book.kind}: row 2 is not a "Dt/Time:" stamp (got "${cellValue(sheet, 2, 1)}")`);
  }
  if (!String(cellValue(sheet, 3, 1)).trim()) throw new Error(`${book.kind}: the company name is empty`);
  if (cellValue(sheet, 4, 1) !== expectedTitle) {
    throw new Error(`${book.kind}: title is "${cellValue(sheet, 4, 1)}", expected "${expectedTitle}"`);
  }
  if (otherTitles.includes(String(cellValue(sheet, 4, 1)))) {
    throw new Error(`${book.kind}: the workbook carries another book's title (${cellValue(sheet, 4, 1)})`);
  }
  if (!String(cellValue(sheet, 5, 1)).startsWith('Report Date ')) {
    throw new Error(`${book.kind}: row 5 is not a "Report Date" line (got "${cellValue(sheet, 5, 1)}")`);
  }

  const columns = IRD_COLUMNS[book.kind];
  for (let index = 0; index < columns.length; index += 1) {
    const printed = cellValue(sheet, 7, index + 1);
    if (printed !== columns[index].label) {
      throw new Error(
        `${book.kind}: column ${index + 1} prints "${printed}", expected "${columns[index].label}"`
      );
    }
  }
  if (String(cellValue(sheet, 7, columns.length + 1)).trim() !== '') {
    throw new Error(`${book.kind}: the column row carries extra cells after "${columns[columns.length - 1].label}"`);
  }

  // Data rows end where the Grand Total row begins.
  let dataRows = 0;
  while (dataRows < 5000 && String(cellValue(sheet, 8 + dataRows, 3)).trim() !== 'Grand Total In RS') {
    dataRows += 1;
  }
  if (String(cellValue(sheet, 8 + dataRows, 3)).trim() !== 'Grand Total In RS') {
    throw new Error(`${book.kind}: no Grand Total In RS row found`);
  }
  if (dataRows === 0) throw new Error(`${book.kind}: the workbook has no data rows`);

  const firstDate = String(cellValue(sheet, 8, 1));
  const firstBsDate = String(cellValue(sheet, 8, 2));
  if (!/^\d{4}-\d{2}-\d{2}$/.test(firstDate)) {
    throw new Error(`${book.kind}: the first row's date is "${firstDate}", expected an AD YYYY-MM-DD date`);
  }
  if (!/^\d{4}-\d{2}-\d{2}$/.test(firstBsDate)) {
    throw new Error(`${book.kind}: the first row's Date (BS) is "${firstBsDate}", expected YYYY-MM-DD`);
  }

  return { rows: dataRows, title: expectedTitle };
}

// ---------------------------------------------------------------------------
// Main
// ---------------------------------------------------------------------------
async function main(): Promise<void> {
  if (typeof WebSocket !== 'function') {
    throw new Error('This check needs Node.js 22+ for its built-in WebSocket (DevTools Protocol).');
  }
  if (hasFlag('--build')) {
    check.log('Building production bundles…');
    const build = spawnSync('npm', ['run', 'build'], { stdio: 'inherit', shell: true });
    if (build.status !== 0) throw new Error('npm run build failed');
  } else if (!BASE_URL_ARG) {
    check.assertBuildExists();
  }

  const baseUrl = BASE_URL_ARG ? BASE_URL_ARG.replace(/\/$/, '') : await check.startServer();
  check.baseUrl = baseUrl;
  const session = await check.login({});
  check.log(`\nIRD register exports — ${baseUrl}`);
  check.log(`Account: ${check.email}\n`);

  const client = await check.launchBrowser();
  await client.send('Page.enable');
  await client.send('Runtime.enable');

  const downloadRoot = check.tempDir('ird-downloads-');
  await client.send('Browser.setDownloadBehavior', {
    behavior: 'allow',
    downloadPath: downloadRoot,
    eventsEnabled: true,
  });

  await check.seedSession(session);

  const results: string[] = [];
  for (const book of BOOKS) {
    const dir = path.join(downloadRoot, book.kind);
    fs.mkdirSync(dir, { recursive: true });
    await client.send('Browser.setDownloadBehavior', {
      behavior: 'allow',
      downloadPath: dir,
      eventsEnabled: true,
    });

    await client.send('Page.navigate', { url: `${baseUrl}${book.route}` });
    await check.waitForEvaluation('document.readyState === "complete"', 30000, `${book.route} to load`);
    const button = await check.waitForEvaluation(
      findButtonSource(book.button),
      30000,
      `the "${book.button}" button on ${book.route}`
    );
    if (button.disabled) throw new Error(`${book.kind}: the "${book.button}" button is disabled`);

    const clicked = await check.evaluate(clickButtonSource(book.button));
    if (clicked !== 'clicked') throw new Error(`${book.kind}: could not click "${book.button}" (${clicked})`);

    const { file, bytes } = await waitForDownload(dir, DOWNLOAD_TIMEOUT_MS);
    const result = await assertWorkbook(book, file, bytes);
    check.log(
      `✔ ${book.kind} downloaded ${path.basename(file)} (${bytes.length} bytes) — ` +
        `"${result.title}", ${result.rows} row(s) plus Grand Total In RS`
    );
    results.push(`${book.kind}: ${path.basename(file)}, ${bytes.length} bytes, ${result.rows} row(s)`);
  }

  const kinds = BOOKS.map((book) => book.kind).join(', ');
  check.log(`\n✔ IRD register exports OK — ${kinds} downloaded from a real click and parsed with exceljs.`);
  check.log(`  ${describeLaunchOutcome(check.browserLaunchAttempts)} (limit ${BROWSER_LAUNCH_ATTEMPTS}).`);
  check.appendStepSummary(['', '### IRD register exports', '', ...results.map((line) => `- ${line}`)]);
}

main()
  .catch((err) => check.fail(String((err as Error)?.message || err)))
  .finally(async () => {
    await check.shutdown();
    setTimeout(() => process.exit(process.exitCode || 0), 300);
  });
