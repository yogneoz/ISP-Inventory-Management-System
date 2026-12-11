#!/usr/bin/env -S npx tsx
/**
 * IRD books — real browser download check (SB and PB).
 *
 * WHY A BROWSER CHECK
 * `tests/irdRegister.test.ts` proves the row builders and the workbook writer,
 * but it stubs `document`/`URL.createObjectURL`: it cannot tell whether a real
 * click from a signed-in user reaches the handler, whether Chrome accepts the
 * Blob as a file, or whether the saved bytes are the bytes we wrote. This check
 * drives the PRODUCTION build in headless Chrome, signs in, opens the sales and
 * purchases registers, clicks each IRD export button, and reads the .xlsx that
 * Chrome actually saved. It then opens that file with exceljs and asserts the
 * sample header block, the exact column row, at least one data row and the
 * Grand Total row.
 *
 * It reuses the repo's existing browser harness (the Chrome DevTools Protocol
 * over Node's built-in WebSocket, no browser-automation dependency — the same
 * transport `scripts/check_boot_timing.mjs` uses), and the same demo account
 * and server boot.
 *
 * WHAT IT PROVES FOR EACH BOOK (SB, PB)
 *   1. The button exists on the register, is enabled, and a real click starts a
 *      download — no "no data" dialog.
 *   2. The saved file name ends in `.xlsx` and starts with the book's prefix.
 *   3. The file is a real workbook (over 1 KB, opens with exceljs).
 *   4. Row 1 is the Accounting Period, row 2 the Dt/Time stamp, row 3 the
 *      company, row 4 the correct book title (never another book's), row 5 the
 *      Report Date.
 *   5. Row 7 is the exact column row for that book.
 *   6. At least one data row follows, with the AD date in column 1 and the BS
 *      date in column 2.
 *   7. The last row is `Grand Total In RS`.
 *
 * USAGE
 *   npm run check:ird-registers                # needs dist/ and a running Redis
 *   npm run check:ird-registers -- --build     # build first
 *   node ... --base-url http://localhost:3000  # against an already-running app
 *
 * ENV
 *   BOOT_TRACE_EMAIL / BOOT_TRACE_PASSWORD  demo account (superadmin@example.com / Demo@123)
 *   BOOT_TRACE_BROWSER                      browser executable
 *   BOOT_TRACE_NO_SANDBOX=1                 add --no-sandbox (CI runners)
 *   IRD_CHECK_KEEP=1                        keep the temp profile and downloads
 */
import { spawn, spawnSync } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import ExcelJS from 'exceljs';

import { IRD_COLUMNS, IRD_TITLES, type IrdRegisterKind } from '../client/src/utils/irdRegister';

const ROOT = process.cwd();
const args = process.argv.slice(2);
const argValue = (name: string): string | undefined => {
  const index = args.indexOf(name);
  return index >= 0 ? args[index + 1] : undefined;
};
const hasFlag = (name: string): boolean => args.includes(name);

const BASE_URL_ARG = argValue('--base-url');
const EMAIL = process.env.BOOT_TRACE_EMAIL || 'superadmin@example.com';
const PASSWORD = process.env.BOOT_TRACE_PASSWORD || 'Demo@123';
const KEEP = process.env.IRD_CHECK_KEEP === '1';
const DOWNLOAD_TIMEOUT_MS = 60000;

interface Book {
  kind: IrdRegisterKind;
  route: string;
  button: string;
  sheet: string;
}

const BOOKS: Book[] = [
  { kind: 'SB', route: '/sales/invoices', button: 'Export SB Excel', sheet: 'SB Sales Register' },
  { kind: 'PB', route: '/purchasing/invoices', button: 'Export PB Excel', sheet: 'PB Purchase Register' },
];

let browserChild: ReturnType<typeof spawn> | null = null;
let serverChild: ReturnType<typeof spawn> | null = null;
let serverLog = '';
let profileDir: string | null = null;
let downloadRoot: string | null = null;
let cdp: Cdp | null = null;

