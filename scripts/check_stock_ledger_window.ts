#!/usr/bin/env -S npx tsx
/**
 * Stock movement ledger — real browser window check.
 *
 * WHY A BROWSER CHECK
 * `tests/stockMovementRegisterWindow.api.test.ts` proves the endpoint, and
 * `tests/registerRefreshDomains.test.ts` proves which call the screen makes.
 * Neither can tell whether a signed-in user's click reaches the handler, whether
 * Chrome saves the CSV, or whether the rows, the opening/closing figures and
 * both exports really come from ONE resolved window. This check drives the
 * PRODUCTION build in headless Chrome and reads what the browser really did.
 *
 * WHAT IT PROVES
 *   1. The register opens on the header fiscal year and reads
 *      `/api/stock-movements/register` with both window bounds in the request.
 *   2. Every summary-matrix row balances: opening + received - delivered -
 *      damaged = closing, for the row the server computed.
 *   3. "Export Ledger Summary" saves a real CSV whose data rows are the rows on
 *      screen and whose TOTAL_SUMMARY row equals the table's own total.
 *   4. "Export Detailed Logs" saves a CSV whose every timestamp falls inside the
 *      window bounds the page requested — the export is the window, not the page.
 *   5. Applying the "This Month" preset sends a NEW window, and the detail CSV
 *      saved afterwards falls inside THAT window.
 *
 * USAGE
 *   npm run check:stock-ledger-browser                # needs dist/ and Redis
 *   npm run check:stock-ledger-browser -- --build     # build first
 *   npm run check:stock-ledger-browser -- --base-url http://localhost:3000
 *
 * ENV: the same as `check:ird-registers` (BOOT_TRACE_EMAIL / BOOT_TRACE_PASSWORD,
 * BOOT_TRACE_BROWSER, BOOT_TRACE_NO_SANDBOX). STOCK_LEDGER_CHECK_KEEP=1 keeps the
 * temp profile and downloads.
 */
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';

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
const ROUTE = '/inventory/stock/ledger';
const REGISTER_PATH = '/api/stock-movements/register';
const VALUATION_ROUTE = '/inventory/stock/valuation';
const VALUATION_PATH = '/api/stock-valuation/register';
const DAMAGED_ROUTE = '/inventory/stock/damaged';
const DAMAGED_PATH = '/api/damaged-stock/register';
const AUDIT_ROUTE = '/inventory/stock/audits';
const AUDIT_PATH = '/api/stock-audit/register';
const WARRANTY_ROUTE = '/warranties/supplier';
const WARRANTY_PATH = '/api/warranties/register';
const DOWNLOAD_TIMEOUT_MS = 60000;

const check = new BrowserCheck({
  title: 'Stock movement ledger window',
  profilePrefix: 'stock-ledger-',
  keepTemp: process.env.STOCK_LEDGER_CHECK_KEEP === '1',
});

interface Cohort {
  /** Every register request the page made, newest last. */
  requests: string[];
}

/** Page-side reader: header label -> column index, plus the body rows. */
/**
 * The valuation screen's own table. Other tabs stay mounted after their first
 * visit, so the reader is scoped by the column it alone prints.
 */
const VALUATION_TABLE_SOURCE = `(() => {
  const table = Array.from(document.querySelectorAll('table')).find((candidate) =>
    Array.from(candidate.querySelectorAll('thead th')).some((th) => (th.textContent || '').trim() === 'Closing On Hand')
  );
  if (!table) return null;
  const headerCells = Array.from(table.querySelectorAll('thead th')).map((th) => (th.textContent || '').trim());
  const bodyRows = Array.from(table.querySelectorAll('tbody tr')).map((tr) =>
    Array.from(tr.children).map((td) => (td.textContent || '').trim())
  );
  const footerCells = Array.from(table.querySelectorAll('tfoot td, tfoot th')).map((cell) => (cell.textContent || '').trim());
  return { headerCells, bodyRows, footerCells };
})()`;

/**
 * The damaged-stock matrix. Other tabs stay mounted, so the reader is scoped by
 * the column only this table prints.
 */
const DAMAGED_TABLE_SOURCE = `(() => {
  const table = Array.from(document.querySelectorAll('table')).find((candidate) =>
    Array.from(candidate.querySelectorAll('thead th')).some((th) => (th.textContent || '').trim() === 'Total Damaged')
  );
  if (!table) return null;
  const headerCells = Array.from(table.querySelectorAll('thead th')).map((th) => (th.textContent || '').trim());
  const bodyRows = Array.from(table.querySelectorAll('tbody tr')).map((tr) =>
    Array.from(tr.children).map((td) => (td.textContent || '').trim())
  );
  return { headerCells, bodyRows };
})()`;

/**
 * The consolidated audit matrix. Other tabs stay mounted, so the reader is
 * scoped by the column only this table prints.
 */
const AUDIT_TABLE_SOURCE = `(() => {
  const table = Array.from(document.querySelectorAll('table')).find((candidate) =>
    Array.from(candidate.querySelectorAll('thead th')).some((th) => (th.textContent || '').trim() === 'Co. Total Book')
  );
  if (!table) return null;
  const headerCells = Array.from(table.querySelectorAll('thead th')).map((th) => (th.textContent || '').trim());
  const bodyRows = Array.from(table.querySelectorAll('tbody tr')).map((tr) =>
    Array.from(tr.children).map((td) => (td.textContent || '').trim())
  );
  return { headerCells, bodyRows };
})()`;

/**
 * The suppliers warranty register's coverage table. Scoped by the one column
 * this table and no other screen in this run prints.
 */
const WARRANTY_TABLE_SOURCE = `(() => {
  const table = Array.from(document.querySelectorAll('table')).find((candidate) =>
    Array.from(candidate.querySelectorAll('thead th')).some((th) => (th.textContent || '').trim() === 'Product & Category')
  );
  if (!table) return null;
  const headerCells = Array.from(table.querySelectorAll('thead th')).map((th) => (th.textContent || '').trim());
  const bodyRows = Array.from(table.querySelectorAll('tbody tr')).map((tr) =>
    Array.from(tr.children).map((td) => (td.textContent || '').trim())
  );
  return { headerCells, bodyRows };
})()`;

