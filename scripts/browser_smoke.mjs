#!/usr/bin/env node
/**
 * Real-browser smoke test — one critical flow in headless Chrome.
 *
 * Flow: login → open Create Sales Invoice → pick a customer and a stocked
 * serialized product → Post Invoice → Confirm → verify the stock row dropped by
 * one and a new SALES_INVOICE journal was posted (read back through the app's
 * own API from the browser session). Rendered layout, focus, scrolling and
 * bundle errors only show in a real browser, which jsdom tests cannot cover.
 *
 * By default the run is isolated: the script creates a throwaway PostgreSQL
 * database, applies the schema, seeds the demo data, starts a temporary server
 * on a free port, runs the flow, then stops the server and drops the database.
 * The development database is not touched.
 *
 *   npm run smoke:browser
 *
 * Env: SMOKE_BASE_URL (optional: run against an already-running server instead
 * of an isolated one; the created invoice is cancelled afterwards to restore
 * stock and serial state), SMOKE_EMAIL, SMOKE_PASSWORD, CHROME_PATH.
 * Exit 0 pass, 1 failure.
 */
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import net from 'node:net';
import { spawn, spawnSync } from 'node:child_process';
import { fileURLToPath, pathToFileURL } from 'node:url';
import dotenv from 'dotenv';
import pg from 'pg';
import { withDatabase } from './dbTarget.mjs';
import {
  DEFAULT_EMAIL,
  DEFAULT_PASSWORD,
  attachErrorCapture,
  apiGet,
  launchBrowser,
  signIn,
} from './browser_helpers.mjs';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
dotenv.config({ path: path.join(ROOT, '.env'), quiet: true });

const EXPLICIT_BASE_URL = (process.env.SMOKE_BASE_URL || '').trim().replace(/\/+$/, '');
const EMAIL = process.env.SMOKE_EMAIL || DEFAULT_EMAIL;
const PASSWORD = process.env.SMOKE_PASSWORD || DEFAULT_PASSWORD;

/** Serial-tracked stock items, each with an IN_STOCK unit at the branch. */
const PRODUCT_CANDIDATES = [
  { id: 'prd-onu-100', sku: 'ONU-100' },
  { id: 'prd-onu-200', sku: 'ONU-200' },
  { id: 'prd-onu-300', sku: 'ONU-300' },
  { id: 'prd-rtr-100', sku: 'RTR-100' },
  { id: 'prd-rtr-200', sku: 'RTR-200' },
  { id: 'prd-swt-008', sku: 'SWT-008' },
];

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

async function journalRows(page) {
  const day = 86_400_000;
  const from = new Date(Date.now() - day).toISOString().slice(0, 10);
  const to = new Date(Date.now() + day).toISOString().slice(0, 10);
  const res = await apiGet(page, `/api/accounting/journals?sourceType=SALES_INVOICE&from=${from}&to=${to}&limit=25`);
  if (res.status !== 200) {
    throw new Error(`GET /api/accounting/journals returned ${res.status}: ${JSON.stringify(res.body)}`);
  }
  const data = Array.isArray(res.body?.data) ? res.body.data : Array.isArray(res.body?.items) ? res.body.items : [];
  return data;
}

async function postJson(page, pathname, body) {
  return page.evaluate(
    async ({ p, b }) => {
      const token = localStorage.getItem('inventory_auth_token');
      const res = await fetch(p, {
        method: 'POST',
        headers: {
          accept: 'application/json',
          'content-type': 'application/json',
          ...(token ? { authorization: `Bearer ${token}` } : {}),
        },
        body: JSON.stringify(b),
      });
      let json = null;
      try {
        json = await res.json();
      } catch {
        json = null;
      }
      return { status: res.status, body: json };
    },
    { p: pathname, b: body }
  );
}

function runTsx(args, env, label) {
  const result = spawnSync(process.execPath, ['--import', 'tsx', ...args], {
    cwd: ROOT,
    env,
    encoding: 'utf8',
    windowsHide: true,
    maxBuffer: 32 * 1024 * 1024,
  });
  if (result.error) throw result.error;
  if (result.status !== 0) {
    const tail = `${result.stdout || ''}\n${result.stderr || ''}`.trim().slice(-4000);
    throw new Error(`${label} failed (exit ${result.status}):\n${tail}`);
  }
  return result;
}

function buildClient() {
  const viteBin = path.join(ROOT, 'node_modules', 'vite', 'bin', 'vite.js');
  const result = spawnSync(process.execPath, [viteBin, 'build'], {
    cwd: ROOT,
    env: process.env,
    encoding: 'utf8',
    windowsHide: true,
    maxBuffer: 32 * 1024 * 1024,
  });
  if (result.error) throw result.error;
  if (result.status !== 0) {
    const tail = `${result.stdout || ''}\n${result.stderr || ''}`.trim().slice(-4000);
    throw new Error(`client build failed (exit ${result.status}):\n${tail}`);
  }
}