const isGithubActions = process.env.GITHUB_ACTIONS === 'true';

function log(line = ''): void {
  console.log(line);
}

function annotateProblem(message: string): void {
  if (!isGithubActions) return;
  const escaped = String(message).replace(/%/g, '%25').replace(/\r?\n/g, '%0A');
  console.log(`::error title=IRD register exports::${escaped}`);
}

function fail(message: string): void {
  annotateProblem(message);
  console.error(`\n✖ ${message}`);
  if (serverLog.trim()) {
    console.error('\nLast server output:\n' + serverLog.trim().split('\n').slice(-20).join('\n'));
  }
  process.exitCode = 1;
}

const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

function stopChild(child: ReturnType<typeof spawn> | null, tree = false): void {
  if (!child || child.exitCode !== null) return;
  try {
    if (tree && process.platform === 'win32') {
      spawnSync('taskkill', ['/PID', String(child.pid), '/T', '/F'], { stdio: 'ignore' });
    } else {
      child.kill('SIGKILL');
    }
  } catch {
    // Best effort.
  }
}

function cleanup(): void {
  try {
    cdp?.close();
  } catch {
    // Best effort.
  }
  cdp = null;
  stopChild(browserChild, true);
  browserChild = null;
  stopChild(serverChild);
  serverChild = null;
  if (!KEEP) {
    for (const dir of [profileDir, downloadRoot]) {
      if (!dir) continue;
      try {
        fs.rmSync(dir, { recursive: true, force: true, maxRetries: 3, retryDelay: 200 });
      } catch {
        // The OS temp cleaner gets anything still locked.
      }
    }
  }
  profileDir = null;
  downloadRoot = null;
}

// ---------------------------------------------------------------------------
// Server boot (same shape as check_boot_timing.mjs)
// ---------------------------------------------------------------------------
async function freePort(): Promise<number> {
  return new Promise((resolve, reject) => {
    const server = net.createServer();
    server.listen(0, '127.0.0.1', () => {
      const address = server.address();
      const port = typeof address === 'object' && address ? address.port : 0;
      server.close(() => (port ? resolve(port) : reject(new Error('no free port'))));
    });
    server.on('error', reject);
  });
}

async function waitForHttp(url: string, timeoutMs: number): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    try {
      const res = await fetch(url, { signal: AbortSignal.timeout(2000) });
      if (res.ok) return;
    } catch {
      // Not up yet.
    }
    await sleep(150);
  }
  throw new Error(`timed out waiting for ${url}`);
}

async function startProductionServer(): Promise<string> {
  if (!fs.existsSync(path.join(ROOT, 'dist', 'index.html')) || !fs.existsSync(path.join(ROOT, 'dist', 'server.cjs'))) {
    throw new Error('dist/ is missing — run `npm run build` first (or pass --build).');
  }
  const port = await freePort();
  serverChild = spawn(process.execPath, [path.join(ROOT, 'dist', 'server.cjs')], {
    env: {
      ...process.env,
      NODE_ENV: process.env.IRD_CHECK_SERVER_ENV || 'production',
      REDIS_URL: process.env.REDIS_URL || 'redis://127.0.0.1:6379',
      PORT: String(port),
      AUTH_TOKEN_SECRET: process.env.AUTH_TOKEN_SECRET || crypto.randomBytes(32).toString('hex'),
    },
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  const collect = (chunk: Buffer) => {
    serverLog += chunk.toString();
    if (serverLog.length > 20000) serverLog = serverLog.slice(-20000);
  };
  serverChild.stdout?.on('data', collect);
  serverChild.stderr?.on('data', collect);
  const baseUrl = `http://127.0.0.1:${port}`;
  await waitForHttp(`${baseUrl}/api/auth/setup-status`, 30000);
  return baseUrl;
}

async function login(baseUrl: string): Promise<{ token: string; user: unknown }> {
  const res = await fetch(`${baseUrl}/api/auth/login`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ email: EMAIL, password: PASSWORD }),
    signal: AbortSignal.timeout(15000),
  });
  if (!res.ok) {
    throw new Error(
      `login failed with HTTP ${res.status}. Seed the demo data (npm run setup:pg) or set ` +
        'BOOT_TRACE_EMAIL / BOOT_TRACE_PASSWORD.'
    );
  }
  const data = (await res.json()) as { token?: string; user?: unknown };
  if (!data.token || !data.user) throw new Error('login response had no token/user');
  return { token: data.token, user: data.user };
}

