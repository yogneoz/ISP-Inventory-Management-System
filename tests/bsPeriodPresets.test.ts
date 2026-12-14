/**
 * Dual-date period controls — the calendar toggle and the BS presets.
 *
 * The picker is the only place a person chooses a reporting period, so what it
 * emits IS the request. These tests pin the three things that could silently
 * drift: the parameter a selection becomes (one canonical BS parameter, never a
 * hand-computed from/to as well), the AD bounds the shared rule resolves for
 * display, and the absence of every BS control for an international tenant.
 *
 * PROVES:
 *   1. PARAMS — BS month/quarter/fiscal year and the AD range/as-of read each
 *      emit the canonical query, in the documented parameter order.
 *   2. WINDOW — each BS selection resolves to the AD bounds of its seeded
 *      months (the same pure rule the server applies).
 *   3. PRESETS — the picker lists only seeded months, and each select emits its
 *      own selection kind.
 *   4. AD / INTERNATIONAL — an AD calendar shows no presets, and a company with
 *      `dual_date_enabled = false` gets no calendar control at all.
 *   5. SHELL — a dual-date register shows the picker and the applied BS period;
 *      an AD-only tenant shows neither.
 */
import { test, describe } from 'node:test';
import assert from 'node:assert/strict';
import { createElement as h } from 'react';
import { inAct, mountTree } from './harness/mount';
import type { BsMonthRow } from '../shared/bsReporting';
import {
  bsPeriodOptions,
  periodSelectionParams,
  periodSelectionQuery,
  periodSelectionWindow,
  type PeriodSelection,
} from '../client/src/utils/periodSelection';
import { reportingRefusal } from '../client/src/utils/reportingRefusal';
import {
  getAccountingJournals,
  getAging,
  getBranchBalanceSheetMatrix,
  getBranchProfitAndLossMatrix,
  getCashBook,
} from '../client/src/services/api/accounting';
import { getHrPayrollPostings } from '../client/src/services/api/hr';
import { getProductAnalysis, getSalesAnalysis } from '../client/src/services/api/analysis';
import { createPartyReconciliation } from '../client/src/services/api/partyReconciliation';
import { BsPeriodPicker } from '../client/src/components/common/BsPeriodPicker';
import { AccountingRegisterShell } from '../client/src/components/accounting/AccountingRegisterShell';
import type { AccountingScope } from '../client/src/components/accounting/AccountingRegisterShell';

/**
 * A seeded BS 2082-83 fiscal year (Shrawan 2082 → Ashad 2083) as a fixture.
 * The AD bounds are the fixture's own, so a test can name them exactly.
 */
const MONTHS: Array<[number, number, string, string, string]> = [
  [2082, 4, '2025-07-17', '2025-08-16', 'Q1'],
  [2082, 5, '2025-08-17', '2025-09-16', 'Q1'],
  [2082, 6, '2025-09-17', '2025-10-17', 'Q1'],
  [2082, 7, '2025-10-18', '2025-11-16', 'Q2'],
  [2082, 8, '2025-11-17', '2025-12-15', 'Q2'],
  [2082, 9, '2025-12-16', '2026-01-14', 'Q2'],
  [2082, 10, '2026-01-15', '2026-02-12', 'Q3'],
  [2082, 11, '2026-02-13', '2026-03-14', 'Q3'],
  [2082, 12, '2026-03-15', '2026-04-13', 'Q3'],
  [2083, 1, '2026-04-14', '2026-05-14', 'Q4'],
  [2083, 2, '2026-05-15', '2026-06-14', 'Q4'],
  [2083, 3, '2026-06-15', '2026-07-16', 'Q4'],
];

const NAMES = [
  'Shrawan',
  'Bhadra',
  'Ashwin',
  'Kartik',
  'Mangsir',
  'Poush',
  'Magh',
  'Falgun',
  'Chaitra',
  'Baisakh',
  'Jestha',
  'Ashad',
];

