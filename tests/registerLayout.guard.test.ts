/**
 * Register layout guards — three layout defects were repaired by hand in the
 * accounting/payroll register work; nothing in the build stops them coming
 * back, so this guard parses the client sources and proves they have not.
 *
 * PROVES:
 *   1. No accounting or payroll register table pins a `min-w-[…]`. Payroll
 *      Postings shipped `min-w-[1240px]`, so its table scrolled sideways
 *      inside its card at 1280 px and the posting-journal column was cut off.
 *   2. No <FilterCard> is nested inside a panel that pads and frames again.
 *      The shared card draws its own border and padding; a padded card around
 *      it is what pushed the payroll table past the viewport.
 *   3. The desktop sidebar keeps `md:z-auto` (mobile drawer still `z-40`) and
 *      the header block keeps `z-30`, so the header's fiscal-year and branch
 *      popovers paint above a widened sidebar instead of underneath it.
 *
 * Both scanners also run against a fixture string, so one that stops matching
 * can never make this guard pass vacuously, and the FilterCard sweep asserts it
 * still sees the call sites it is meant to guard.
 *
 * The register set is exhaustive on purpose: every accounting register screen,
 * the payroll register, and the seven views those screens delegate their
 * tables to. Every one of them fits its content area today, so the guard has
 * no exemption list to drift.
 */
import { test, describe } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';

const CLIENT_SRC = path.resolve(process.cwd(), 'client', 'src');

/** Register screens: the eight one-band accounting/payroll registers. */
const REGISTER_SCREENS = [
  'features/finance/AgingRegister.tsx',
  'features/finance/BalanceSheetRegister.tsx',
  'features/finance/CashBookRegister.tsx',
  'features/finance/CashFlowRegister.tsx',
  'features/finance/DayBookRegister.tsx',
  'features/finance/PayrollPostingsRegister.tsx',
  'features/finance/ProfitAndLossRegister.tsx',
  'features/finance/TrialBalanceRegister.tsx',
];

/**
 * The finance, HR, procurement and sales registers audited on 2026-12-03.
 * Same rule as the accounting registers above: a register table fits the card
 * it is in, so it may not pin a width.
 */
const AREA_REGISTERS = [
  'features/finance/BsLedgerSummaryRegister.tsx',
  'features/finance/DailyCashClose.tsx',
  'features/finance/DepreciationRegister.tsx',
  'features/finance/EmployeeLedger.tsx',
  'features/finance/LendersManagement.tsx',
  'features/finance/PostingRulesRegister.tsx',
  'features/finance/SubledgersManagement.tsx',
  'features/finance/VatRegister.tsx',
  'features/finance/VoucherEntries.tsx',
  'features/hr/AttendanceLeave.tsx',
  'features/hr/EmployeeAttendance.tsx',
  'features/hr/EmployeeDocuments.tsx',
  'features/hr/EmployeeLeave.tsx',
  'features/hr/EmployeePayslips.tsx',
  'features/hr/HrReports.tsx',
  'features/hr/Lifecycle.tsx',
  'features/hr/Payroll.tsx',
  'features/hr/Performance.tsx',
  'features/hr/Recruitment.tsx',
  'features/procurement/PurchaseInvoices.tsx',
  'features/procurement/PurchaseOrders.tsx',
  'features/procurement/ShipmentRegister.tsx',
  'features/sales/CustomerMasterDirectory.tsx',
  'features/sales/CustomersManagement.tsx',
  'features/sales/ReturnsRegister.tsx',
  'features/sales/SalesAgentsAreasManagement.tsx',
  'features/sales/SalesInvoices.tsx',
];

/** Registers whose figures live in the FilterCard summary slot (one band). */
const ONE_BAND_REGISTERS = [
  'features/finance/AgingRegister.tsx',
  'features/finance/BalanceSheetRegister.tsx',
  'features/finance/CashBookRegister.tsx',
  'features/finance/CashFlowRegister.tsx',
  'features/finance/DailyCashClose.tsx',
  'features/finance/DepreciationRegister.tsx',
  'features/finance/ProfitAndLossRegister.tsx',
  'features/finance/SubledgersManagement.tsx',
  'features/finance/TrialBalanceRegister.tsx',
  'features/finance/VatRegister.tsx',
  'features/sales/CustomerMasterDirectory.tsx',
];