// ---------------------------------------------------------------------------
// Minimal CDP client (Node's built-in WebSocket, no dependency)
// ---------------------------------------------------------------------------
class Cdp {
  private nextId = 1;
  private pending = new Map<number, { resolve: (value: any) => void; reject: (err: Error) => void; method: string }>();

  constructor(private readonly ws: WebSocket) {
    ws.addEventListener('message', (event) => {
      let message: any;
      try {
        message = JSON.parse(String((event as MessageEvent).data));
      } catch {
        return;
      }
      if (!message.id) return;
      const pending = this.pending.get(message.id);
      if (!pending) return;
      this.pending.delete(message.id);
      if (message.error) pending.reject(new Error(`${pending.method}: ${message.error.message}`));
      else pending.resolve(message.result);
    });
  }

  static async connect(url: string): Promise<Cdp> {
    const ws = new WebSocket(url);
    await new Promise<void>((resolve, reject) => {
      ws.addEventListener('open', () => resolve(), { once: true });
      ws.addEventListener('error', () => reject(new Error('CDP WebSocket failed to open')), { once: true });
    });
    return new Cdp(ws);
  }

  async send(method: string, params: Record<string, unknown> = {}): Promise<any> {
    const id = this.nextId++;
    return new Promise((resolve, reject) => {
      this.pending.set(id, { resolve, reject, method });
      this.ws.send(JSON.stringify({ id, method, params }));
    });
  }

  close(): void {
    try {
      this.ws.close();
    } catch {
      // Best effort.
    }
  }
}

function findBrowser(): string {
  if (process.env.BOOT_TRACE_BROWSER) {
    if (!fs.existsSync(process.env.BOOT_TRACE_BROWSER)) {
      throw new Error(`BOOT_TRACE_BROWSER does not exist: ${process.env.BOOT_TRACE_BROWSER}`);
    }
    return process.env.BOOT_TRACE_BROWSER;
  }
  const candidates =
    process.platform === 'win32'
      ? [
          'C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe',
          'C:\\Program Files (x86)\\Google\\Chrome\\Application\\chrome.exe',
          `${process.env.LOCALAPPDATA || ''}\\Google\\Chrome\\Application\\chrome.exe`,
          'C:\\Program Files\\Microsoft\\Edge\\Application\\msedge.exe',
          'C:\\Program Files (x86)\\Microsoft\\Edge\\Application\\msedge.exe',
        ]
      : process.platform === 'darwin'
        ? [
            '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome',
            '/Applications/Microsoft Edge.app/Contents/MacOS/Microsoft Edge',
            '/Applications/Chromium.app/Contents/MacOS/Chromium',
          ]
        : ['google-chrome', 'google-chrome-stable', 'chromium', 'chromium-browser', 'microsoft-edge'];
  for (const candidate of candidates) {
    if (candidate.includes('/') || candidate.includes('\\')) {
      if (candidate && fs.existsSync(candidate)) return candidate;
    } else {
      const which = spawnSync('which', [candidate], { encoding: 'utf8' });
      if (which.status === 0) return which.stdout.trim();
    }
  }
  throw new Error('No Chrome/Edge/Chromium found. Install one or set BOOT_TRACE_BROWSER.');
}