const DIMENSION: BsMonthRow[] = MONTHS.map(([bsYear, bsMonth, adDate, adEndDate, quarter]) => ({
  bsYear,
  bsMonth,
  bsDate: `${bsYear}-${String(bsMonth).padStart(2, '0')}-01`,
  adDate,
  adEndDate,
  bsEndDate: `${bsYear}-${String(bsMonth).padStart(2, '0')}-30`,
  // bsMonth is 1-based (1 = Baisakh); NAMES starts at Shrawan (month 4).
  bsMonthName: NAMES[(bsMonth + 8) % 12],
  bsMonthNameNp: NAMES[(bsMonth + 8) % 12],
  fiscalYear: '2082-83',
  quarter,
}));

const row = (bsYear: number, bsMonth: number): BsMonthRow =>
  DIMENSION.find((m) => m.bsYear === bsYear && m.bsMonth === bsMonth)!;

/** Chooses an option on a controlled <select>, the way a person does. */
function chooseOption(container: HTMLElement, ariaLabel: string, value: string): void {
  const select = container.querySelector(`select[aria-label="${ariaLabel}"]`) as HTMLSelectElement | null;
  assert.ok(select, `${ariaLabel} select is on screen`);
  // React tracks a field's last value, so the change only reaches onChange when
  // the value is written through the element's own setter.
  let proto: object | null = select;
  let setter: ((next: string) => void) | null = null;
  while (proto && !setter) {
    const descriptor = Object.getOwnPropertyDescriptor(proto, 'value');
    setter = descriptor?.set ? (next: string) => descriptor.set!.call(select, next) : null;
    proto = setter ? proto : Object.getPrototypeOf(proto);
  }
  inAct(() => {
    if (setter) setter(value);
    else select!.value = value;
    select!.dispatchEvent(new Event('change', { bubbles: true }));
  });
}

describe('dual-date period controls — canonical params', () => {
  test('each BS kind emits one canonical parameter, in the documented order', () => {
    assert.equal(
      periodSelectionQuery({ kind: 'BS_MONTH', value: '2082-04' }, 'BR-1'),
      '?branchId=BR-1&calendar=BS&bsMonth=2082-04',
      'branchId comes first, then calendar, then the BS month'
    );
    assert.equal(
      periodSelectionQuery({ kind: 'BS_QUARTER', value: '2082-Q2' }),
      '?calendar=BS&bsQuarter=2082-Q2'
    );
    assert.equal(
      periodSelectionQuery({ kind: 'BS_FISCAL_YEAR', value: '2082-83' }),
      '?calendar=BS&bsFiscalYear=2082-83'
    );
    assert.deepEqual(
      periodSelectionParams({ kind: 'BS_MONTH', value: '2082-04' }),
      { calendar: 'BS', bsMonth: '2082-04' },
      'a BS period sends no from/to of its own — the server resolves the bounds'
    );
  });

  test('the AD range and the as-of read keep their canonical shape', () => {
    assert.equal(
      periodSelectionQuery({ kind: 'AD', from: '2026-07-17', to: '2026-08-16' }, 'BR-1'),
      '?branchId=BR-1&from=2026-07-17&to=2026-08-16',
      'an AD range keeps the shape it had before dual dates: no calendar param'
    );
    assert.equal(
      periodSelectionQuery({ kind: 'AD', from: '', to: '2026-11-21' }),
      '?to=2026-11-21',
      'a point-in-time read sends only its as-of day'
    );
  });
});

