/**
 * Shared headless-browser harness for the repo's browser gates.
 *
 * WHY THIS EXISTS
 * `check_boot_timing.mjs` and `check_ird_register_exports.ts` both have to do
 * the same five things before they can measure anything: find a browser, start
 * the production server (which refuses to boot without Redis), sign the demo
 * account in over the API, launch headless Chrome and speak the DevTools
 * Protocol to it. Copying that into each check meant two CDP clients, two
 * launch/retry loops and two sign-in paths to keep in step. This module holds
 * that half once; each check keeps only what it measures.
 *
 * No browser-automation dependency is installed: the CDP client below uses
 * Node's built-in WebSocket, so both gates stay runnable from a clean `npm ci`
 * and neither ships a bundled Chromium.
 *
 * WHAT IT PROVIDES
 *   - `BrowserCheck`: one object per gate. It owns the server child, the
 *     browser child, the temp profile, the CDP socket and the reporting, and
 *     tears all of them down in `shutdown()`.
 *   - `Cdp`: the minimal DevTools Protocol client (send / on / close).
 *   - `findBrowser`, `freePort`, `waitForHttp`, `stopChild`, `sleep`: the small
 *     process and network helpers both checks use.
 *   - The `bootTimingLaunchRetry` helpers, re-exported so a gate reports a
 *     launch flake the same way.
 *
 * The browser is found through BOOT_TRACE_BROWSER (a path), and the demo
 * account through BOOT_TRACE_EMAIL / BOOT_TRACE_PASSWORD. A production boot
 * needs PostgreSQL and Redis; the server logs "Shared state connected (Redis)"
 * and the harness fails the gate when that line is missing, so a ready HTTP
 * port is never mistaken for a complete boot.
 */
import { spawn, spawnSync } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import {
  BROWSER_LAUNCH_ATTEMPTS,
  describeLaunchOutcome,
  describeLaunchRetry,
  launchRetryAnnotation,
  retryBrowserLaunch,
} from './bootTimingLaunchRetry.mjs';

export {
  BROWSER_LAUNCH_ATTEMPTS,
  describeLaunchOutcome,
  describeLaunchRetry,
  launchRetryAnnotation,
};

export const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

/** Kill a child process. On Windows a browser needs its whole tree. */
export function stopChild(child, { tree = false } = {}) {
  if (!child || child.exitCode !== null) return;
  try {
    if (tree && process.platform === 'win32') {
      // PID-based tree kill, never a name pattern: the dev server on 3000 may
      // be a sibling of this check and must not be touched.
      spawnSync('taskkill', ['/PID', String(child.pid), '/T', '/F'], { stdio: 'ignore' });
    } else {
      child.kill('SIGKILL');
    }
  } catch {
    // Best effort.
  }
}

export async function freePort() {
  return new Promise((resolve, reject) => {
    const srv = net.createServer();
    srv.unref();
    srv.on('error', reject);
    srv.listen(0, '127.0.0.1', () => {
      const { port } = srv.address();
      srv.close(() => resolve(port));
    });
  });
}

export async function waitForHttp(url, timeoutMs) {
  const deadline = Date.now() + timeoutMs;
  let lastError = 'no response';
  while (Date.now() < deadline) {
    try {
      const res = await fetch(url, { signal: AbortSignal.timeout(2000) });
      if (res.ok) return res;
      lastError = `HTTP ${res.status}`;
    } catch (err) {
      lastError = err?.message || String(err);
    }
    await sleep(200);
  }
  throw new Error(`${url} did not become ready (${lastError})`);
}

// ---------------------------------------------------------------------------
// Browser discovery
// ---------------------------------------------------------------------------
export function findBrowser() {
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
  throw new Error(
    'No Chrome/Edge/Chromium found. Install one or set BOOT_TRACE_BROWSER to the executable path.'
  );
}

// ---------------------------------------------------------------------------
// Minimal CDP client (Node's built-in WebSocket, no dependency)
// ---------------------------------------------------------------------------
export class Cdp {
  constructor(ws) {
    this.ws = ws;
    this.nextId = 1;
    this.pending = new Map();
    this.listeners = new Map();
    ws.addEventListener('message', (event) => {
      let msg;
      try {
        msg = JSON.parse(event.data);
      } catch {
        return;
      }
      if (msg.id) {
        const pending = this.pending.get(msg.id);
        if (!pending) return;
        this.pending.delete(msg.id);
        if (msg.error) pending.reject(new Error(`${pending.method}: ${msg.error.message}`));
        else pending.resolve(msg.result);
        return;
      }
      for (const listener of this.listeners.get(msg.method) || []) listener(msg.params);
    });
  }