async function launchBrowserOnce(executable: string): Promise<Cdp> {
  profileDir = fs.mkdtempSync(path.join(os.tmpdir(), 'ird-registers-'));
  const browserArgs = [
    '--headless=new',
    '--disable-gpu',
    '--no-first-run',
    '--no-default-browser-check',
    '--disable-extensions',
    '--disable-background-networking',
    '--disable-component-update',
    '--disable-sync',
    '--hide-scrollbars',
    '--mute-audio',
    '--window-size=1440,900',
    '--remote-debugging-port=0',
    `--user-data-dir=${profileDir}`,
    'about:blank',
  ];
  if (process.env.BOOT_TRACE_NO_SANDBOX === '1') browserArgs.unshift('--no-sandbox');
  browserChild = spawn(executable, browserArgs, { stdio: ['ignore', 'pipe', 'pipe'] });
  let browserLog = '';
  browserChild.stdout?.on('data', (chunk: Buffer) => (browserLog += chunk.toString()));
  browserChild.stderr?.on('data', (chunk: Buffer) => (browserLog += chunk.toString()));

  const portFile = path.join(profileDir, 'DevToolsActivePort');
  const deadline = Date.now() + 20000;
  while (!fs.existsSync(portFile)) {
    if (Date.now() > deadline) {
      throw new Error(`browser did not start (no DevToolsActivePort). Output:\n${browserLog.slice(-1500)}`);
    }
    if (browserChild.exitCode !== null) {
      throw new Error(`browser exited during startup (code ${browserChild.exitCode}):\n${browserLog.slice(-1500)}`);
    }
    await sleep(100);
  }
  await sleep(100);
  const [portLine] = fs.readFileSync(portFile, 'utf8').split('\n');
  const port = Number(portLine.trim());
  if (!port) throw new Error(`DevToolsActivePort had no port: ${portLine}`);

  await waitForHttp(`http://127.0.0.1:${port}/json/version`, 10000).catch(() => undefined);
  const res = await fetch(`http://127.0.0.1:${port}/json/new?about:blank`, { method: 'PUT' });
  if (!res.ok) throw new Error(`could not open a browser tab (HTTP ${res.status})`);
  const target = (await res.json()) as { webSocketDebuggerUrl?: string };
  if (!target.webSocketDebuggerUrl) throw new Error('new tab had no webSocketDebuggerUrl');
  return Cdp.connect(target.webSocketDebuggerUrl);
}

/** The runner sometimes refuses a launch without writing DevToolsActivePort. */
async function launchBrowser(): Promise<Cdp> {
  const executable = findBrowser();
  let lastError: unknown;
  for (let attempt = 1; attempt <= 3; attempt += 1) {
    try {
      return await launchBrowserOnce(executable);
    } catch (err) {
      lastError = err;
      try {
        cdp?.close();
      } catch {
        // Best effort.
      }
      cdp = null;
      stopChild(browserChild, true);
      browserChild = null;
      if (profileDir) {
        try {
          fs.rmSync(profileDir, { recursive: true, force: true, maxRetries: 3, retryDelay: 200 });
        } catch {
          // Windows may still hold the profile; the next attempt makes its own.
        }
        profileDir = null;
      }
      if (attempt < 3) {
        log(`⚠ browser launch attempt ${attempt}/3 failed — ${String((lastError as Error)?.message || lastError)}`);
        await sleep(500);
      }
    }
  }
  throw new Error(`browser did not start after 3 attempts — ${String((lastError as Error)?.message || lastError)}`);
}

// ---------------------------------------------------------------------------
// Page driving
// ---------------------------------------------------------------------------
async function evaluate(expression: string): Promise<any> {
  const client = cdp as Cdp;
  const result = await client.send('Runtime.evaluate', {
    expression,
    returnByValue: true,
    awaitPromise: true,
  });
  if (result.exceptionDetails) {
    throw new Error(`page exception: ${result.exceptionDetails.text}`);
  }
  return result.result?.value;
}