describe('dual-date period controls — resolved window', () => {
  test('a BS month resolves to its own AD span', () => {
    const window = periodSelectionWindow({ kind: 'BS_MONTH', value: '2082-04' }, DIMENSION);
    assert.ok(window);
    assert.equal(window!.calendar, 'BS');
    assert.equal(window!.adFrom, row(2082, 4).adDate);
    assert.equal(window!.adTo, row(2082, 4).adEndDate);
    assert.equal(window!.bsMonth, 4);
    assert.match(window!.label, /2082/);
  });

  test('a BS quarter spans its seeded months', () => {
    const window = periodSelectionWindow({ kind: 'BS_QUARTER', value: '2082-Q2' }, DIMENSION);
    assert.ok(window);
    assert.equal(window!.adFrom, row(2082, 7).adDate);
    assert.equal(window!.adTo, row(2082, 9).adEndDate);
    assert.equal(window!.label, 'Q2 2082 BS · Kartik–Poush');
  });

  test('a BS fiscal year runs Shrawan to Ashad end', () => {
    const window = periodSelectionWindow({ kind: 'BS_FISCAL_YEAR', value: '2082-83' }, DIMENSION);
    assert.ok(window);
    assert.equal(window!.adFrom, row(2082, 4).adDate);
    assert.equal(window!.adTo, row(2083, 3).adEndDate);
    assert.equal(window!.label, 'FY 2082-83 BS');
    assert.equal(window!.bsFiscalYear, '2082-83');
  });

  test('a period the calendar does not carry resolves to nothing', () => {
    assert.equal(
      periodSelectionWindow({ kind: 'BS_MONTH', value: '2070-01' }, DIMENSION),
      null,
      'an unseeded month is never sent — the picker does not resolve, so it cannot request'
    );
    assert.equal(periodSelectionWindow({ kind: 'AD', from: '', to: '' }, DIMENSION), null);
  });

  test('the picker offers the twelve months and four quarters of the header year', () => {
    const options = bsPeriodOptions(DIMENSION, '2082-83');
    assert.equal(options.months.length, 12);
    assert.equal(options.months[0].value, '2082-04');
    assert.equal(options.months[0].label, 'Shrawan', 'the label is the month name — the header names the year');
    assert.equal(options.months[11].label, 'Ashad');
    assert.deepEqual(
      options.quarters.map((option) => option.value),
      ['2082-Q1', '2082-Q2', '2082-Q3', '2083-Q4'],
      'a quarter is named by the BS year its first month falls in'
    );
    assert.equal(options.quarters.length, 4);
    assert.equal(options.quarters[0].label, 'Q1 · Shrawan–Ashwin');
    const fallback = bsPeriodOptions(DIMENSION, '2081-82');
    assert.deepEqual(
      fallback.months.map((option) => option.value),
      options.months.map((option) => option.value),
      'a year the dimension does not carry falls back to the newest seeded year, never to invented months'
    );
    assert.equal(bsPeriodOptions(DIMENSION).months.length, 12, 'no label still offers one year, not every seeded row');
  });
});

describe('dual-date period controls — the picker', () => {
  test('the presets render without a calendar switch of their own', () => {
    const tree = mountTree(
      h(BsPeriodPicker, {
        enabled: true,
        months: DIMENSION,
        fiscalYear: '2082-83',
        selection: { kind: 'AD', from: '', to: '' } as PeriodSelection,
        onSelect: () => {},
      })
    );
    try {
      assert.equal(
        tree.container.querySelector('[aria-label="Reporting calendar"]'),
        null,
        'the header pill is the only calendar switch; a register draws no second one'
      );
      assert.ok(tree.container.querySelector('select[aria-label="BS month"]'), 'the month preset is offered');
      assert.ok(tree.container.querySelector('select[aria-label="BS quarter"]'), 'so is the quarter preset');
      assert.equal(
        tree.container.querySelector('select[aria-label="BS fiscal year"]'),
        null,
        'the header year is the one fiscal-year control; the register does not repeat it'
      );
    } finally {
      tree.unmount();
    }
  });

  test('a BS calendar lists the seeded presets and emits each selection kind', () => {
    const picked: PeriodSelection[] = [];
    const tree = mountTree(
      h(BsPeriodPicker, {
        enabled: true,
        months: DIMENSION,
        fiscalYear: '2082-83',
        selection: { kind: 'AD', from: '', to: '' } as PeriodSelection,
        onSelect: (next: PeriodSelection) => picked.push(next),
      })
    );
    try {
      const monthOptions = Array.from(
        tree.container.querySelectorAll('select[aria-label="BS month"] option')
      ).map((option) => (option as HTMLOptionElement).value);
      assert.ok(monthOptions.includes('2082-04'), 'the seeded month is offered');
      assert.ok(!monthOptions.includes('2070-01'), 'an unseeded month is not');
      assert.equal(monthOptions.length, 13, 'twelve months plus the placeholder');

      chooseOption(tree.container, 'BS month', '2082-09');
      chooseOption(tree.container, 'BS quarter', '2082-Q3');
      assert.deepEqual(picked, [
        { kind: 'BS_MONTH', value: '2082-09' },
        { kind: 'BS_QUARTER', value: '2082-Q3' },
      ]);
    } finally {
      tree.unmount();
    }
  });

  test('an international tenant gets no calendar control at all', () => {
    const tree = mountTree(
      h(BsPeriodPicker, {
        enabled: false,
        months: DIMENSION,
        fiscalYear: '2082-83',
        selection: { kind: 'AD', from: '', to: '' } as PeriodSelection,
        onSelect: () => {},
      })
    );
    try {
      assert.equal(
        tree.container.querySelector('[aria-label="Reporting calendar"]'),
        null,
        'no dead AD/BS toggle for a company that only has AD dates'
      );
      assert.equal(tree.container.textContent, '', 'the control renders nothing at all');
    } finally {
      tree.unmount();
    }
  });
});