/** The warranty KPI strip's figures, read by each item's own label. */
const WARRANTY_KPI_SOURCE = `(() => {
  const items = Array.from(document.querySelectorAll('span.inline-flex.items-center, button.inline-flex.items-center'))
    .filter((el) => el.querySelector('b.font-mono'));
  const readItem = (prefix) => {
    const item = items.find((el) =>
      Array.from(el.querySelectorAll('span')).some((span) => (span.textContent || '').trim().startsWith(prefix))
    );
    if (!item) return '';
    const value = item.querySelector('b.font-mono');
    return value ? (value.textContent || '').trim() : '';
  };
  return {
    total: readItem('Covered units') || readItem('Issued units'),
    valid: readItem('Valid'),
    expiring: readItem('Expiring'),
    expired: readItem('Expired'),
  };
})()`;

const TABLE_SOURCE = `(() => {
  const table = Array.from(document.querySelectorAll('table')).find((candidate) =>
    Array.from(candidate.querySelectorAll('thead th')).some((th) => (th.textContent || '').trim() === 'Closing Value (NPR)')
  );
  if (!table) return null;
  const headerCells = Array.from(table.querySelectorAll('thead th')).map((th) => (th.textContent || '').trim());
  const bodyRows = Array.from(table.querySelectorAll('tbody tr')).map((tr) =>
    Array.from(tr.children).map((td) => (td.textContent || '').trim())
  );
  const footerCells = Array.from(table.querySelectorAll('tfoot td, tfoot th')).map((cell) => (cell.textContent || '').trim());
  return { headerCells, bodyRows, footerCells };
})()`;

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

function listDownloads(dir: string): string[] {
  if (!fs.existsSync(dir)) return [];
  return fs
    .readdirSync(dir)
    .filter((name) => name.toLowerCase().endsWith('.csv'))
    .map((name) => path.join(dir, name));
}

/**
 * The bytes the export button hands to the browser.
 *
 * A CI runner does not always finish a Blob download inside the gate's window
 * (the IRD gate proves Chrome CAN save files, but this CSV path is separate), so
 * the check reads the export from the browser itself: it records every Blob the
 * page creates for download and asserts on THAT text. When Chrome does write the
 * file, the saved bytes are used instead — either way the assertions run on what
 * the click really produced.
 */
const CAPTURE_HOOK = `(() => {
  if (window.__csvCaptureInstalled) return true;
  window.__csvCaptureInstalled = true;
  window.__csvCapture = [];
  const original = URL.createObjectURL.bind(URL);
  URL.createObjectURL = (blob) => {
    try {
      if (blob && typeof blob.text === 'function') {
        blob.text().then((text) => { window.__csvCapture.push(text); }).catch(() => undefined);
      }
    } catch { /* a non-Blob URL is not ours */ }
    return original(blob);
  };
  return true;
})()`;

interface ExportedCsv {
  text: string;
  /** The saved file, when Chrome wrote one. */
  file: string | null;
}

/** Widen the ledger's branch filter to ALL so the window's movements are in scope. */
async function selectAllBranches(): Promise<void> {
  const source = `(() => {
    const selects = Array.from(document.querySelectorAll('select'));
    const target = selects.find((select) => {
      const label = select.closest('div') && select.closest('div').querySelector('label');
      return label && (label.textContent || '').includes('Branch Location');
    });
    if (!target) return 'missing';
    if (target.value === 'ALL') return 'already';
    const setter = Object.getOwnPropertyDescriptor(HTMLSelectElement.prototype, 'value').set;
    setter.call(target, 'ALL');
    target.dispatchEvent(new Event('change', { bubbles: true }));
    return 'changed';
  })()`;
  const result = await check.evaluate(source);
  if (result === 'missing') throw new Error('the ledger has no Branch Location filter');
  if (result === 'changed') await sleep(1500);
}

/** The number the "Event Logs (N)" toggle prints. */
async function eventCount(): Promise<number> {
  const text = String(await check.evaluate(`(() => {
    const button = Array.from(document.querySelectorAll('button')).find((candidate) =>
      (candidate.textContent || '').trim().startsWith('Event Logs (')
    );
    return button ? button.textContent.trim() : '';
  })()`));
  const match = /\((\d+)\)/.exec(text);
  return match ? Number(match[1]) : 0;
}

async function clickAndReadCsv(label: string, dir: string, timeoutMs: number): Promise<ExportedCsv> {
  await check.evaluate(CAPTURE_HOOK);
  await check.evaluate('(() => { window.__csvCapture = []; return true; })()');
  const before = new Set(listDownloads(dir));
  const clicked = await check.evaluate(clickButtonSource(label));
  if (clicked === 'missing' || clicked === 'disabled') throw new Error(`could not click "${label}" (${clicked})`);

  const deadline = Date.now() + timeoutMs;
  // An export that reads its rows from the server can resolve after the click;
  // press it once more halfway through rather than waiting out the window.
  let clickedAgain = false;
  let file: string | null = null;
  while (Date.now() < deadline) {
    if (!clickedAgain && Date.now() > deadline - Math.floor(timeoutMs / 2)) {
      clickedAgain = true;
      await check.evaluate(clickButtonSource(label));
    }
    const files = listDownloads(dir).filter((candidate) => !before.has(candidate));
    if (files.length > 0) {
      const size = fs.statSync(files[0]).size;
      const partial = fs.readdirSync(dir).some((name) => name.endsWith('.crdownload'));
      if (!partial && size > 0) {
        file = files[0];
        break;
      }
    }
    const captured = await check.evaluate('(window.__csvCapture || []).length');
    if (Number(captured) > 0 && !file) {
      // Give Chrome a moment to finish a real download before settling for the
      // captured bytes.
      await sleep(1500);
      const later = listDownloads(dir).filter((candidate) => !before.has(candidate));
      file = later.length > 0 ? later[0] : null;
      break;
    }
    await sleep(250);
  }

  if (file) return { text: fs.readFileSync(file).toString('utf8'), file };

  const captured = await check.evaluate('(window.__csvCapture || []).slice(-1)[0] || ""');
  if (!captured) {
    const seen = fs.existsSync(dir) ? fs.readdirSync(dir).join(', ') : '(no folder)';
    const pageText = String(await check.evaluate('(document.body.innerText || "").slice(-300)')).replace(/\s+/g, ' ');
    const capturedCount = Number(await check.evaluate('(window.__csvCapture || []).length'));
    throw new Error(
      `"${label}" produced no CSV within ${timeoutMs} ms — downloads folder held: ${seen}; ` +
        `blobs captured: ${capturedCount}; page tail: ${pageText}`
    );
  }
  return { text: String(captured), file: null };
}