  static async connect(url) {
    const ws = new WebSocket(url);
    await new Promise((resolve, reject) => {
      ws.addEventListener('open', resolve, { once: true });
      ws.addEventListener('error', () => reject(new Error('CDP WebSocket failed to open')), {
        once: true,
      });
    });
    return new Cdp(ws);
  }

  send(method, params = {}) {
    const id = this.nextId++;
    return new Promise((resolve, reject) => {
      this.pending.set(id, { resolve, reject, method });
      this.ws.send(JSON.stringify({ id, method, params }));
    });
  }

  on(method, listener) {
    if (!this.listeners.has(method)) this.listeners.set(method, new Set());
    this.listeners.get(method).add(listener);
  }

  close() {
    try {
      this.ws.close();
    } catch {
      // Best effort.
    }
  }
}

// ---------------------------------------------------------------------------
// One gate: server, browser, session, reporting, cleanup
// ---------------------------------------------------------------------------
export class BrowserCheck {
  /**
   * @param {object} options
   * @param {string} options.title        Name in the `::error` annotation and the log heading.
   * @param {string} [options.profilePrefix] Temp profile prefix under the OS temp dir.
   * @param {string} [options.serverEnv]   NODE_ENV for the booted server (default production).
   * @param {boolean} [options.keepTemp]   Keep the profile and temp dirs (debugging).
   */
  constructor({ title, profilePrefix = 'browser-check-', serverEnv = 'production', keepTemp = false }) {
    this.title = title;
    this.profilePrefix = profilePrefix;
    this.serverEnv = serverEnv;
    this.keepTemp = keepTemp;
    this.root = process.cwd();

    this.cdp = null;
    this.baseUrl = null;
    this.browserChild = null;
    this.serverChild = null;
    this.serverLog = '';
    this.profileDir = null;
    this.tempDirs = [];
    this.browserLaunchAttempts = 0;
    this.cleanupCallbacks = [];
  }

  get isGithubActions() {
    return process.env.GITHUB_ACTIONS === 'true';
  }

  log(line = '') {
    console.log(line);
  }

  /** Append to the run summary when CI provides one; never fail a gate over it. */
  appendStepSummary(lines) {
    const summaryFile = process.env.GITHUB_STEP_SUMMARY;
    if (!summaryFile) return;
    try {
      fs.appendFileSync(summaryFile, `${lines.join('\n')}\n`);
    } catch {
      // A summary write is reporting, not a measurement — it cannot redden CI.
    }
  }

  /** GitHub only promotes a `::warning`/`::error` line to the run's annotations. */
  annotateProblem(message) {
    if (!this.isGithubActions) return;
    const escaped = String(message).replace(/%/g, '%25').replace(/\r?\n/g, '%0A');
    console.log(`::error title=${this.title}::${escaped}`);
  }

  fail(message) {
    this.annotateProblem(message);
    console.error(`\n✖ ${message}`);
    if (this.serverLog.trim()) {
      console.error('\nLast server output:\n' + this.serverLog.trim().split('\n').slice(-20).join('\n'));
    }
    process.exitCode = 1;
  }

  /** Run on shutdown, in order — e.g. put back a preference the run changed. */
  onCleanup(callback) {
    this.cleanupCallbacks.push(callback);
  }

  installSignalHandlers() {
    for (const [signal, code] of [
      ['SIGINT', 130],
      ['SIGTERM', 143],
    ]) {
      process.on(signal, () => {
        void this.shutdown().finally(() => process.exit(code));
      });
    }
  }

  // -------------------------------------------------------------------------
  // Production server
  // -------------------------------------------------------------------------
  assertBuildExists() {
    const entry = path.join(this.root, 'dist', 'index.html');
    const bundle = path.join(this.root, 'dist', 'server.cjs');
    if (!fs.existsSync(entry) || !fs.existsSync(bundle)) {
      throw new Error('dist/ is missing its production build — run `npm run build` first, or pass --build.');
    }
  }