/** The register bodies those screens delegate their tables to. */
const REGISTER_VIEWS = [
  'components/accounting/AgingView.tsx',
  'components/accounting/BalanceSheetView.tsx',
  'components/accounting/CashBookView.tsx',
  'components/accounting/CashFlowView.tsx',
  'components/accounting/ProfitAndLossView.tsx',
  'components/accounting/TradingAccountView.tsx',
  'components/accounting/TrialBalanceView.tsx',
];

const read = (relative: string) => fs.readFileSync(path.join(CLIENT_SRC, relative), 'utf8');

const lineOf = (source: string, index: number) => source.slice(0, index).split('\n').length;

export interface Tag {
  name: string;
  text: string;
  index: number;
  line: number;
  selfClosing: boolean;
  closing: boolean;
}

/**
 * JSX tags in source order. Quotes are honoured so a `>` inside an attribute
 * string cannot end a tag early, and TypeScript generics (`useState<Foo>`,
 * `Record<string, X>`) are skipped because they are preceded by an identifier
 * character while a JSX tag never is. Braces are tracked too, so the `>` in
 * `onClick={() => save()}` cannot end a tag early.
 */
export function tokenizeTags(source: string): Tag[] {
  const tags: Tag[] = [];
  for (let i = 0; i < source.length; i++) {
    if (source[i] !== '<') continue;
    const next = source[i + 1];

    if (next === '/') {
      const end = source.indexOf('>', i);
      if (end === -1) break;
      const name = /^[A-Za-z][\w.]*/.exec(source.slice(i + 2))?.[0] ?? '';
      tags.push({ name, text: source.slice(i, end + 1), index: i, line: lineOf(source, i), selfClosing: false, closing: true });
      i = end;
      continue;
    }

    if (next === '>') {
      tags.push({ name: '', text: '<>', index: i, line: lineOf(source, i), selfClosing: false, closing: false });
      i += 1;
      continue;
    }

    if (!next || !/[A-Za-z]/.test(next)) continue;

    let before = i - 1;
    while (before >= 0 && /\s/.test(source[before])) before--;
    if (before >= 0 && /[\w$]/.test(source[before])) continue;

    let quote = '';
    let braces = 0;
    let end = -1;
    for (let j = i + 1; j < source.length; j++) {
      const ch = source[j];
      if (quote) {
        if (ch === quote) quote = '';
        continue;
      }
      if (ch === '"' || ch === "'" || ch === '`') {
        quote = ch;
        continue;
      }
      if (ch === '{') {
        braces++;
        continue;
      }
      if (ch === '}') {
        braces--;
        continue;
      }
      if (ch === '>' && braces <= 0) {
        end = j;
        break;
      }
    }
    if (end === -1) break;

    const text = source.slice(i, end + 1);
    const name = /^[A-Za-z][\w.]*/.exec(source.slice(i + 1))?.[0] ?? '';
    tags.push({ name, text, index: i, line: lineOf(source, i), selfClosing: /\/\s*>$/.test(text), closing: false });
    i = end;
  }
  return tags;
}

/** Elements still open at `index`, outermost first. */
export function enclosingStack(source: string, index: number): Tag[] {
  const stack: Tag[] = [];
  for (const tag of tokenizeTags(source)) {
    if (tag.index >= index) break;
    if (tag.closing) {
      const at = stack.map((open) => open.name).lastIndexOf(tag.name);
      if (at !== -1) stack.length = at;
      continue;
    }
    if (!tag.selfClosing) stack.push(tag);
  }
  return stack;
}