describe('dual-date period controls — the register shell', () => {
  const scopeWith = (overrides: Partial<AccountingScope>): AccountingScope => ({
    allowed: true,
    canSeeAllBranches: true,
    scopedBranches: [],
    branchId: 'ALL',
    setBranchId: () => {},
    asOfDate: '2026-11-21',
    fromDate: '',
    draft: { from: '', to: '2026-11-21' },
    setDraftFrom: () => {},
    setDraftTo: () => {},
    applyPeriod: () => {},
    periodPending: false,
    query: { to: '2026-11-21' },
    rangeQuery: { to: '2026-11-21' },
    asOfQuery: { to: '2026-11-21' },
    dualDateEnabled: true,
    bsMonths: DIMENSION,
    bsFiscalYear: '2082-83',
    selection: null,
    selectBsPeriod: () => {},
    selectionWindow: null,
    ...overrides,
  });

  const mountShell = (scope: AccountingScope) =>
    mountTree(
      h(AccountingRegisterShell, {
        title: 'Trial Balance',
        description: 'Debits = Credits',
        icon: null,
        registerName: 'trial balance',
        scope,
        dateMode: 'AD',
        loading: false,
        error: '',
        onRefresh: () => {},
        onRetry: () => {},
        children: h('div', null, 'rows'),
      })
    );

  test('a dual-date register offers the presets and shows the applied BS period', () => {
    const window = periodSelectionWindow({ kind: 'BS_MONTH', value: '2082-04' }, DIMENSION)!;
    const tree = mountShell(
      scopeWith({
        selection: { kind: 'BS_MONTH', value: '2082-04' },
        selectionWindow: window,
        rangeQuery: { calendar: 'BS', bsMonth: '2082-04' },
        fromDate: window.adFrom,
        asOfDate: window.adTo,
      })
    );
    try {
      assert.equal(
        tree.container.querySelector('[aria-label="Reporting calendar"]'),
        null,
        'the register still draws no calendar switch of its own'
      );
      assert.ok(tree.container.querySelector('select[aria-label="BS month"]'));
      const badge = tree.container.querySelector('[data-bs-period]');
      assert.ok(badge, 'the applied BS period is named beside the range');
      assert.equal(badge!.textContent, window.label);
    } finally {
      tree.unmount();
    }
  });

  test('an AD-only company renders no calendar control and no BS presets', () => {
    const tree = mountShell(scopeWith({ dualDateEnabled: false }));
    try {
      assert.equal(
        tree.container.querySelector('[aria-label="Reporting calendar"]'),
        null,
        'an international tenant cannot be offered a calendar it does not have'
      );
      assert.equal(tree.container.querySelector('select[aria-label="BS month"]'), null);
      assert.ok(
        tree.container.querySelector('input[type="date"]'),
        'its period field stays the plain AD range it has always been'
      );
    } finally {
      tree.unmount();
    }
  });
});