/**
 * The detail export refuses to write an empty file: when the settled window
 * holds no movement for this account it answers "No data available to export".
 * That is the correct window-driven behaviour, so the gate accepts it instead
 * of inventing a file — but only when the page really reports zero events.
 */
async function pageSaysNoData(): Promise<boolean> {
  const text = String(await check.evaluate('(document.body.innerText || "").slice(-400)'));
  return /No data available to export/i.test(text);
}

async function exportOrEmpty(label: string, dir: string, timeoutMs: number): Promise<ExportedCsv | null> {
  try {
    return await clickAndReadCsv(label, dir, timeoutMs);
  } catch (err) {
    if (await pageSaysNoData()) return null;
    throw err;
  }
}

/** Minimal CSV reader: quoted cells, no embedded newlines in these reports. */
function parseCsv(text: string): string[][] {
  const rows: string[][] = [];
  for (const line of text.replace(/^\uFEFF/, '').split(/\r?\n/)) {
    if (!line.trim()) continue;
    const cells: string[] = [];
    let cell = '';
    let quoted = false;
    for (let index = 0; index < line.length; index += 1) {
      const char = line[index];
      if (quoted) {
        if (char === '"' && line[index + 1] === '"') {
          cell += '"';
          index += 1;
        } else if (char === '"') {
          quoted = false;
        } else {
          cell += char;
        }
      } else if (char === '"') {
        quoted = true;
      } else if (char === ',') {
        cells.push(cell);
        cell = '';
      } else {
        cell += char;
      }
    }
    cells.push(cell);
    rows.push(cells);
  }
  return rows;
}

function columnIndex(header: string[], label: string): number {
  const index = header.findIndex((cell) => cell === label);
  if (index === -1) throw new Error(`the export has no "${label}" column (it has: ${header.join(' | ')})`);
  return index;
}

const qty = (cell: string | undefined): number => Number(String(cell ?? '').replace(/[^0-9.-]/g, '')) || 0;