async function waitForEvaluation(expression: string, timeoutMs: number, description: string): Promise<any> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    try {
      const value = await evaluate(expression);
      if (value) return value;
    } catch {
      // The execution context is replaced during navigation; retry.
    }
    await sleep(100);
  }
  throw new Error(`timed out waiting for ${description}`);
}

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
  const sheet = workbook.getWorksheet(book.sheet);
  if (!sheet) {
    const names = workbook.worksheets.map((worksheet) => worksheet.name).join(', ');
    throw new Error(`${book.kind}: workbook has no "${book.sheet}" sheet (it has: ${names})`);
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
  for (const otherTitle of otherTitles) {
    if (cellValue(sheet, 4, 1) === otherTitle) {
      throw new Error(`${book.kind}: the workbook carries another book's title (${otherTitle})`);
    }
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
    log('Building production bundles…');
    const build = spawnSync('npm', ['run', 'build'], { stdio: 'inherit', shell: true });
    if (build.status !== 0) throw new Error('npm run build failed');
  }

  const baseUrl = BASE_URL_ARG ? BASE_URL_ARG.replace(/\/$/, '') : await startProductionServer();
  const session = await login(baseUrl);
  log(`\nIRD register exports — ${baseUrl}`);
  log(`Account: ${EMAIL}\n`);

  const client = await launchBrowser();
  cdp = client;
  await client.send('Page.enable');
  await client.send('Runtime.enable');

  downloadRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'ird-downloads-'));
  await client.send('Browser.setDownloadBehavior', {
    behavior: 'allow',
    downloadPath: downloadRoot,
    eventsEnabled: true,
  });

  // First navigation only establishes the origin; then the session is written
  // exactly as a real sign-in writes it (same keys as check_boot_timing.mjs).
  await client.send('Page.navigate', { url: baseUrl });
  await waitForEvaluation('document.readyState === "complete"', 30000, 'the first page load');
  await evaluate(`(() => {
    localStorage.removeItem('inventory_session_logged_out');
    localStorage.setItem('inventory_auth_user', ${JSON.stringify(JSON.stringify(session.user))});
    localStorage.setItem('inventory_root_user', ${JSON.stringify(JSON.stringify(session.user))});
    localStorage.setItem('inventory_auth_token', ${JSON.stringify(session.token)});
    return true;
  })()`);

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
    await waitForEvaluation('document.readyState === "complete"', 30000, `${book.route} to load`);
    const button = await waitForEvaluation(
      findButtonSource(book.button),
      30000,
      `the "${book.button}" button on ${book.route}`
    );
    if (button.disabled) throw new Error(`${book.kind}: the "${book.button}" button is disabled`);

    const clicked = await evaluate(clickButtonSource(book.button));
    if (clicked !== 'clicked') throw new Error(`${book.kind}: could not click "${book.button}" (${clicked})`);

    const { file, bytes } = await waitForDownload(dir, DOWNLOAD_TIMEOUT_MS);
    const result = await assertWorkbook(book, file, bytes);
    log(
      `✔ ${book.kind} downloaded ${path.basename(file)} (${bytes.length} bytes) — ` +
        `"${result.title}", ${result.rows} row(s) plus Grand Total In RS`
    );
    results.push(`${book.kind}: ${path.basename(file)}, ${bytes.length} bytes, ${result.rows} row(s)`);
  }

  log('\n✔ IRD register exports OK — both books downloaded from a real click and parsed with exceljs.');
  const summaryFile = process.env.GITHUB_STEP_SUMMARY;
  if (summaryFile) {
    try {
      fs.appendFileSync(summaryFile, `\n### IRD register exports\n\n${results.map((line) => `- ${line}`).join('\n')}\n`);
    } catch {
      // Reporting only.
    }
  }
}

main()
  .catch((err) => fail(String((err as Error)?.message || err)))
  .finally(async () => {
    cleanup();
    setTimeout(() => process.exit(process.exitCode || 0), 300);
  });