describe('dual-date period controls — refusals', () => {
  test('a typed 400 becomes a sentence, and the code stays visible', () => {
    const refusal = reportingRefusal({
      message: 'Use one period at a time: from/to, asOf, bsMonth, bsQuarter or bsFiscalYear.',
      status: 400,
      body: { code: 'CONFLICTING_WINDOW' },
    });
    assert.equal(refusal.code, 'CONFLICTING_WINDOW');
    assert.match(refusal.message, /one period/i);

    const unseeded = reportingRefusal({ body: { code: 'BS_PERIOD_NOT_SEEDED' }, message: 'x' });
    assert.match(unseeded.message, /seed the BS calendar/i);
    assert.equal(reportingRefusal(new Error('Network down')).code, null);
    assert.equal(reportingRefusal(new Error('Network down')).message, 'Network down');
  });
});

describe('dual-date period controls — the read carries the applied preset', () => {
  test('the cash-book read asks for the BS window on screen, not an AD range of its own', async () => {
    const seen: string[] = [];
    const realFetch = globalThis.fetch;
    globalThis.fetch = (async (input: any) => {
      seen.push(String(input));
      return new Response(JSON.stringify({ book: 'CASH', branchId: 'BR-1', accounts: [] }), {
        status: 200,
        headers: { 'content-type': 'application/json' },
      });
    }) as typeof fetch;
    try {
      await getCashBook({ branchId: 'BR-1', calendar: 'BS', bsMonth: '2083-04' });
      await getCashBook({ branchId: 'BR-1', from: '2026-07-17', to: '2026-07-31' });
    } finally {
      globalThis.fetch = realFetch;
    }

    assert.match(seen[0], /calendar=BS/);
    assert.match(seen[0], /bsMonth=2083-04/);
    assert.doesNotMatch(seen[0], /[?&]from=|&to=/, 'a BS preset sends no AD range beside it');
    assert.match(seen[1], /[?&]from=2026-07-17/);
    assert.match(seen[1], /[?&]to=2026-07-31/);
    assert.doesNotMatch(seen[1], /bsMonth=|calendar=/, 'an AD range keeps the shape it always had');
  });

  test('the payroll-postings register asks for the BS period on screen', async () => {
    const seen: string[] = [];
    const realFetch = globalThis.fetch;
    globalThis.fetch = (async (input: any) => {
      seen.push(String(input));
      return new Response(JSON.stringify({ rows: [], window: {} }), {
        status: 200,
        headers: { 'content-type': 'application/json' },
      });
    }) as typeof fetch;
    try {
      await getHrPayrollPostings({ branchId: 'BR-1', calendar: 'BS', bsMonth: '2083-04' });
      await getHrPayrollPostings({ branchId: 'BR-1', from: '2026-07-17', to: '2026-07-31' });
    } finally {
      globalThis.fetch = realFetch;
    }

    assert.match(seen[0], /calendar=BS/);
    assert.match(seen[0], /bsMonth=2083-04/);
    assert.doesNotMatch(seen[0], /[?&]from=|&to=/, 'a BS preset sends no AD range beside it');
    assert.match(seen[1], /[?&]from=2026-07-17/);
    assert.match(seen[1], /[?&]to=2026-07-31/);
    assert.doesNotMatch(seen[1], /bsMonth=|calendar=/, 'an AD range keeps the shape it always had');
  });

  test('the day-book read asks for the BS period on screen, never a second period', async () => {
    const seen: string[] = [];
    const realFetch = globalThis.fetch;
    globalThis.fetch = (async (input: any) => {
      seen.push(String(input));
      return new Response(JSON.stringify({ data: [], page: 1, pageSize: 25, nextCursor: null }), {
        status: 200,
        headers: { 'content-type': 'application/json' },
      });
    }) as typeof fetch;
    try {
      await getAccountingJournals({ branchId: 'BR-1', calendar: 'BS', bsMonth: '2083-04', limit: 25 });
      await getAccountingJournals({ branchId: 'BR-1', calendar: 'BS', bsQuarter: '2083-Q1', limit: 25 });
      await getAccountingJournals({ branchId: 'BR-1', from: '2026-07-17', to: '2026-07-31', limit: 25 });
    } finally {
      globalThis.fetch = realFetch;
    }

    assert.match(seen[0], /[?&]branchId=BR-1/);
    assert.match(seen[0], /calendar=BS/);
    assert.match(seen[0], /bsMonth=2083-04/);
    assert.doesNotMatch(seen[0], /[?&]from=|&to=/, 'a BS month sends no AD range beside it');
    assert.match(seen[1], /bsQuarter=2083-Q1/);
    assert.doesNotMatch(seen[1], /bsMonth=/, 'one preset at a time');
    assert.match(seen[2], /[?&]from=2026-07-17/);
    assert.match(seen[2], /[?&]to=2026-07-31/);
    assert.doesNotMatch(seen[2], /bsMonth=|bsQuarter=|calendar=/, 'an AD range keeps the shape it always had');
  });

  test('the aging read asks for the BS month on screen, not the AD day it replaced', async () => {
    const seen: string[] = [];
    const realFetch = globalThis.fetch;
    globalThis.fetch = (async (input: any) => {
      seen.push(String(input));
      return new Response(
        JSON.stringify({
          report: 'AR_AGING',
          type: 'AR',
          asOf: '2026-08-16',
          branchId: 'BR-1',
          buckets: [],
          parties: [],
          totals: {},
        }),
        { status: 200, headers: { 'content-type': 'application/json' } }
      );
    }) as typeof fetch;
    try {
      await getAging({ type: 'AR', branchId: 'BR-1', calendar: 'BS', bsMonth: '2083-04' });
      await getAging({ type: 'AR', branchId: 'BR-1', asOf: '2026-07-31' });
    } finally {
      globalThis.fetch = realFetch;
    }

    assert.match(seen[0], /[?&]type=AR/);
    assert.match(seen[0], /calendar=BS/);
    assert.match(seen[0], /bsMonth=2083-04/);
    assert.doesNotMatch(seen[0], /asOf=/, 'a BS preset and an AD day are never sent together');
    assert.match(seen[1], /asOf=2026-07-31/);
    assert.doesNotMatch(seen[1], /bsMonth=|calendar=/, 'an AD read keeps the shape it always had');
  });

  test('the analysis reads ask for the BS window on screen, and keep their comparison AD', async () => {
    const seen: string[] = [];
    const realFetch = globalThis.fetch;
    globalThis.fetch = (async (input: any) => {
      seen.push(String(input));
      return new Response(JSON.stringify({ rows: [], totals: {}, window: {} }), {
        status: 200,
        headers: { 'content-type': 'application/json' },
      });
    }) as typeof fetch;
    try {
      await getSalesAnalysis({ branchId: 'BR-1', calendar: 'BS', bsMonth: '2083-04', groupBy: 'PRODUCT' });
      await getProductAnalysis({ branchId: 'BR-1', from: '2026-07-17', to: '2026-07-31' });
      await getSalesAnalysis({
        branchId: 'BR-1',
        calendar: 'BS',
        bsQuarter: '2082-Q2',
        compareFrom: '2026-06-16',
        compareTo: '2026-07-16',
      });
    } finally {
      globalThis.fetch = realFetch;
    }

    assert.match(seen[0], /calendar=BS/);
    assert.match(seen[0], /bsMonth=2083-04/);
    assert.doesNotMatch(seen[0], /[?&]from=|&to=/, 'a BS preset sends no AD range beside it');
    assert.match(seen[0], /groupBy=PRODUCT/);

    assert.match(seen[1], /[?&]from=2026-07-17/);
    assert.match(seen[1], /[?&]to=2026-07-31/);
    assert.doesNotMatch(seen[1], /bsMonth=|calendar=/, 'an AD range keeps the shape it always had');

    // A comparison is an AD window the operator picked, so it travels beside a
    // BS preset instead of being turned into a second calendar.
    assert.match(seen[2], /bsQuarter=2082-Q2/);
    assert.doesNotMatch(seen[2], /[?&]from=|&to=/, 'the BS quarter is the only primary period named');
    assert.match(seen[2], /compareFrom=2026-06-16/);
    assert.match(seen[2], /compareTo=2026-07-16/);
  });

  test('the party reconciliation write asks for the BS window on screen', async () => {
    const seen: Array<{ url: string; body: any }> = [];
    const realFetch = globalThis.fetch;
    globalThis.fetch = (async (input: any, init: any) => {
      seen.push({
        url: String(input),
        body: init?.body ? JSON.parse(String(init.body)) : null,
      });
      return new Response(JSON.stringify({ session: {}, lines: [], totals: {}, window: {} }), {
        status: 201,
        headers: { 'content-type': 'application/json' },
      });
    }) as typeof fetch;
    try {
      await createPartyReconciliation({
        partyType: 'CUSTOMER',
        partyId: 'CUS-1',
        branchId: 'BR-1',
        calendar: 'BS',
        bsMonth: '2083-04',
      });
      await createPartyReconciliation({
        partyType: 'CUSTOMER',
        partyId: 'CUS-1',
        branchId: 'BR-1',
        from: '2026-07-17',
        to: '2026-07-31',
      });
    } finally {
      globalThis.fetch = realFetch;
    }

    assert.match(seen[0].url, /\/api\/accounting\/party-reconciliation$/);
    assert.deepEqual(
      seen[0].body,
      {
        partyType: 'CUSTOMER',
        partyId: 'CUS-1',
        branchId: 'BR-1',
        calendar: 'BS',
        bsMonth: '2083-04',
      },
      'a BS preset sends its one canonical selector, never a from/to beside it'
    );
    assert.deepEqual(
      seen[1].body,
      {
        partyType: 'CUSTOMER',
        partyId: 'CUS-1',
        branchId: 'BR-1',
        from: '2026-07-17',
        to: '2026-07-31',
      },
      'an AD range keeps from/to and sends no calendar parameter'
    );
  });

  test('the branch-consolidated reads ask for the BS window on screen', async () => {
    const seen: string[] = [];
    const realFetch = globalThis.fetch;
    globalThis.fetch = (async (input: any) => {
      seen.push(String(input));
      return new Response(
        JSON.stringify({ statement: 'BRANCH_PROFIT_AND_LOSS', branches: [], rows: [] }),
        { status: 200, headers: { 'content-type': 'application/json' } }
      );
    }) as typeof fetch;
    try {
      await getBranchProfitAndLossMatrix({ branchId: 'BR-1', calendar: 'BS', bsMonth: '2083-04' });
      await getBranchProfitAndLossMatrix({ branchId: 'BR-1', from: '2026-07-17', to: '2026-07-31' });
      await getBranchBalanceSheetMatrix({ branchId: 'BR-1', calendar: 'BS', bsQuarter: '2083-Q1' });
      await getBranchBalanceSheetMatrix({ branchId: 'BR-1', to: '2026-08-16', view: 'CLOSING' });
    } finally {
      globalThis.fetch = realFetch;
    }

    assert.match(seen[0], /\/api\/accounting\/statements\/branch-profit-and-loss/);
    assert.match(seen[0], /calendar=BS/);
    assert.match(seen[0], /bsMonth=2083-04/);
    assert.doesNotMatch(seen[0], /[?&]from=|&to=/, 'a BS preset sends no AD range beside it');

    assert.match(seen[1], /[?&]from=2026-07-17/);
    assert.match(seen[1], /[?&]to=2026-07-31/);
    assert.doesNotMatch(seen[1], /bsMonth=|calendar=/, 'an AD range keeps the shape it always had');

    assert.match(seen[2], /\/api\/accounting\/statements\/branch-balance-sheet/);
    assert.match(seen[2], /bsQuarter=2083-Q1/);
    assert.doesNotMatch(seen[2], /[?&]from=|&to=/, 'a BS quarter is the only period named');

    // The closing matrix is a point in time: a plain range sends its end alone.
    assert.match(seen[3], /[?&]to=2026-08-16/);
    assert.match(seen[3], /view=CLOSING/);
    assert.doesNotMatch(seen[3], /calendar=|bsMonth=/);
  });
});