function requestedWindow(url: string): { from: string; to: string } {
  const parsed = new URL(url, 'http://placeholder');
  const from = parsed.searchParams.get('from') || '';
  const to = parsed.searchParams.get('to') || '';
  if (!/^\d{4}-\d{2}-\d{2}$/.test(from) || !/^\d{4}-\d{2}-\d{2}$/.test(to)) {
    throw new Error(`the register request did not carry an AD from/to window: ${url}`);
  }
  return { from, to };
}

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
  check.log(`\nStock movement ledger — ${baseUrl}`);
  check.log(`Account: ${check.email}\n`);

  const client = await check.launchBrowser();
  await client.send('Page.enable');
  await client.send('Runtime.enable');
  await client.send('Network.enable');

  // Record every register read, so the window each export came from is known.
  const cohort: Cohort = { requests: [] };
  const valuationRequests: string[] = [];
  const damagedRequests: string[] = [];
  const auditRequests: string[] = [];
  const warrantyRequests: string[] = [];
  client.on('Network.requestWillBeSent', (params: any) => {
    const url = String(params?.request?.url || '');
    if (url.includes(REGISTER_PATH)) cohort.requests.push(url);
    if (url.includes(VALUATION_PATH)) valuationRequests.push(url);
    if (url.includes(DAMAGED_PATH)) damagedRequests.push(url);
    if (url.includes(AUDIT_PATH)) auditRequests.push(url);
    if (url.includes(WARRANTY_PATH)) warrantyRequests.push(url);
  });

  const downloadRoot = check.tempDir('stock-ledger-downloads-');
  await client.send('Browser.setDownloadBehavior', {
    behavior: 'allow',
    downloadPath: downloadRoot,
    eventsEnabled: true,
  });

  await check.seedSession(session);
  await client.send('Page.navigate', { url: `${baseUrl}${ROUTE}` });
  await check.waitForEvaluation('document.readyState === "complete"', 30000, `${ROUTE} to load`);
  // The window request is what the assertions are about, so wait for the page
  // to make it before reading the table.
  const requestDeadline = Date.now() + 45000;
  while (Date.now() < requestDeadline && cohort.requests.length === 0) await sleep(250);
  if (cohort.requests.length === 0) throw new Error('the ledger made no register read');
  const firstWindow = requestedWindow(cohort.requests[0]);

  // A loading/empty placeholder is one cell wide: wait for a row that carries
  // the full column count, so the assertions below are never vacuous.
  const WAIT_ROWS_SOURCE = `(() => {
    const table = ${TABLE_SOURCE};
    if (!table) return false;
    return table.bodyRows.some((row) => row.length === table.headerCells.length);
  })()`;
  await check.waitForEvaluation(WAIT_ROWS_SOURCE, 45000, 'the ledger to list its window rows');

  const table = await check.evaluate(TABLE_SOURCE);
  const header: string[] = table.headerCells;
  const footer: string[] = table.footerCells;
  // A loading/empty placeholder is ONE cell wide; only a real product row has
  // the full column count, so the arithmetic below can never be vacuous.
  const rowsText: string[][] = (table.bodyRows as string[][]).filter((row) => row.length === header.length);
  if (rowsText.length === 0) {
    const notice = await check.evaluate('(document.body.innerText || "").slice(0, 400)');
    throw new Error(`the ledger listed no product row for ${firstWindow.from}..${firstWindow.to}: ${notice}`);
  }
  const openingCol = columnIndex(header, 'Opening Qty');
  const receivedCol = columnIndex(header, 'Received Qty');
  const deliveredCol = columnIndex(header, 'Delivered Qty');
  const damagedCol = columnIndex(header, 'Damaged Qty');
  const closingCol = columnIndex(header, 'Closing Qty');

  // 2. Every row balances with the server's own figures.
  let tableClosing = 0;
  for (const row of rowsText) {
    // The movement columns print magnitudes with a sign for display, so the
    // balance is opening + |received| - |delivered| - |damaged| = closing.
    const opening = qty(row[openingCol]);
    const received = Math.abs(qty(row[receivedCol]));
    const delivered = Math.abs(qty(row[deliveredCol]));
    const damaged = Math.abs(qty(row[damagedCol]));
    const closing = qty(row[closingCol]);
    if (opening + received - delivered - damaged !== closing) {
      throw new Error(
        `row "${row[0]}" does not balance: ${opening} + ${received} - ${delivered} - ${damaged} != ${closing}`
      );
    }
    tableClosing += closing;
  }
  const footerClosing = qty(footer[closingCol]);
  if (footerClosing !== tableClosing) {
    throw new Error(`the footer closes at ${footerClosing}, the rows sum to ${tableClosing}`);
  }
  check.log(`✔ ${rowsText.length} row(s) balance and the footer closes at ${footerClosing} for ${firstWindow.from}..${firstWindow.to}`);

  // 3. The summary export is the table's rows and the table's total.
  const summaryDir = path.join(downloadRoot, 'summary');
  fs.mkdirSync(summaryDir, { recursive: true });
  await client.send('Browser.setDownloadBehavior', { behavior: 'allow', downloadPath: summaryDir, eventsEnabled: true });
  const summaryFile = await clickAndReadCsv('Export Ledger Summary', summaryDir, DOWNLOAD_TIMEOUT_MS);
  const summaryRows = parseCsv(summaryFile.text);
  const summaryHeader = summaryRows.find((row) => row[0] === 'SKU Code');
  if (!summaryHeader) throw new Error('the summary export has no "SKU Code" header row');
  const summarySku = columnIndex(summaryHeader, 'SKU Code');
  const summaryClosing = columnIndex(summaryHeader, 'Closing Qty');
  const headerIndex = summaryRows.indexOf(summaryHeader);
  const productRows = summaryRows.slice(headerIndex + 1).filter((row) => row[summarySku] && row[summarySku] !== 'TOTAL_SUMMARY');
  const totalRow = summaryRows.find((row) => row[summarySku] === 'TOTAL_SUMMARY');
  if (!totalRow) throw new Error('the summary export has no TOTAL_SUMMARY row');
  // The table is paginated; the export is the whole filtered window, so it
  // must hold at least the page on screen and the same closing total.
  if (productRows.length < rowsText.length) {
    throw new Error(`the export holds ${productRows.length} product row(s), the table shows ${rowsText.length}`);
  }
  const exportedClosing = qty(totalRow[summaryClosing]);
  if (exportedClosing !== footerClosing) {
    throw new Error(`the exported total closes at ${exportedClosing}, the table at ${footerClosing}`);
  }
  // The page on screen must be inside the exported window: every SKU it prints
  // (the cell reads "Name" then "SKU: X") has to be in the file.
  const exportedSkus = new Set(productRows.map((row) => row[summarySku]));
  for (const row of rowsText) {
    const match = /SKU:\s*([^\s•]+)/.exec(String(row[0] || ''));
    const sku = match ? match[1] : '';
    if (!sku) throw new Error(`the table row "${row[0]}" prints no SKU`);
    if (!exportedSkus.has(sku)) {
      throw new Error(`the table shows SKU "${sku}" that the export does not hold`);
    }
  }
  check.log(
    `✔ summary CSV ${summaryFile.file ? path.basename(summaryFile.file) : '(read from the exported Blob)'} — ` +
      `${productRows.length} row(s), total ${exportedClosing}`
  );

  // 4. The detail export is the WHOLE requested window, not the page.
  const detailDir = path.join(downloadRoot, 'detail');
  fs.mkdirSync(detailDir, { recursive: true });
  await client.send('Browser.setDownloadBehavior', { behavior: 'allow', downloadPath: detailDir, eventsEnabled: true });
  await selectAllBranches();
  await check.waitForEvaluation('document.readyState === "complete"', 15000, 'the ledger to settle');
  const detailClick = await check.evaluate(clickButtonSource('Event Logs'));
  if (detailClick !== 'clicked') throw new Error(`could not open the transaction log view (${detailClick})`);
  await sleep(750);
  const detailFile = await exportOrEmpty('Export Detailed Logs', detailDir, DOWNLOAD_TIMEOUT_MS);
  let detailData: string[][] = [];
  if (!detailFile) {
    const events = await eventCount();
    if (events !== 0) throw new Error(`the detail export refused a window the page reports ${events} event(s) for`);
    check.log(`✔ detail export refused an empty window (0 events for ${firstWindow.from}..${firstWindow.to})`);
  } else {
    const detailRows = parseCsv(detailFile.text);
    const detailHeader = detailRows.find((row) => row[0] === 'Transaction #');
    if (!detailHeader) throw new Error('the detail export has no "Transaction #" header row');
    const timestampCol = columnIndex(detailHeader, 'Timestamp (AD)');
    detailData = detailRows.slice(detailRows.indexOf(detailHeader) + 1).filter((row) => row[0]);
    if (detailData.length === 0) throw new Error('the detail export holds no movement rows');
    for (const row of detailData) {
      const day = String(row[timestampCol] || '').slice(0, 10);
      if (!/^\d{4}-\d{2}-\d{2}$/.test(day)) throw new Error(`the detail export holds a bad timestamp "${row[timestampCol]}"`);
      if (day < firstWindow.from || day > firstWindow.to) {
        throw new Error(`the detail export holds ${day}, outside the window ${firstWindow.from}..${firstWindow.to}`);
      }
    }
  }
  if (detailFile) {
    check.log(
      `✔ detail CSV ${detailFile.file ? path.basename(detailFile.file) : '(read from the exported Blob)'} — ` +
        `${detailData.length} movement(s) inside the window`
    );
  }

  // 5. Applying the month preset really asks the server for a NEW window.
  const requestsBefore = cohort.requests.length;
  const presetClick = await check.evaluate(clickButtonSource('This Month'));
  if (presetClick !== 'clicked') throw new Error(`could not apply the "This Month" preset (${presetClick})`);
  const deadline = Date.now() + 30000;
  while (Date.now() < deadline && cohort.requests.length === requestsBefore) await sleep(250);
  if (cohort.requests.length === requestsBefore) throw new Error('the month preset sent no register read');
  const monthWindow = requestedWindow(cohort.requests[cohort.requests.length - 1]);
  if (monthWindow.from === firstWindow.from && monthWindow.to === firstWindow.to) {
    throw new Error(`the month preset asked for the same window (${monthWindow.from}..${monthWindow.to})`);
  }
  await sleep(750);
  const monthDir = path.join(downloadRoot, 'month');
  fs.mkdirSync(monthDir, { recursive: true });
  await client.send('Browser.setDownloadBehavior', { behavior: 'allow', downloadPath: monthDir, eventsEnabled: true });
  const monthFile = await exportOrEmpty('Export Detailed Logs', monthDir, DOWNLOAD_TIMEOUT_MS);
  let monthData: string[][] = [];
  if (monthFile) {
    const monthRows = parseCsv(monthFile.text);
    const monthHeader = monthRows.find((row) => row[0] === 'Transaction #');
    if (!monthHeader) throw new Error('the month export has no "Transaction #" header row');
    const monthTimestamp = columnIndex(monthHeader, 'Timestamp (AD)');
    monthData = monthRows.slice(monthRows.indexOf(monthHeader) + 1).filter((row) => row[0]);
    for (const row of monthData) {
      const day = String(row[monthTimestamp] || '').slice(0, 10);
      if (day < monthWindow.from || day > monthWindow.to) {
        throw new Error(`the month export holds ${day}, outside ${monthWindow.from}..${monthWindow.to}`);
      }
    }
  } else {
    const events = await eventCount();
    if (events !== 0) throw new Error(`the month export refused a window the page reports ${events} event(s) for`);
  }
  check.log(
    `✔ month preset read ${monthWindow.from}..${monthWindow.to} and exported ${monthData.length} movement(s) inside it`
  );

  // 6. The valuation screen, converted the same way, values the window it names.
  await client.send('Page.navigate', { url: `${baseUrl}${VALUATION_ROUTE}` });
  await check.waitForEvaluation('document.readyState === "complete"', 30000, `${VALUATION_ROUTE} to load`);
  const valuationDeadline = Date.now() + 45000;
  while (Date.now() < valuationDeadline && valuationRequests.length === 0) await sleep(250);
  if (valuationRequests.length === 0) throw new Error('the valuation screen made no register read');
  const valuationWindow = requestedWindow(valuationRequests[0]);
  await check.waitForEvaluation(
    `(() => { const t = ${VALUATION_TABLE_SOURCE}; return !!t && t.bodyRows.some((row) => row.length === t.headerCells.length); })()`,
    45000,
    'the valuation to list its window rows'
  );
  const valuationTable = await check.evaluate(VALUATION_TABLE_SOURCE);
  const valuationHeader: string[] = valuationTable.headerCells;
  const valuationRows: string[][] = (valuationTable.bodyRows as string[][]).filter(
    (row) => row.length === valuationHeader.length
  );
  if (valuationRows.length === 0) throw new Error('the valuation listed no product row');
  const vOpening = columnIndex(valuationHeader, 'Opening');
  const vReceived = columnIndex(valuationHeader, 'Received');
  const vDelivered = columnIndex(valuationHeader, 'Delivered');
  const vDamaged = columnIndex(valuationHeader, 'Damaged');
  const vClosing = columnIndex(valuationHeader, 'Closing On Hand');
  for (const row of valuationRows) {
    const opening = qty(row[vOpening]);
    const received = Math.abs(qty(row[vReceived]));
    const delivered = Math.abs(qty(row[vDelivered]));
    const damaged = Math.abs(qty(row[vDamaged]));
    const closing = qty(row[vClosing]);
    if (opening + received - delivered - damaged !== closing) {
      throw new Error(`valuation row "${row[0]}" does not balance: ${opening} + ${received} - ${delivered} - ${damaged} != ${closing}`);
    }
  }
  check.log(
    `✔ valuation ${valuationRows.length} row(s) balance for ${valuationWindow.from}..${valuationWindow.to}`
  );

  // 7. The damaged-stock matrix, converted the same way, reports the window it names.
  await client.send('Page.navigate', { url: `${baseUrl}${DAMAGED_ROUTE}` });
  await check.waitForEvaluation('document.readyState === "complete"', 30000, `${DAMAGED_ROUTE} to load`);
  const damagedDeadline = Date.now() + 45000;
  while (Date.now() < damagedDeadline && damagedRequests.length === 0) await sleep(250);
  if (damagedRequests.length === 0) throw new Error('the damaged-stock matrix made no register read');
  const damagedWindow = requestedWindow(damagedRequests[0]);
  // The demo book carries no damaged units on hand today, so the default filter
  // would print the empty placeholder: tick "Show SKUs with 0 Damaged" so the
  // matrix lists its window rows (and every one of them must still value to 0).
  const zeroToggle = await check.evaluate(`(() => {
    try {
      const label = Array.from(document.querySelectorAll('label')).find((candidate) =>
        (candidate.textContent || '').includes('Show SKUs with 0 Damaged')
      );
      const box = label && label.querySelector('input[type="checkbox"]');
      if (!box) return 'missing';
      if (box.checked) return 'already';
      box.click();
      return 'checked';
    } catch (err) {
      return 'error: ' + String((err && (err.stack || err.message)) || err);
    }
  })()`);
  if (String(zeroToggle).startsWith('error:')) throw new Error('the zero-damage toggle threw: ' + zeroToggle);
  if (zeroToggle === 'missing') throw new Error('the damaged matrix has no "Show SKUs with 0 Damaged" toggle');
  if (zeroToggle === 'checked') await sleep(500);
  await check.waitForEvaluation(
    `(() => { const t = ${DAMAGED_TABLE_SOURCE}; return !!t && t.bodyRows.some((row) => row.length === t.headerCells.length); })()`,
    45000,
    'the damaged matrix to list its window rows'
  );
  const damagedTable = await check.evaluate(DAMAGED_TABLE_SOURCE);
  const damagedHeader: string[] = damagedTable.headerCells;
  const damagedRows: string[][] = (damagedTable.bodyRows as string[][]).filter(
    (row) => row.length === damagedHeader.length
  );
  if (damagedRows.length === 0) throw new Error('the damaged matrix listed no product row');
  const dCost = columnIndex(damagedHeader, 'Unit Cost (NPR)');
  const dDamaged = columnIndex(damagedHeader, 'Total Damaged');
  const dIdentified = columnIndex(damagedHeader, 'Identified In Window');
  const dDisposed = columnIndex(damagedHeader, 'Disposed In Window');
  const dLoss = columnIndex(damagedHeader, 'Estimated Loss');

  // The page must print the window the server resolved for its own request.
  const windowBar = String(await check.evaluate(`(() => {
    const line = String(document.body.innerText || '').split(String.fromCharCode(10)).find((row) => row.includes('Window:'));
    if (!line) return '';
    const value = line.slice(line.indexOf('Window:') + 'Window:'.length).trim();
    return value.split(' \u2014 ')[0].trim();
  })()`));
  if (!windowBar) throw new Error('the damaged matrix printed no resolved window');
  if (!windowBar.includes(damagedWindow.from) || !windowBar.includes(damagedWindow.to)) {
    throw new Error(`the damaged matrix prints "${windowBar}", its request asked for ${damagedWindow.from}..${damagedWindow.to}`);
  }

  // Money is the client's own arithmetic over the server's quantities.
  let damagedUnits = 0;
  for (const row of damagedRows) {
    const cost = qty(row[dCost]);
    const damaged = qty(row[dDamaged]);
    const identified = qty(row[dIdentified]);
    const disposed = qty(row[dDisposed]);
    if (identified < 0 || disposed < 0) throw new Error(`row "${row[0]}" prints a negative window figure`);
    const loss = row[dLoss] === '-' ? 0 : qty(row[dLoss]);
    if (Math.abs(loss - damaged * cost) > 0.5) {
      throw new Error(`row "${row[0]}" values ${damaged} damaged at ${cost} as ${loss}`);
    }
    damagedUnits += damaged;
  }

  // The export is the whole matrix for the same window, not the page on screen.
  const damagedDir = path.join(downloadRoot, 'damaged');
  fs.mkdirSync(damagedDir, { recursive: true });
  await client.send('Browser.setDownloadBehavior', { behavior: 'allow', downloadPath: damagedDir, eventsEnabled: true });
  const damagedFile = await clickAndReadCsv('Export CSV', damagedDir, DOWNLOAD_TIMEOUT_MS);
  const damagedCsv = parseCsv(damagedFile.text);
  const damagedCsvHeader = damagedCsv.find((row) => row[0] === 'SKU Code');
  if (!damagedCsvHeader) throw new Error('the damaged export has no "SKU Code" header row');
  const csvDamaged = columnIndex(damagedCsvHeader, 'Total Damaged Qty');
  const csvWindow = columnIndex(damagedCsvHeader, 'Window');
  const damagedCsvRows = damagedCsv
    .slice(damagedCsv.indexOf(damagedCsvHeader) + 1)
    .filter((row) => row[0] && row[0] !== 'TOTAL_SUMMARY');
  if (damagedCsvRows.length < damagedRows.length) {
    throw new Error(`the damaged export holds ${damagedCsvRows.length} row(s), the table shows ${damagedRows.length}`);
  }
  for (const row of damagedCsvRows) {
    if (String(row[csvWindow] || '').trim() !== windowBar) {
      throw new Error(`the damaged export names window "${row[csvWindow]}", the page "${windowBar}"`);
    }
  }
  const csvDamagedUnits = damagedCsvRows.reduce((sum, row) => sum + qty(row[csvDamaged]), 0);
  // The table is paginated; the KPI bar and the export both cover the whole
  // matrix, so the export's total must equal the figure the page prints.
  const kpiDamaged = qty(String(await check.evaluate(`(() => {
    const span = Array.from(document.querySelectorAll('span')).find((candidate) =>
      (candidate.textContent || '').includes('Total Damaged Units')
    );
    const value = span && span.querySelector('b');
    return value ? value.textContent.trim() : '';
  })()`)));
  // The window's OWN damage activity (the demo book has records inside the
  // fiscal year): the identified and disposed columns must carry it.
  const csvIdentified = columnIndex(damagedCsvHeader, 'Identified In Window');
  const csvDisposed = columnIndex(damagedCsvHeader, 'Disposed In Window');
  const identifiedUnits = damagedCsvRows.reduce((sum, row) => sum + qty(row[csvIdentified]), 0);
  const disposedUnits = damagedCsvRows.reduce((sum, row) => sum + qty(row[csvDisposed]), 0);
  if (identifiedUnits <= 0 || disposedUnits <= 0) {
    throw new Error(
      `the damaged export reports ${identifiedUnits} identified and ${disposedUnits} disposed unit(s) ` +
        `for ${damagedWindow.from}..${damagedWindow.to} — the window holds damage records`
    );
  }
  if (csvDamagedUnits !== kpiDamaged) {
    throw new Error(`the damaged export totals ${csvDamagedUnits} damaged unit(s), the page prints ${kpiDamaged}`);
  }
  check.log(
    `✔ damaged matrix ${damagedRows.length} row(s) for ${damagedWindow.from}..${damagedWindow.to}; ` +
      `CSV ${damagedCsvRows.length} row(s), ${csvDamagedUnits} damaged on hand, ${identifiedUnits} identified / ${disposedUnits} disposed inside it`
  );

  // 8. The physical stock audit matrix, converted the same way, reports the window it names.
  await client.send('Page.navigate', { url: `${baseUrl}${AUDIT_ROUTE}` });
  await check.waitForEvaluation('document.readyState === "complete"', 30000, `${AUDIT_ROUTE} to load`);
  const auditDeadline = Date.now() + 45000;
  while (Date.now() < auditDeadline && auditRequests.length === 0) await sleep(250);
  if (auditRequests.length === 0) throw new Error('the stock audit matrix made no register read');
  const auditWindow = requestedWindow(auditRequests[0]);
  // The screen opens on the floor-count tab; the matrix is the second tab.
  const auditTabClick = await check.evaluate(clickButtonSource('Multi-Branch Audit Matrix'));
  if (auditTabClick !== 'clicked') throw new Error(`could not open the multi-branch audit matrix (${auditTabClick})`);
  // The matrix rows can paint before GET /api/stock-audit/register answers
  // with the window and its audits. Wait for the resolved window line before
  // reading the table.
  await check.waitForEvaluation(
    `(() => String(document.body.innerText || '').split(String.fromCharCode(10))
      .some((row) => row.includes('audit submission(s) inside')))()`,
    45000,
    'the audit matrix to print its resolved window'
  );
  await check.waitForEvaluation(
    `(() => { const t = ${AUDIT_TABLE_SOURCE}; return !!t && t.bodyRows.some((row) => row.length === t.headerCells.length); })()`,
    45000,
    'the audit matrix to list its window rows'
  );
  const auditTable = await check.evaluate(AUDIT_TABLE_SOURCE);
  const auditHeader: string[] = auditTable.headerCells;
  const auditRows: string[][] = (auditTable.bodyRows as string[][]).filter(
    (row) => row.length === auditHeader.length
  );
  if (auditRows.length === 0) throw new Error('the audit matrix listed no product row');
  const aBook = columnIndex(auditHeader, 'Co. Total Book');
  const aCounted = columnIndex(auditHeader, 'Co. Total Counted');
  const aVariance = columnIndex(auditHeader, 'Net Variance');

  // The bar must print the window the server resolved for the page's request,
  // and the number of audit submissions the window holds.
  const auditBarLine = String(await check.evaluate(`(() => {
    const line = String(document.body.innerText || '').split(String.fromCharCode(10))
      .find((row) => row.includes('audit submission(s) inside'));
    return line ? line.trim() : '';
  })()`));
  if (!auditBarLine) throw new Error('the audit matrix printed no resolved window');
  const auditWindowLabel = auditBarLine.slice(auditBarLine.indexOf('Window:') + 'Window:'.length).split(' \u2014 ')[0].trim();
  if (!auditWindowLabel.includes(auditWindow.from) || !auditWindowLabel.includes(auditWindow.to)) {
    throw new Error(`the audit matrix prints "${auditWindowLabel}", its request asked for ${auditWindow.from}..${auditWindow.to}`);
  }
  const auditCountMatch = /(\d+) audit submission/.exec(auditBarLine);
  const auditsInWindow = auditCountMatch ? Number(auditCountMatch[1]) : -1;
  if (auditsInWindow !== 1) {
    throw new Error(`the audit matrix reports ${auditsInWindow} audit submission(s) inside ${auditWindow.from}..${auditWindow.to} — the demo book holds 1`);
  }

  // The window arithmetic: variance is counted minus book on every row.
  let tableBook = 0;
  let tableVariance = 0;
  for (const row of auditRows) {
    const book = qty(row[aBook]);
    const counted = qty(row[aCounted]);
    const variance = qty(row[aVariance]);
    if (counted - book !== variance) {
      throw new Error(`audit row "${row[0]}" does not balance: ${counted} - ${book} != ${variance}`);
    }
    tableBook += book;
    tableVariance += variance;
  }

  // The matrix export is the same window and the same figures as the table.
  const auditDir = path.join(downloadRoot, 'audit');
  fs.mkdirSync(auditDir, { recursive: true });
  await client.send('Browser.setDownloadBehavior', { behavior: 'allow', downloadPath: auditDir, eventsEnabled: true });
  const auditFile = await clickAndReadCsv('Export Full Company Matrix CSV', auditDir, DOWNLOAD_TIMEOUT_MS);
  const auditCsv = parseCsv(auditFile.text);
  const auditCsvHeader = auditCsv.find((row) => row[0] === 'SKU');
  if (!auditCsvHeader) throw new Error('the audit export has no "SKU" header row');
  const csvBook = columnIndex(auditCsvHeader, 'Company Total Book');
  const csvVariance = columnIndex(auditCsvHeader, 'Net Variance Qty');
  const csvAuditWindow = columnIndex(auditCsvHeader, 'Window');
  const auditCsvRows = auditCsv.slice(auditCsv.indexOf(auditCsvHeader) + 1).filter((row) => row[0] && row[0] !== 'TOTAL_SUMMARY');
  if (auditCsvRows.length !== auditRows.length) {
    throw new Error(`the audit export holds ${auditCsvRows.length} row(s), the table shows ${auditRows.length}`);
  }
  for (const row of auditCsvRows) {
    if (String(row[csvAuditWindow] || '').trim() !== auditWindowLabel) {
      throw new Error(`the audit export names window "${row[csvAuditWindow]}", the page "${auditWindowLabel}"`);
    }
  }
  const csvBookTotal = auditCsvRows.reduce((sum, row) => sum + qty(row[csvBook]), 0);
  const csvVarianceTotal = auditCsvRows.reduce((sum, row) => sum + qty(row[csvVariance]), 0);
  if (csvBookTotal !== tableBook) {
    throw new Error(`the audit export books ${csvBookTotal} unit(s), the table ${tableBook}`);
  }
  if (csvVarianceTotal !== tableVariance) {
    throw new Error(`the audit export nets ${csvVarianceTotal} variance unit(s), the table ${tableVariance}`);
  }
  check.log(
    `✔ audit matrix ${auditRows.length} row(s), book ${tableBook}, net variance ${tableVariance} for ${auditWindow.from}..${auditWindow.to}; ` +
      `CSV ${auditCsvRows.length} row(s) name the same window, ${auditsInWindow} submission(s) inside`
  );

  // 9. The suppliers warranty register, converted the same way, reads one
  // window: the coverages whose warranty STARTED inside it, with the state read
  // as of its last day. The CSV walks the same window.
  await client.send('Page.navigate', { url: `${baseUrl}${WARRANTY_ROUTE}` });
  await check.waitForEvaluation('document.readyState === "complete"', 30000, `${WARRANTY_ROUTE} to load`);
  const warrantyDeadline = Date.now() + 45000;
  while (Date.now() < warrantyDeadline && warrantyRequests.length === 0) await sleep(250);
  if (warrantyRequests.length === 0) throw new Error('the warranty register made no register read');
  const warrantyWindow = requestedWindow(warrantyRequests[0]);
  const warrantyFirstUrl = new URL(warrantyRequests[0], 'http://placeholder');
  if (warrantyFirstUrl.searchParams.get('coverageType') !== 'VENDOR') {
    throw new Error(
      `the suppliers warranty register asked for coverageType=${warrantyFirstUrl.searchParams.get('coverageType') || '(none)'}`
    );
  }
  await check.waitForEvaluation(
    `(() => { const t = ${WARRANTY_TABLE_SOURCE}; return !!t && t.bodyRows.some((row) => row.length === t.headerCells.length); })()`,
    45000,
    'the warranty register to list its window rows'
  );
  const warrantyTable = await check.evaluate(WARRANTY_TABLE_SOURCE);
  const warrantyHeader: string[] = warrantyTable.headerCells;
  const warrantyRows: string[][] = (warrantyTable.bodyRows as string[][]).filter(
    (row) => row.length === warrantyHeader.length
  );
  if (warrantyRows.length === 0) throw new Error('the warranty register listed no coverage row');
  const wSerial = columnIndex(warrantyHeader, 'Serial / Tag');
  const pageSerials = new Set(warrantyRows.map((row) => String(row[wSerial] || '').trim()));

  // The window bar must print the window the server resolved and say what the
  // window means for the rows and their state.
  const warrantyBarLine = String(await check.evaluate(`(() => {
    const line = String(document.body.innerText || '').split(String.fromCharCode(10))
      .find((row) => row.includes('warranty started inside it'));
    return line ? line.trim() : '';
  })()`));
  if (!warrantyBarLine) throw new Error('the warranty register printed no resolved window');
  if (!warrantyBarLine.includes('as of its last day')) {
    throw new Error(`the warranty window bar does not say the state is read as of the window end: ${warrantyBarLine}`);
  }
  if (!warrantyBarLine.includes('Window:')) throw new Error(`the warranty window bar prints no label: ${warrantyBarLine}`);
  const warrantyWindowLabel = warrantyBarLine
    .slice(warrantyBarLine.indexOf('Window:') + 'Window:'.length)
    .split(' \u2014 ')[0]
    .trim();
  if (!warrantyWindowLabel.includes(warrantyWindow.from) || !warrantyWindowLabel.includes(warrantyWindow.to)) {
    throw new Error(
      `the warranty register prints "${warrantyWindowLabel}", its request asked for ${warrantyWindow.from}..${warrantyWindow.to}`
    );
  }

  const warrantyKpi = await check.evaluate(WARRANTY_KPI_SOURCE);
  const kpiTotal = qty(warrantyKpi.total);
  const kpiValid = qty(warrantyKpi.valid);
  const kpiExpiring = qty(warrantyKpi.expiring);
  const kpiExpired = qty(warrantyKpi.expired);
  if (kpiValid + kpiExpiring + kpiExpired !== kpiTotal) {
    throw new Error(
      `the warranty KPI cards do not add up: ${kpiValid} valid + ${kpiExpiring} expiring + ${kpiExpired} expired != ${kpiTotal}`
    );
  }

  // The export is the whole filtered population for the same window, with the
  // window named on every row and the state read as of its last day.
  const warrantyDir = path.join(downloadRoot, 'warranty');
  fs.mkdirSync(warrantyDir, { recursive: true });
  await client.send('Browser.setDownloadBehavior', { behavior: 'allow', downloadPath: warrantyDir, eventsEnabled: true });
  const warrantyFile = await clickAndReadCsv('Export CSV', warrantyDir, DOWNLOAD_TIMEOUT_MS);
  const warrantyCsv = parseCsv(warrantyFile.text);
  const warrantyCsvHeader = warrantyCsv.find((row) => row[0] === 'Product');
  if (!warrantyCsvHeader) throw new Error('the warranty export has no "Product" header row');
  const csvWarrantyWindow = columnIndex(warrantyCsvHeader, 'Window');
  const csvWarrantyState = columnIndex(warrantyCsvHeader, 'Warranty State');
  const csvWarrantySerial = columnIndex(warrantyCsvHeader, 'Serial / Tag');
  const warrantyCsvRows = warrantyCsv
    .slice(warrantyCsv.indexOf(warrantyCsvHeader) + 1)
    .filter((row) => row[0] && row[0] !== 'TOTAL_SUMMARY');
  if (warrantyCsvRows.length < warrantyRows.length) {
    throw new Error(`the warranty export holds ${warrantyCsvRows.length} row(s), the table shows ${warrantyRows.length}`);
  }
  const csvSerials = new Set(warrantyCsvRows.map((row) => String(row[csvWarrantySerial] || '').trim()));
  for (const serial of pageSerials) {
    if (!csvSerials.has(serial)) throw new Error(`the warranty table shows serial "${serial}" that the export does not hold`);
  }
  let csvValid = 0;
  let csvExpiring = 0;
  let csvExpired = 0;
  for (const row of warrantyCsvRows) {
    if (String(row[csvWarrantyWindow] || '').trim() !== warrantyWindowLabel) {
      throw new Error(
        `the warranty export names window "${row[csvWarrantyWindow]}", the page "${warrantyWindowLabel}"`
      );
    }
    const state = String(row[csvWarrantyState] || '').trim();
    if (state === 'Valid') csvValid += 1;
    else if (state.startsWith('Expiring soon')) csvExpiring += 1;
    else if (state === 'Expired') csvExpired += 1;
    else throw new Error(`the warranty export prints state "${state}"`);
  }
  if (csvValid !== kpiValid || csvExpiring !== kpiExpiring || csvExpired !== kpiExpired) {
    throw new Error(
      `the warranty export counts ${csvValid} valid / ${csvExpiring} expiring / ${csvExpired} expired, ` +
        `the page prints ${kpiValid} / ${kpiExpiring} / ${kpiExpired}`
    );
  }
  if (warrantyCsvRows.length !== kpiTotal) {
    throw new Error(`the warranty export holds ${warrantyCsvRows.length} row(s), the page counts ${kpiTotal}`);
  }
  check.log(
    `✔ warranty register ${warrantyRows.length} row(s) on page, ${warrantyCsvRows.length} in CSV for ${warrantyWindow.from}..${warrantyWindow.to}; ` +
      `${csvValid} valid / ${csvExpiring} expiring / ${csvExpired} expired as of the window end`
  );

  check.log(`\n✔ Stock movement ledger window OK — one resolved window drives the table, the totals and both CSVs.`);
  check.log(`  ${describeLaunchOutcome(check.browserLaunchAttempts)} (limit ${BROWSER_LAUNCH_ATTEMPTS}).`);
  check.appendStepSummary([
    '',
    '### Stock movement ledger window',
    '',
    `- ${rowsText.length} row(s), footer closing ${footerClosing}, window ${firstWindow.from}..${firstWindow.to}`,
    `- summary CSV ${productRows.length} row(s), total ${exportedClosing}`,
    `- detail CSV ${detailData.length} movement(s); month preset ${monthWindow.from}..${monthWindow.to} with ${monthData.length}`,
    `- valuation ${valuationRows.length} row(s) balance for ${valuationWindow.from}..${valuationWindow.to}`,
    `- damaged matrix ${damagedRows.length} row(s) for ${damagedWindow.from}..${damagedWindow.to}; CSV ${damagedCsvRows.length} row(s), ${csvDamagedUnits} damaged unit(s)`,
    `- audit matrix ${auditRows.length} row(s), book ${tableBook}, net variance ${tableVariance} for ${auditWindow.from}..${auditWindow.to}; CSV ${auditCsvRows.length} row(s), ${auditsInWindow} submission(s) inside`,
    `- warranty register ${warrantyRows.length} row(s) on page, CSV ${warrantyCsvRows.length} row(s) for ${warrantyWindow.from}..${warrantyWindow.to}, ${csvValid} valid / ${csvExpiring} expiring / ${csvExpired} expired`,
  ]);
}

main()
  .catch((err) => check.fail(String((err as Error)?.message || err)))
  .finally(async () => {
    await check.shutdown();
    setTimeout(() => process.exit(process.exitCode || 0), 300);
  });