  async startServer() {
    this.assertBuildExists();
    const port = await freePort();
    const secret = process.env.AUTH_TOKEN_SECRET || crypto.randomBytes(32).toString('hex');
    this.serverChild = spawn(process.execPath, [path.join(this.root, 'dist', 'server.cjs')], {
      env: {
        ...process.env,
        NODE_ENV: this.serverEnv,
        // The boot guard refuses a production start without Redis.
        REDIS_URL: process.env.REDIS_URL || 'redis://127.0.0.1:6379',
        PORT: String(port),
        AUTH_TOKEN_SECRET: secret,
      },
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    const collect = (chunk) => {
      this.serverLog += chunk.toString();
      if (this.serverLog.length > 20000) this.serverLog = this.serverLog.slice(-20000);
    };
    this.serverChild.stdout.on('data', collect);
    this.serverChild.stderr.on('data', collect);

    const baseUrl = `http://127.0.0.1:${port}`;
    await waitForHttp(`${baseUrl}/api/auth/setup-status`, 30000);
    // This server is a NODE_ENV=production boot with REDIS_URL supplied, so the
    // shared-state connection is a boot precondition — prove it happened in the
    // output instead of treating a ready HTTP port as proof of the whole boot.
    if (this.serverEnv === 'production') {
      const sharedStateLine = this.serverLog
        .split('\n')
        .find((line) => line.includes('Shared state connected (Redis)'));
      if (!sharedStateLine) {
        throw new Error(
          'the production server never logged "Shared state connected (Redis)" — it did not use the REDIS_URL this ' +
            'harness supplied.\n' +
            this.serverLog.trim().split('\n').slice(-20).join('\n')
        );
      }
      this.log(`production boot used shared state: ${sharedStateLine.trim()}`);
    }
    this.baseUrl = baseUrl;
    return baseUrl;
  }

  async login({ email, password } = {}) {
    const user = email || process.env.BOOT_TRACE_EMAIL || 'superadmin@example.com';
    const pass = password || process.env.BOOT_TRACE_PASSWORD || 'Demo@123';
    if (!this.baseUrl) throw new Error('startServer() must run before login()');
    let res;
    try {
      res = await fetch(`${this.baseUrl}/api/auth/login`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ email: user, password: pass }),
        signal: AbortSignal.timeout(10000),
      });
    } catch (err) {
      throw new Error(`login request failed: ${err?.message || err}`);
    }
    if (!res.ok) {
      throw new Error(
        `login failed with HTTP ${res.status}. Seed the demo data (npm run setup:pg -- --force --skip-backup-check) or set ` +
          `BOOT_TRACE_EMAIL / BOOT_TRACE_PASSWORD to a valid account.`
      );
    }
    const data = await res.json();
    if (!data?.token || !data?.user) throw new Error('login response had no token/user');
    this.email = user;
    return data;
  }

  // -------------------------------------------------------------------------
  // Browser
  // -------------------------------------------------------------------------
  /**
   * Drop one launch attempt: close its CDP socket, kill the browser and delete
   * the temp profile, so a retry cannot reuse a half-started instance.
   */
  resetBrowserProcess() {
    try {
      this.cdp?.close();
    } catch {
      // Best effort.
    }
    this.cdp = null;
    stopChild(this.browserChild, { tree: true });
    this.browserChild = null;
    if (this.profileDir) {
      try {
        fs.rmSync(this.profileDir, { recursive: true, force: true, maxRetries: 3, retryDelay: 200 });
      } catch {
        // Chrome may still hold a handle on Windows; the OS temp cleaner gets it.
      }
      this.profileDir = null;
    }
  }

  async launchBrowserOnce(executable) {
    this.profileDir = fs.mkdtempSync(path.join(os.tmpdir(), this.profilePrefix));
    const browserArgs = [
      '--headless=new',
      '--disable-gpu',
      '--no-first-run',
      '--no-default-browser-check',
      '--disable-extensions',
      '--disable-background-networking',
      '--disable-component-update',
      '--disable-sync',
      '--disable-default-apps',
      '--hide-scrollbars',
      '--mute-audio',
      '--window-size=1440,900',
      '--remote-debugging-port=0',
      `--user-data-dir=${this.profileDir}`,
      'about:blank',
    ];
    if (process.env.BOOT_TRACE_NO_SANDBOX === '1') browserArgs.unshift('--no-sandbox');
    this.browserChild = spawn(executable, browserArgs, { stdio: ['ignore', 'pipe', 'pipe'] });
    let browserLog = '';
    this.browserChild.stdout.on('data', (chunk) => (browserLog += chunk.toString()));
    this.browserChild.stderr.on('data', (chunk) => (browserLog += chunk.toString()));

    const portFile = path.join(this.profileDir, 'DevToolsActivePort');
    const deadline = Date.now() + 20000;
    while (!fs.existsSync(portFile)) {
      if (Date.now() > deadline) {
        throw new Error(`browser did not start (no DevToolsActivePort). Output:\n${browserLog.slice(-1500)}`);
      }
      if (this.browserChild.exitCode !== null) {
        throw new Error(
          `browser exited during startup (code ${this.browserChild.exitCode}):\n${browserLog.slice(-1500)}`
        );
      }
      await sleep(100);
    }
    await sleep(100);
    const [portLine] = fs.readFileSync(portFile, 'utf8').split('\n');
    const port = Number(portLine.trim());
    if (!port) throw new Error(`DevToolsActivePort had no port: ${portLine}`);

    // The browser endpoint must answer before /json/new is usable.
    await waitForHttp(`http://127.0.0.1:${port}/json/version`, 10000).catch(() => undefined);
    const res = await fetch(`http://127.0.0.1:${port}/json/new?about:blank`, { method: 'PUT' });
    if (!res.ok) throw new Error(`could not open a browser tab (HTTP ${res.status})`);
    const target = await res.json();
    if (!target?.webSocketDebuggerUrl) throw new Error('new tab had no webSocketDebuggerUrl');
    return Cdp.connect(target.webSocketDebuggerUrl);
  }

  /**
   * Try the browser up to BROWSER_LAUNCH_ATTEMPTS times. The runner refuses a
   * launch now and then without ever writing DevToolsActivePort; that is a
   * runner flake, not a regression in the page. Each failed attempt is torn
   * down before the next one starts, so a stale profile cannot poison the retry.
   */
  async launchBrowser() {
    const executable = findBrowser();
    this.browserLaunchAttempts = 0;
    this.cdp = await retryBrowserLaunch(
      async () => {
        this.browserLaunchAttempts += 1;
        const client = await this.launchBrowserOnce(executable);
        this.cdp = client;
        return client;
      },
      {
        onRetry: (attempt, attempts, err) => {
          this.resetBrowserProcess();
          this.log(`⚠ ${describeLaunchRetry(attempt, attempts, err)}`);
          if (this.isGithubActions) this.log(launchRetryAnnotation(attempt, attempts, err));
        },
      }
    );
    return this.cdp;
  }

  /** One line naming the launch outcome, for the log and the step summary. */
  launchOutcome() {
    return describeLaunchOutcome(this.browserLaunchAttempts);
  }

  // -------------------------------------------------------------------------
  // Page driving
  // -------------------------------------------------------------------------
  async evaluate(expression) {
    if (!this.cdp) throw new Error('launchBrowser() must run before evaluate()');
    const result = await this.cdp.send('Runtime.evaluate', {
      expression,
      returnByValue: true,
      awaitPromise: true,
    });
    if (result.exceptionDetails) {
      throw new Error(`page exception: ${result.exceptionDetails.text}`);
    }
    return result.result?.value;
  }

  async waitForEvaluation(expression, timeoutMs, description) {
    const deadline = Date.now() + timeoutMs;
    while (Date.now() < deadline) {
      try {
        const value = await this.evaluate(expression);
        if (value) return value;
      } catch {
        // The execution context is replaced during navigation; retry.
      }
      await sleep(100);
    }
    throw new Error(`timed out waiting for ${description}`);
  }

  /**
   * Enter the app at its root once, then write the session exactly as a real
   * sign-in writes it. The first load establishes the origin (a localStorage
   * write needs one), and the measured navigation is a later, real page load.
   */
  async seedSession(session, { activeTab } = {}) {
    if (!this.baseUrl) throw new Error('startServer() must run before seedSession()');
    await this.cdp.send('Page.navigate', { url: this.baseUrl });
    await this.waitForEvaluation('document.readyState === "complete"', 30000, 'the first page load');
    const user = JSON.stringify(JSON.stringify(session.user));
    const statements = [
      `localStorage.removeItem('inventory_session_logged_out');`,
      `localStorage.setItem('inventory_auth_user', ${user});`,
      `localStorage.setItem('inventory_root_user', ${user});`,
      `localStorage.setItem('inventory_auth_token', ${JSON.stringify(session.token)});`,
    ];
    if (activeTab) statements.push(`localStorage.setItem('inventory_active_tab', ${JSON.stringify(activeTab)});`);
    await this.evaluate(`(() => {\n    ${statements.join('\n    ')}\n    return true;\n  })()`);
  }

  /** A temp folder this check owns; removed on shutdown unless keepTemp. */
  tempDir(prefix) {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
    this.tempDirs.push(dir);
    return dir;
  }

  async shutdown() {
    for (const callback of this.cleanupCallbacks.splice(0)) {
      try {
        await callback();
      } catch {
        // A dev tool must not fail on best-effort cleanup.
      }
    }
    this.resetBrowserProcess();
    if (this.serverChild) {
      try {
        this.serverChild.kill('SIGTERM');
      } catch {
        // Best effort.
      }
      this.serverChild = null;
    }
    if (!this.keepTemp) {
      for (const dir of this.tempDirs.splice(0)) {
        try {
          fs.rmSync(dir, { recursive: true, force: true, maxRetries: 3, retryDelay: 200 });
        } catch {
          // The OS temp cleaner gets anything still locked.
        }
      }
    }
  }
}
