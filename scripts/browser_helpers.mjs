/**
 * Shared headless-browser helpers for the real-browser smoke test and the axe
 * accessibility audit (2026-12-24).
 *
 * Uses playwright-core against the system Google Chrome in WSL, so the repo
 * carries no downloaded browser binary. Override with CHROME_PATH.
 */
import fs from 'node:fs';
import { chromium } from 'playwright-core';

export const DEFAULT_BASE_URL = process.env.SMOKE_BASE_URL || 'http://127.0.0.1:3000';
export const DEFAULT_EMAIL = process.env.SMOKE_EMAIL || 'superadmin@example.com';
export const DEFAULT_PASSWORD = process.env.SMOKE_PASSWORD || 'Demo@123';

export function resolveChromePath() {
  const configured = process.env.CHROME_PATH;
  const candidates = [
    configured,
    '/usr/bin/google-chrome',
    '/usr/bin/google-chrome-stable',
    '/usr/bin/chromium',
    '/usr/bin/chromium-browser',
  ].filter(Boolean);
  for (const candidate of candidates) {
    if (fs.existsSync(candidate)) return candidate;
  }
  throw new Error(
    `No Chrome binary found. Set CHROME_PATH. Looked at: ${candidates.join(', ')}`
  );
}

export async function launchBrowser() {
  return chromium.launch({
    headless: true,
    executablePath: resolveChromePath(),
    args: ['--no-sandbox', '--disable-dev-shm-usage'],
  });
}

/** Collect page errors and console errors (bundle/runtime problems). */
export function attachErrorCapture(page) {
  const errors = [];
  page.on('pageerror', (err) => {
    errors.push(`pageerror: ${err.message}`);
  });
  page.on('console', (msg) => {
    if (msg.type() !== 'error') return;
    const text = msg.text();
    if (/favicon\.ico|Download the React DevTools/.test(text)) return;
    errors.push(`console: ${text}`);
  });
  return errors;
}

/** Sign in through the real login form and wait for the authenticated shell. */
export async function signIn(page, baseUrl = DEFAULT_BASE_URL, email = DEFAULT_EMAIL, password = DEFAULT_PASSWORD) {
  await page.goto(`${baseUrl}/`, { waitUntil: 'domcontentloaded' });
  await page.waitForSelector('#login-email', { timeout: 30000 });
  await page.fill('#login-email', email);
  await page.fill('#login-password', password);
  await page.click('button[type="submit"]');
  await page.waitForFunction(() => Boolean(localStorage.getItem('inventory_auth_token')), null, { timeout: 30000 });
  await page.waitForSelector('aside', { timeout: 30000 });
}

/** GET a JSON endpoint in the signed-in browser context. */
export async function apiGet(page, pathname) {
  return page.evaluate(
    async ({ p }) => {
      const token = localStorage.getItem('inventory_auth_token');
      const res = await fetch(p, {
        headers: { accept: 'application/json', ...(token ? { authorization: `Bearer ${token}` } : {}) },
      });
      let body = null;
      try {
        body = await res.json();
      } catch {
        body = null;
      }
      return { status: res.status, body };
    },
    { p: pathname }
  );
}