function getFreePort() {
  return new Promise((resolve, reject) => {
    const probe = net.createServer();
    probe.unref();
    probe.once('error', reject);
    probe.listen(0, '127.0.0.1', () => {
      const address = probe.address();
      const port = typeof address === 'object' && address ? address.port : 0;
      probe.close((err) => (err ? reject(err) : resolve(port)));
    });
  });
}

async function stopChild(child) {
  if (!child || child.exitCode !== null) return;
  await new Promise((resolve) => {
    let done = false;
    const finish = () => {
      if (done) return;
      done = true;
      resolve();
    };
    child.once('exit', finish);
    try {
      child.kill('SIGTERM');
    } catch {
      finish();
    }
    setTimeout(() => {
      if (done) return;
      try {
        child.kill('SIGKILL');
      } catch {
        /* already gone */
      }
      finish();
    }, 5000).unref?.();
  });
}

async function dropDatabase(adminBaseUrl, dbName) {
  const admin = new pg.Client({ connectionString: withDatabase(adminBaseUrl, 'postgres') });
  await admin.connect();
  try {
    await admin.query(`DROP DATABASE IF EXISTS "${dbName}" WITH (FORCE)`);
  } finally {
    await admin.end().catch(() => undefined);
  }
}

async function waitForHealth(baseUrl, child, getOutput) {
  const deadline = Date.now() + 120_000;
  while (Date.now() < deadline) {
    if (child.exitCode !== null) {
      throw new Error(`temporary server exited with code ${child.exitCode} before health:\n${getOutput()}`);
    }
    try {
      const res = await fetch(`${baseUrl}/api/health`);
      if (res.ok) return;
    } catch {
      /* not listening yet */
    }
    await sleep(500);
  }
  throw new Error(`temporary server did not become healthy within 120s:\n${getOutput()}`);
}

async function startIsolatedApp() {
  const adminBaseUrl = (
    process.env.DATABASE_URL || 'postgres://inventory_user:securepassword@127.0.0.1:5432/inventory_db'
  ).trim();
  const dbName = `inventory_smoke_${process.pid}_${Date.now().toString(36)}`.toLowerCase();
  const dbUrl = withDatabase(adminBaseUrl, dbName);
  const admin = new pg.Client({ connectionString: withDatabase(adminBaseUrl, 'postgres') });
  await admin.connect();
  try {
    await admin.query(`CREATE DATABASE "${dbName}"`);
  } finally {
    await admin.end().catch(() => undefined);
  }

  let server = null;
  let output = '';
  const stop = async () => {
    await stopChild(server);
    await dropDatabase(adminBaseUrl, dbName);
  };

  try {
    const schemaSql = fs.readFileSync(path.join(ROOT, 'scripts', 'schema.sql'), 'utf8');
    const client = new pg.Client({ connectionString: dbUrl });
    await client.connect();
    try {
      await client.query(schemaSql);
    } finally {
      await client.end().catch(() => undefined);
    }

    const seedEnv = {
      ...process.env,
      NODE_ENV: 'development',
      DATABASE_URL: dbUrl,
      DATABASE_WRITE_URL: dbUrl,
      POSTGRES_DB: dbName,
    };
    runTsx([path.join('scripts', 'seedBsCalendar.ts')], seedEnv, 'BS calendar seed');
    runTsx(
      [path.join('scripts', 'seed_verification_data.ts'), '--skip-schema', '--skip-verify', '--keep-data'],
      seedEnv,
      'demo data seed'
    );

    buildClient();
    const port = await getFreePort();
    const baseUrl = `http://127.0.0.1:${port}`;
    const serverEnv = {
      ...process.env,
      NODE_ENV: 'production',
      PORT: String(port),
      DATABASE_URL: dbUrl,
      DATABASE_WRITE_URL: dbUrl,
      POSTGRES_DB: dbName,
      AUTH_TOKEN_SECRET:
        process.env.AUTH_TOKEN_SECRET || 'browser-smoke-local-secret-0123456789abcdef',
      REDIS_URL: process.env.REDIS_URL || 'redis://127.0.0.1:6379',
      PG_WARM_POOL: '0',
    };
    server = spawn(process.execPath, ['--import', 'tsx', path.join(ROOT, 'server', 'index.ts')], {
      cwd: ROOT,
      env: serverEnv,
      stdio: ['ignore', 'pipe', 'pipe'],
      windowsHide: true,
    });
    const append = (chunk) => {
      output = `${output}${chunk.toString()}`.slice(-12_000);
    };
    server.stdout.on('data', append);
    server.stderr.on('data', append);
    await waitForHealth(baseUrl, server, () => output);
    return { baseUrl, dbName, stop };
  } catch (err) {
    await stop().catch((cleanupErr) => {
      console.error(`browser smoke: isolated cleanup failed: ${cleanupErr?.message || cleanupErr}`);
    });
    throw err;
  }
}

