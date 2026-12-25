#!/usr/bin/env node
/**
 * Automated accessibility audit (axe-core) for the ten busiest screens.
 *
 * Runs in real headless Chrome via playwright-core, signs in, visits each
 * screen, injects axe-core from node_modules and runs the WCAG 2.0 A/AA +
 * 2.1 A/AA rules. It also checks a 720px-wide viewport (the layout equivalent
 * of 200% zoom on a 1440px desktop) for horizontal overflow. Keyboard, screen
 * reader, Firefox/Safari, touch and print checks are in
 * docs/accessibility-checklist.md and still need a person.
 *
 *   npm run check:accessibility
 *   npm run check:accessibility -- --out docs/accessibility-audit-2026-12-24.md
 *
 * Exit 0 when no serious/critical axe violations are found, 1 otherwise.
 */
import fs from 'node:fs';
import path from 'node:path';
import { createRequire } from 'node:module';
import { pathToFileURL } from 'node:url';
import {
  DEFAULT_BASE_URL,
  DEFAULT_EMAIL,
  DEFAULT_PASSWORD,
  attachErrorCapture,
  launchBrowser,
  signIn,
} from './browser_helpers.mjs';

const require = createRequire(import.meta.url);
const AXE_SOURCE = fs.readFileSync(require.resolve('axe-core/axe.min.js'), 'utf8');

/** The ten busiest daily screens (order matches docs/accessibility-checklist.md). */
export const SCREENS = [
  { id: 'dashboard', name: 'Inventory Dashboard', path: '/dashboard' },
  { id: 'create-sale', name: 'Create Sales Invoice', path: '/sales/invoices/new' },
  { id: 'sales-list', name: 'Sales Invoices Register', path: '/sales/invoices' },
  { id: 'create-purchase', name: 'Create Purchase Bill', path: '/purchasing/invoices/new' },
  { id: 'purchase-list', name: 'Purchase Bills Register', path: '/purchasing/invoices' },
  { id: 'all-stock', name: 'All Available Stock', path: '/inventory/stock' },
  { id: 'journal-entry', name: 'Journal Entry', path: '/finance/accounting/journal-entry' },
  { id: 'trial-balance', name: 'Trial Balance', path: '/finance/accounting' },
  { id: 'customer-ledger', name: 'Customer Ledger & Receivables', path: '/finance/ledger/customers' },
  { id: 'field-work-orders', name: 'Field Work Orders', path: '/service/work-orders' },
];

function parseArgs(argv) {
  const args = { out: null };
  for (let i = 0; i < argv.length; i += 1) {
    if (argv[i] === '--out') args.out = argv[++i] || null;
    else if (argv[i] === '--base-url') args.baseUrl = argv[++i] || DEFAULT_BASE_URL;
  }
  return args;
}

async function runAxe(page) {
  await page.evaluate(AXE_SOURCE);
  return page.evaluate(async () => {
    const result = await window.axe.run(document, {
      runOnly: { type: 'tag', values: ['wcag2a', 'wcag2aa', 'wcag21a', 'wcag21aa'] },
      resultTypes: ['violations'],
    });
    return result.violations.map((violation) => ({
      id: violation.id,
      impact: violation.impact,
      help: violation.help,
      description: violation.description,
      helpUrl: violation.helpUrl,
      nodes: violation.nodes.slice(0, 8).map((node) => ({
        target: node.target,
        failureSummary: (node.failureSummary || '').split('\n').slice(0, 4).join(' '),
      })),
      nodeCount: violation.nodes.length,
    }));
  });
}

export async function runAudit(options = {}) {
  const baseUrl = (options.baseUrl || DEFAULT_BASE_URL).replace(/\/+$/, '');
  const browser = await launchBrowser();
  const consoleErrors = [];
  try {
    const context = await browser.newContext({ viewport: { width: 1440, height: 1000 } });
    const page = await context.newPage();
    consoleErrors.push(...attachErrorCapture(page));
    await signIn(page, baseUrl, DEFAULT_EMAIL, DEFAULT_PASSWORD);

    const screens = [];
    for (const screen of SCREENS) {
      await page.setViewportSize({ width: 1440, height: 1000 });
      await page.goto(`${baseUrl}${screen.path}`, { waitUntil: 'domcontentloaded' });
      await page.waitForTimeout(1200);
      await page.waitForFunction(() => !document.body.innerText.includes('Sign In to System'), null, { timeout: 15000 }).catch(() => undefined);
      const title = await page.title();
      const violations = await runAxe(page);
      await page.setViewportSize({ width: 720, height: 1000 });
      await page.waitForTimeout(400);
      const zoomOverflow = await page.evaluate(() => {
        const doc = document.documentElement;
        const overflows = doc.scrollWidth > window.innerWidth + 1;
        const offenders = [];
        if (overflows) {
          for (const el of document.querySelectorAll('body *')) {
            const rect = el.getBoundingClientRect();
            if (rect.right > window.innerWidth + 2 && rect.width > 40 && rect.height > 10) {
              const cls = typeof el.className === 'string' ? el.className.slice(0, 80) : '';
              offenders.push(`${el.tagName.toLowerCase()}${cls ? `.${cls.split(/\s+/).slice(0, 2).join('.')}` : ''} right=${Math.round(rect.right)}`);
              if (offenders.length >= 5) break;
            }
          }
        }
        return { overflows, viewportWidth: window.innerWidth, scrollWidth: doc.scrollWidth, offenders };
      });
      await page.setViewportSize({ width: 1440, height: 1000 });
      screens.push({
        ...screen,
        title,
        url: page.url(),
        violations,
        seriousCount: violations.filter((v) => v.impact === 'serious').length,
        criticalCount: violations.filter((v) => v.impact === 'critical').length,
        zoomOverflow,
      });
      console.log(
        `${screen.name}: ${violations.length} axe violation type(s), ` +
          `${violations.filter((v) => v.impact === 'serious' || v.impact === 'critical').length} serious/critical, ` +
          `200%-zoom overflow: ${zoomOverflow.overflows ? 'YES' : 'no'}`
      );
    }

    const seriousTotal = screens.reduce((sum, s) => sum + s.seriousCount + s.criticalCount, 0);
    return {
      checkedAt: new Date().toISOString(),
      baseUrl,
      tags: ['wcag2a', 'wcag2aa', 'wcag21a', 'wcag21aa'],
      screens,
      seriousCriticalTotal: seriousTotal,
      consoleErrors,
      pass: seriousTotal === 0 && screens.every((s) => !s.zoomOverflow.overflows) && consoleErrors.length === 0,
    };
  } finally {
    await browser.close();
  }
}