function classNameOf(tag: Tag): string {
  const match = /className=\{?(["'`])([\s\S]*?)\1\}?/.exec(tag.text);
  return match ? match[2] : '';
}

const PADDING_UTILITY = /(?:^|[\s"'`:])(p|px|py|pt|pb|pl|pr)-([^\s"'`]+)/g;

/** Padding utilities that actually add space (`p-0` does not). */
export function paddingUtilities(className: string): string[] {
  const found: string[] = [];
  for (const match of className.matchAll(PADDING_UTILITY)) {
    if (match[2] === '0') continue;
    found.push(`${match[1]}-${match[2]}`);
  }
  return found;
}

const CARD_AFFORDANCE = /(?:^|[\s"'`])(?:rounded|border|shadow)\b/;

export interface PinnedTable {
  file: string;
  line: number;
  tag: string;
}

/** `<table>` tags that pin a minimum width. */
export function pinnedTables(source: string): Tag[] {
  return tokenizeTags(source).filter(
    (tag) => tag.name === 'table' && !tag.closing && !tag.selfClosing && /min-w-\[/.test(tag.text),
  );
}

export interface PaddedFilterCard {
  file: string;
  line: number;
  wrapper: string;
  wrapperLine: number;
  padding: string[];
}

/** FilterCard occurrences that sit inside a padded, framed card. */
export function paddedFilterCards(file: string, source: string): PaddedFilterCard[] {
  const found: PaddedFilterCard[] = [];
  for (let index = source.indexOf('<FilterCard'); index !== -1; index = source.indexOf('<FilterCard', index + 1)) {
    const open = source.lastIndexOf('/*', index);
    if (open !== -1 && open > source.lastIndexOf('*/', index)) continue;
    const lineStart = source.lastIndexOf('\n', index) + 1;
    if (/^\s*(?:\*|\/\/)/.test(source.slice(lineStart, index))) continue;

    // A fragment adds no styling, so the panel around it is the wrapper.
    const stack = enclosingStack(source, index).filter((tag) => tag.name !== '');
    const wrapper = stack[stack.length - 1];
    if (!wrapper) continue;
    const className = classNameOf(wrapper);
    const padding = paddingUtilities(className);
    if (!padding.length || !CARD_AFFORDANCE.test(className)) continue;
    found.push({
      file,
      line: lineOf(source, index),
      wrapper: wrapper.name,
      wrapperLine: wrapper.line,
      padding,
    });
  }
  return found;
}

function tsxFiles(directory: string): string[] {
  const entries = fs.readdirSync(directory, { withFileTypes: true });
  const files: string[] = [];
  for (const entry of entries) {
    const full = path.join(directory, entry.name);
    if (entry.isDirectory()) files.push(...tsxFiles(full));
    else if (entry.name.endsWith('.tsx')) files.push(full);
  }
  return files;
}

describe('register layout — no pinned table width', () => {
  test('every registered register file still exists', () => {
    const missing = [...REGISTER_SCREENS, ...REGISTER_VIEWS, ...AREA_REGISTERS, ...ONE_BAND_REGISTERS].filter(
      (relative) => !fs.existsSync(path.join(CLIENT_SRC, relative)),
    );
    assert.deepEqual(missing, [], 'register files were renamed — update REGISTER_SCREENS/REGISTER_VIEWS');
  });

  test('no accounting or payroll register table pins a minimum width', () => {
    const violations: PinnedTable[] = [];
    for (const relative of [...REGISTER_SCREENS, ...REGISTER_VIEWS, ...AREA_REGISTERS]) {
      for (const tag of pinnedTables(read(relative))) {
        violations.push({ file: relative, line: tag.line, tag: tag.text });
      }
    }
    assert.deepEqual(
      violations,
      [],
      'register tables must fit the content area; a `min-w-[…]` makes the table scroll and hides the last column',
    );
  });

  test('no finance, HR, procurement or sales register renders the figures as their own band', () => {
    const strays = ONE_BAND_REGISTERS.filter((relative) => {
      const source = read(relative);
      if (!/summary=\{/.test(source)) return true;
      // A KpiStrip outside the card's summary slot is the second band.
      return /^\s*<KpiStrip/m.test(source.replace(/summary=\{[\s\S]*?\n {6,}\}/g, ''));
    });
    assert.deepEqual(strays, [], 'register figures belong in the FilterCard summary slot, not in their own band');
  });

  test('no one-band summary is gated on the read — the card keeps one height', () => {
    // `summary={totals ? <KpiStrip/> : undefined}` adds a band when the figures
    // land, so the filter card (and every table under it) jumps down at the end
    // of every read. The figures render unconditionally with em dashes instead.
    //
    // A tab switch is not the same thing: the Balance Sheet's movement view
    // reads its own response and the Cash Book's reconciliation tabs carry no
    // money at all, so those two swap the strip on a view flag, deliberately.
    // What may never move is height that follows an async read.
    const READ_GATE = /\b(loading|error|totals|rows|payload|pending)\b/;
    const gated = ONE_BAND_REGISTERS.filter((relative) => {
      const source = read(relative);
      const at = source.indexOf('summary={');
      if (at === -1) return true;
      const expression = source.slice(at + 'summary={'.length);
      const jsxAt = expression.indexOf('<');
      if (jsxAt === -1) return true;
      return READ_GATE.test(expression.slice(0, jsxAt));
    });
    assert.deepEqual(gated, [], 'render em dashes inside the strip instead of hiding it until the read lands');
  });

  test('the pinned-table scanner still recognises a pinned table', () => {
    assert.equal(pinnedTables('<table className="w-full min-w-[1240px] text-left">').length, 1);
    assert.equal(pinnedTables('<table className="w-full text-left text-[11px]">').length, 0);
  });
});

describe('register layout — FilterCard is never double padded', () => {
  test('no FilterCard is wrapped in a padded card', () => {
    const violations: PaddedFilterCard[] = [];
    let usages = 0;
    for (const file of tsxFiles(CLIENT_SRC)) {
      const relative = path.relative(CLIENT_SRC, file).split(path.sep).join('/');
      if (relative === 'components/common/FilterCard.tsx') continue;
      const source = fs.readFileSync(file, 'utf8');
      usages += (source.match(/<FilterCard\b/g) ?? []).length;
      violations.push(...paddedFilterCards(relative, source));
    }
    assert.ok(usages >= 25, `scanner found only ${usages} FilterCard usages — it has stopped reading the sources`);
    assert.deepEqual(
      violations,
      [],
      'FilterCard draws its own border and padding — a padded card around it doubles the frame and eats the table width',
    );
  });

  test('the padded-card scanner still recognises a padded card', () => {
    const wrapped = paddedFilterCards(
      'fixture.tsx',
      ['<div className="space-y-2">', '  <div className="rounded-xl border border-slate-200 p-4">', '    <FilterCard filters={x} />'].join('\n'),
    );
    assert.equal(wrapped.length, 1);
    assert.deepEqual(wrapped[0].padding, ['p-4']);

    const page = paddedFilterCards(
      'fixture.tsx',
      ['<div className="w-full">', '  <FilterCard filters={x} />'].join('\n'),
    );
    assert.equal(page.length, 0, 'a plain container is not a padded card');
  });
});

describe('register layout — sidebar stacks under the page header', () => {
  const shell = read('components/layout/AppShell.tsx');

  test('the header block keeps its own stacking level', () => {
    const header = tokenizeTags(shell).find((tag) => !tag.closing && tag.text.includes('shellHeaderRef'));
    assert.ok(header, 'AppShell lost its header block ref');
    const className = classNameOf(header);
    assert.match(className, /(?:^|\s)relative(?:\s|$)/, 'the header block must stay positioned for its z-index to apply');
    assert.match(className, /(?:^|\s)z-30(?:\s|$)/, 'the header block must stay at z-30, above the sidebar and workspace');
  });

  test('the desktop sidebar stays beneath the header while the mobile drawer clears its backdrop', () => {
    const sidebar = tokenizeTags(shell).find((tag) => !tag.closing && /\bmd:static\b/.test(classNameOf(tag)));
    assert.ok(sidebar, 'AppShell lost its sidebar wrapper (md:static)');
    const className = classNameOf(sidebar);
    assert.match(className, /(?:^|\s)z-40(?:\s|$)/, 'the mobile drawer must keep z-40 to paint above its z-30 backdrop');
    assert.match(className, /(?:^|\s)md:z-auto(?:\s|$)/, 'md:z-auto is what drops the drawer to z-index 0 on desktop');
    const desktopLevels = [...className.matchAll(/md:z-([^\s"'`]+)/g)].map((match) => match[1]);
    assert.deepEqual(desktopLevels, ['auto'], 'no desktop z-index may be raised again — the sidebar would cover the header');
  });

  test('the header popovers still declare z-40', () => {
    const popover = read('components/common/FiscalYearSelect.tsx');
    assert.match(popover, /absolute z-40/, 'the fiscal-year panel needs z-40 inside the header stacking context to clear the sidebar');
  });
});