export async function runSmoke() {
  const isolated = EXPLICIT_BASE_URL ? null : await startIsolatedApp();
  const baseUrl = EXPLICIT_BASE_URL || isolated.baseUrl;
  let browser = null;
  let page = null;
  let createdInvoice = null;
  let failure = null;
  let summary = null;

  try {
    browser = await launchBrowser();
    const context = await browser.newContext({ viewport: { width: 1440, height: 1000 } });
    page = await context.newPage();
    const errors = attachErrorCapture(page);

    await signIn(page, baseUrl, EMAIL, PASSWORD);

    await page.goto(`${baseUrl}/sales/invoices/new`, { waitUntil: 'domcontentloaded' });
    await page.waitForSelector('#sale-product-search-input', { timeout: 30000 });
    await page.waitForFunction(() => document.body.innerText.includes('Create Sales Invoice'), null, { timeout: 30000 });

    const branchId = await page.evaluate(() => {
      const label = [...document.querySelectorAll('label')].find((el) => (el.textContent || '').trim() === 'Branch *');
      return label?.parentElement?.querySelector('select')?.value || '';
    });
    if (!branchId) throw new Error('Could not read the selected branch from the Create Sales Invoice form.');

    const stockBeforeRes = await apiGet(page, `/api/stock?branchId=${encodeURIComponent(branchId)}`);
    if (stockBeforeRes.status !== 200) {
      throw new Error(`GET /api/stock returned ${stockBeforeRes.status}: ${JSON.stringify(stockBeforeRes.body)}`);
    }
    const stockRows = Array.isArray(stockBeforeRes.body) ? stockBeforeRes.body : [];
    const serialRes = await apiGet(page, `/api/serial-log?branchId=${encodeURIComponent(branchId)}&status=IN_STOCK`);
    if (serialRes.status !== 200) {
      throw new Error(`GET /api/serial-log returned ${serialRes.status}: ${JSON.stringify(serialRes.body)}`);
    }
    const serialRows = Array.isArray(serialRes.body)
      ? serialRes.body
      : Array.isArray(serialRes.body?.items)
        ? serialRes.body.items
        : Array.isArray(serialRes.body?.data)
          ? serialRes.body.data
          : [];
    const chosen = PRODUCT_CANDIDATES.map((candidate) => {
      const row = stockRows.find((r) => r.productId === candidate.id || r.productId === candidate.sku);
      const serial = serialRows.find((s) => String(s.productId) === candidate.id && String(s.status || '').toUpperCase() === 'IN_STOCK' && String(s.branchId || branchId) === branchId);
      return row && Number(row.quantityOnHand) > 0 && serial ? { ...candidate, row, serial, before: Number(row.quantityOnHand) } : null;
    }).find(Boolean);
    if (!chosen) {
      throw new Error(`No candidate serialised product has stock and an IN_STOCK serial at branch ${branchId}. Stock rows: ${stockRows.length}, serial rows: ${serialRows.length}`);
    }

    const journalsBefore = await journalRows(page);
    const journalIdsBefore = new Set(journalsBefore.map((j) => j.id));

    const customerBox = page.getByRole('combobox', { name: 'Sell to customer' });
    await customerBox.click();
    await customerBox.fill('CUS-KTM');
    await page.waitForSelector('[role="listbox"] [role="option"]', { timeout: 15000 });
    const customerOption = page.locator('[role="listbox"] [role="option"]').first();
    const customerText = (await customerOption.innerText()).trim();
    await customerOption.click();

    await page.fill('#sale-product-search-input', chosen.sku);
    await page.press('#sale-product-search-input', 'Enter');
    await page.waitForFunction(
      (sku) => {
        const selects = [...document.querySelectorAll('table select')];
        return selects.some((select) => [...select.options].some((option) => option.selected && option.textContent.includes(sku)));
      },
      chosen.sku,
      { timeout: 15000 }
    );

    const serialInput = page.locator('input[id^="sale-serial-device-"]').first();
    await serialInput.waitFor({ state: 'visible', timeout: 15000 });
    const serialInputId = await serialInput.getAttribute('id');
    await serialInput.fill(String(chosen.serial.deviceSerial));
    await serialInput.press('Enter');
    await page.waitForFunction(
      ({ id, serial }) => {
        const input = document.getElementById(id);
        return Boolean(input && input.value.trim().toUpperCase() === String(serial).trim().toUpperCase());
      },
      { id: serialInputId, serial: chosen.serial.deviceSerial },
      { timeout: 15000 }
    );
    await page.waitForTimeout(800);

    const createResponse = page.waitForResponse(
      (response) => {
        try {
          return new URL(response.url()).pathname === '/api/sales-invoices' && response.request().method() === 'POST';
        } catch {
          return false;
        }
      },
      { timeout: 30000 }
    );
    await page.getByRole('button', { name: /Post Invoice/i }).click();
    await page.getByRole('button', { name: /^Confirm$/i }).click();
    const response = await createResponse;
    const invoice = await response.json().catch(() => null);
    if (!response.ok()) {
      throw new Error(`POST /api/sales-invoices returned ${response.status()}: ${JSON.stringify(invoice)}`);
    }
    if (!invoice?.invoiceNumber) throw new Error('Sales invoice response has no invoiceNumber.');
    createdInvoice = invoice;

    let stockAfter = null;
    for (let attempt = 0; attempt < 20; attempt += 1) {
      const afterRes = await apiGet(page, `/api/stock?branchId=${encodeURIComponent(branchId)}`);
      if (afterRes.status === 200 && Array.isArray(afterRes.body)) {
        const row = afterRes.body.find((r) => r.productId === chosen.id || r.productId === chosen.sku);
        stockAfter = row ? Number(row.quantityOnHand) : null;
        if (stockAfter === chosen.before - 1) break;
      }
      await sleep(500);
    }
    if (stockAfter !== chosen.before - 1) {
      throw new Error(`Stock did not drop by one for ${chosen.sku}: before ${chosen.before}, after ${stockAfter}.`);
    }

    let journal = null;
    for (let attempt = 0; attempt < 20; attempt += 1) {
      const after = await journalRows(page);
      journal = after.find((j) => !journalIdsBefore.has(j.id) && j.sourceType === 'SALES_INVOICE');
      if (journal) break;
      await sleep(500);
    }
    if (!journal) throw new Error(`No new SALES_INVOICE journal appeared after posting ${invoice.invoiceNumber}.`);
    if (!(Number(journal.totalDebit) > 0) || Math.abs(Number(journal.totalDebit) - Number(journal.totalCredit)) > 0.01) {
      throw new Error(`Sales journal ${journal.journalNo} is not balanced: debit ${journal.totalDebit}, credit ${journal.totalCredit}.`);
    }

    // The app leaves the form for the register, where the new invoice is listed.
    await page.waitForFunction(
      (invNo) => document.body.innerText.includes(invNo),
      invoice.invoiceNumber,
      { timeout: 15000 }
    ).catch(() => undefined);

    if (errors.length > 0) {
      throw new Error(`Browser reported runtime errors:\n${errors.join('\n')}`);
    }

    summary = {
      ok: true,
      isolated: Boolean(isolated),
      database: isolated?.dbName || null,
      baseUrl,
      invoiceNumber: invoice.invoiceNumber,
      customer: customerText,
      product: { sku: chosen.sku, productId: chosen.id },
      deviceSerial: chosen.serial.deviceSerial,
      branchId,
      stockBefore: chosen.before,
      stockAfter,
      journal: {
        id: journal.id,
        journalNo: journal.journalNo,
        sourceType: journal.sourceType,
        totalDebit: Number(journal.totalDebit),
        totalCredit: Number(journal.totalCredit),
      },
    };
  } catch (err) {
    failure = err;
    try {
      if (browser?.contexts()[0]?.pages()[0]) {
        const screenshot = path.join(os.tmpdir(), 'isp-browser-smoke-failure.png');
        await browser.contexts()[0].pages()[0].screenshot({ path: screenshot, fullPage: true });
        console.error(`Smoke failure screenshot: ${screenshot}`);
      }
    } catch {
      /* screenshot is best effort */
    }
  } finally {
    if (EXPLICIT_BASE_URL && page && createdInvoice?.id) {
      try {
        const cancel = await postJson(page, `/api/sales-invoices/${encodeURIComponent(createdInvoice.id)}/cancel`, {
          reason: 'Browser smoke cleanup',
        });
        if (cancel.status !== 200) {
          console.error(
            `browser smoke: could not cancel ${createdInvoice.invoiceNumber} (status ${cancel.status}): ${JSON.stringify(cancel.body)}`
          );
        }
      } catch (err) {
        console.error(`browser smoke: cleanup cancel failed: ${err?.message || err}`);
      }
    }
    if (browser) await browser.close().catch(() => undefined);
    if (isolated) {
      try {
        await isolated.stop();
      } catch (err) {
        if (!failure) failure = err;
        else console.error(`browser smoke: isolated cleanup failed: ${err?.message || err}`);
      }
    }
  }

  if (failure) throw failure;
  return summary;
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  runSmoke()
    .then((summary) => {
      console.log(JSON.stringify(summary, null, 2));
    })
    .catch((err) => {
      console.error(`browser smoke: ${err?.stack || err}`);
      process.exit(1);
    });
}