function toMarkdown(report) {
  const lines = [];
  lines.push('# Accessibility audit — ten busiest screens (automated axe run)');
  lines.push('');
  lines.push(`Checked at: ${report.checkedAt}`);
  lines.push('');
  lines.push('Tool: `npm run check:accessibility` — axe-core in headless Google Chrome via playwright-core.');
  lines.push('');
  lines.push('Rules: WCAG 2.0 A/AA and WCAG 2.1 A/AA (`wcag2a`, `wcag2aa`, `wcag21a`, `wcag21aa`), including colour contrast.');
  lines.push('');
  lines.push('Zoom surrogate: 720px viewport (layout equivalent of 200% zoom on a 1440px desktop) checks horizontal overflow.');
  lines.push('');
  lines.push('| Screen | Path | Axe violations | Serious/critical | 200% zoom overflow |');
  lines.push('| --- | --- | ---: | ---: | --- |');
  for (const screen of report.screens) {
    lines.push(
      `| ${screen.name} | \`${screen.path}\` | ${screen.violations.length} | ${screen.seriousCount + screen.criticalCount} | ${screen.zoomOverflow.overflows ? 'YES' : 'no'} |`
    );
  }
  lines.push('');
  lines.push(`Serious/critical total: **${report.seriousCriticalTotal}**. Console errors: **${report.consoleErrors.length}**.`);
  lines.push('');
  lines.push('## Findings');
  lines.push('');
  let any = false;
  for (const screen of report.screens) {
    if (screen.violations.length === 0 && !screen.zoomOverflow.overflows) continue;
    any = true;
    lines.push(`### ${screen.name} (\`${screen.path}\`)`);
    if (screen.zoomOverflow.overflows) {
      lines.push('');
      lines.push(`- 200% zoom overflow at ${screen.zoomOverflow.viewportWidth}px: scrollWidth ${screen.zoomOverflow.scrollWidth}px; offenders: ${screen.zoomOverflow.offenders.join('; ') || 'n/a'}`);
    }
    for (const violation of screen.violations) {
      lines.push('');
      lines.push(`- **${violation.id}** (${violation.impact || 'unknown'}, ${violation.nodeCount} node(s)): ${violation.help}`);
      for (const node of violation.nodes.slice(0, 3)) {
        lines.push(`  - \`${node.target.join(' ')}\` — ${node.failureSummary}`);
      }
      lines.push(`  - Rule: ${violation.helpUrl}`);
    }
    lines.push('');
  }
  if (!any) lines.push('No automated violations or zoom overflows were found in this run.');
  if (report.consoleErrors.length) {
    lines.push('');
    lines.push('## Browser console errors');
    lines.push('');
    for (const error of report.consoleErrors) lines.push(`- ${error}`);
  }
  lines.push('');
  lines.push('Manual checks (keyboard, 200% zoom, screen reader, Firefox/Safari, touch, print) are tracked in `docs/accessibility-checklist.md`.');
  lines.push('');
  return lines.join('\n');
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const args = parseArgs(process.argv.slice(2));
  runAudit({ baseUrl: args.baseUrl })
    .then((report) => {
      if (args.out) {
        fs.mkdirSync(path.dirname(path.resolve(args.out)), { recursive: true });
        fs.writeFileSync(args.out, toMarkdown(report));
        console.log(`Wrote ${args.out}`);
      } else {
        console.log(JSON.stringify(report, null, 2));
      }
      if (!report.pass) {
        console.error(
          `accessibility audit: failed (${report.seriousCriticalTotal} serious/critical axe violation(s), ` +
            `${report.screens.filter((s) => s.zoomOverflow.overflows).length} zoom overflow screen(s), ` +
            `${report.consoleErrors.length} console error(s))`
        );
        process.exit(1);
      }
    })
    .catch((err) => {
      console.error(`accessibility audit: ${err?.stack || err}`);
      process.exit(1);
    });
}
