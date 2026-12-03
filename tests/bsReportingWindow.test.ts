/**
 * AD/BS reporting windows — the pure resolver and the company calendar switch.
 *
 * PROVES (no database, no clock):
 *   1. A BS month resolves to the exact AD first/last day `bs_months` carries,
 *      so a report filters a plain `DATE` column and still prunes.
 *   2. A fiscal quarter spans its three months in the national rule
 *      (Q1 Shrawan–Ashwin … Q4 Baisakh–Ashad) and a fiscal year spans Shrawan 1
 *      to Ashad end — both from the dimension, never from arithmetic.
 *   3. The BS window and its AD twin return identical bounds: the two calendars
 *      cannot disagree about which days a period contains.
 *   4. A period the seeded calendar does not cover is a 400-shaped refusal that
 *      names the seeding screen, not an empty result set.
 *   5. `dual_date_enabled = FALSE` refuses BS selectors and forces AD, and an
 *      explicit `calendar=AD` never needs the dimension.
 *   6. Query strings are emitted in the canonical parameter order, so two
 *      screens that mean the same filter produce the same URL.
 */
import { test, describe } from 'node:test';
import assert from 'node:assert/strict';
import {
  BS_QUARTER_LABELS,
  bsFiscalYearLabel,
  bsMonthCoverageLabel,
  bsQuarterOfMonth,
  buildReportingQuery,
  isIsoDate,
  orderReportingQuery,
  parseReportingWindowQuery,
  resolveReportingWindow,
  ReportingWindowError,
  type BsMonthRow,
} from '../shared/bsReporting';
import { normalizeCompanyCalendarSettings } from '../server/src/config/companyCalendar';

const MONTH_NAMES = [
  'Baisakh',
  'Jestha',
  'Ashad',
  'Shrawan',
  'Bhadra',
  'Ashwin',
  'Kartik',
  'Mangsir',
  'Poush',
  'Magh',
  'Falgun',
  'Chaitra',
];

function addDays(isoDate: string, days: number): string {
  const [year, month, day] = isoDate.split('-').map(Number);
  const date = new Date(Date.UTC(year, month - 1, day + days));
  return date.toISOString().slice(0, 10);
}

function daysBetween(from: string, to: string): number {
  const [fy, fm, fd] = from.split('-').map(Number);
  const [ty, tm, td] = to.split('-').map(Number);
  const a = Date.UTC(fy, fm - 1, fd);
  const b = Date.UTC(ty, tm - 1, td);
  return Math.round((b - a) / 86_400_000);
}

/** A synthetic but internally consistent dimension for BS 2082 (real lengths). */
const MONTH_LENGTHS_2082 = [31, 32, 31, 31, 31, 30, 30, 29, 30, 29, 30, 30];

function buildYearMonths(year: number, lengths: number[], startAD: string): BsMonthRow[] {
  const rows: BsMonthRow[] = [];
  let ad = startAD;
  for (let month = 1; month <= 12; month += 1) {
    const length = lengths[month - 1];
    const adEnd = addDays(ad, length - 1);
    const fiscalYear =
      month >= 4
        ? `${year}-${String((year + 1) % 100).padStart(2, '0')}`
        : `${year - 1}-${String(year % 100).padStart(2, '0')}`;
    rows.push({
      bsYear: year,
      bsMonth: month,
      bsDate: `${year}-${String(month).padStart(2, '0')}-01`,
      adDate: ad,
      adEndDate: adEnd,
      bsEndDate: `${year}-${String(month).padStart(2, '0')}-${String(length).padStart(2, '0')}`,
      bsMonthName: MONTH_NAMES[month - 1],
      bsMonthNameNp: MONTH_NAMES[month - 1],
      fiscalYear,
      quarter: bsQuarterOfMonth(month),
    });
    ad = addDays(adEnd, 1);
  }
  return rows;
}

/** BS 2082 plus the 2083 year its fiscal year spills into (Shrawan 2082 – Ashad 2083). */
const MONTH_LENGTHS_2083 = [31, 31, 31, 32, 31, 31, 30, 29, 30, 29, 30, 30];
const YEAR_2082 = buildYearMonths(2082, MONTH_LENGTHS_2082, '2025-04-14');
const YEAR_2083 = buildYearMonths(
  2083,
  MONTH_LENGTHS_2083,
  addDays(YEAR_2082[YEAR_2082.length - 1].adEndDate, 1)
);
const MONTHS: BsMonthRow[] = [...YEAR_2082, ...YEAR_2083];
const monthRow = (month: number, year = 2082): BsMonthRow =>
  (year === 2082 ? YEAR_2082 : YEAR_2083)[month - 1];

function codeOf(fn: () => unknown): string {
  try {
    fn();
  } catch (err) {
    if (err instanceof ReportingWindowError) return err.code;
    throw err;
  }
  throw new Error('expected a ReportingWindowError');
}

describe('BS reporting window — month, quarter and fiscal year resolve to AD bounds', () => {
  test('a BS month resolves to the exact AD first and last day', () => {
    const window = resolveReportingWindow({ bsMonth: '2082-04' }, MONTHS);
    assert.equal(window.calendar, 'BS');
    assert.equal(window.adFrom, monthRow(4).adDate);
    assert.equal(window.adTo, monthRow(4).adEndDate);
    assert.equal(window.bsFrom, '2082-04-01');
    assert.equal(window.bsTo, monthRow(4).bsEndDate);
    assert.equal(window.bsYear, 2082);
    assert.equal(window.bsMonth, 4);
    assert.equal(window.bsMonthName, 'Shrawan');
    assert.equal(window.bsQuarter, 'Q1');
    assert.equal(window.bsFiscalYear, '2082-83');
    assert.equal(window.label, 'Shrawan 2082 BS');
  });

  test('a month length is the dimension’s, not a fixed 30 days', () => {
    const window = resolveReportingWindow({ bsMonth: '2082-02' }, MONTHS);
    assert.equal(daysBetween(window.adFrom, window.adTo) + 1, MONTH_LENGTHS_2082[1]);
    assert.equal(MONTH_LENGTHS_2082[1], 32);
  });

  test('a fiscal quarter spans its three months by the national rule', () => {
    // Q2 = Kartik, Mangsir, Poush (BS months 7, 8, 9).
    const window = resolveReportingWindow({ bsQuarter: '2082-q2' }, MONTHS);
    assert.equal(window.calendar, 'BS');
    assert.equal(window.adFrom, monthRow(7).adDate);
    assert.equal(window.adTo, monthRow(9).adEndDate);
    assert.equal(window.bsQuarter, 'Q2');
    assert.equal(window.label, `Q2 2082 BS · ${BS_QUARTER_LABELS.Q2}`);
    assert.equal(window.bsRangeLabel, 'Kartik 2082 BS – Poush 2082 BS');
  });

  test('Q1 is Shrawan–Ashwin and Q4 is Baisakh–Ashad', () => {
    assert.equal(bsQuarterOfMonth(4), 'Q1');
    assert.equal(bsQuarterOfMonth(6), 'Q1');
    assert.equal(bsQuarterOfMonth(7), 'Q2');
    assert.equal(bsQuarterOfMonth(10), 'Q3');
    assert.equal(bsQuarterOfMonth(1), 'Q4');
    assert.equal(bsQuarterOfMonth(3), 'Q4');
    assert.deepEqual(Object.values(BS_QUARTER_LABELS), [
      'Shrawan–Ashwin',
      'Kartik–Poush',
      'Magh–Chaitra',
      'Baisakh–Ashad',
    ]);
  });

  test('a BS fiscal year spans Shrawan 1 to the next year’s Ashad end', () => {
    const window = resolveReportingWindow({ bsFiscalYear: '2082-83' }, MONTHS);
    assert.equal(window.adFrom, monthRow(4).adDate);
    // Ashad 2083 is month 3 of the NEXT BS year, which is why the span comes
    // from the dimension and not from "2082 + 12 months".
    assert.equal(window.adTo, monthRow(3, 2083).adEndDate);
    assert.equal(window.bsFiscalYear, '2082-83');
    assert.equal(window.label, 'FY 2082-83 BS');
    assert.equal(window.bsRangeLabel, 'Shrawan 2082 BS – Ashad 2083 BS');
    assert.equal(bsFiscalYearLabel(2082), '2082-83');
    assert.equal(bsFiscalYearLabel(2099), '2099-00');
  });

  test('the BS window and its AD twin return identical bounds', () => {
    const bs = resolveReportingWindow({ bsMonth: '2082-10' }, MONTHS);
    const ad = resolveReportingWindow({ from: bs.adFrom, to: bs.adTo }, MONTHS);
    assert.equal(ad.calendar, 'AD');
    assert.equal(ad.adFrom, bs.adFrom);
    assert.equal(ad.adTo, bs.adTo);
    assert.equal(ad.bsRangeLabel, 'Magh 2082 BS');
  });

  test('an AD window stays AD-first and carries no invented BS scalars', () => {
    const window = resolveReportingWindow({ from: '2025-04-14', to: '2025-06-30' }, MONTHS);
    assert.equal(window.calendar, 'AD');
    assert.equal(window.adFrom, '2025-04-14');
    assert.equal(window.adTo, '2025-06-30');
    assert.equal(window.bsFrom, null);
    assert.equal(window.bsTo, null);
    assert.equal(window.bsYear, null);
    assert.equal(window.bsMonth, null);
    assert.equal(window.bsQuarter, null);
    assert.equal(window.bsRangeLabel, 'Baisakh 2082 BS – Ashad 2082 BS');
  });

  test('asOf is a one-day window', () => {
    const window = resolveReportingWindow({ asOf: '2025-04-20' }, MONTHS);
    assert.equal(window.adFrom, '2025-04-20');
    assert.equal(window.adTo, '2025-04-20');
    assert.equal(window.label, 'As of 2025-04-20');
    assert.equal(window.bsRangeLabel, 'Baisakh 2082 BS');
  });
});

describe('BS reporting window — refusals are 400-shaped, never empty results', () => {
  test('a month outside the seeded calendar names the seeding screen', () => {
    assert.equal(codeOf(() => resolveReportingWindow({ bsMonth: '2086-04' }, MONTHS)), 'BS_PERIOD_NOT_SEEDED');
    assert.throws(
      () => resolveReportingWindow({ bsMonth: '2086-04' }, MONTHS),
      /BS month 2086-04 is not in the seeded BS calendar[\s\S]*BS Calendar Utility/
    );
  });

  test('an unseeded quarter and fiscal year refuse the same way', () => {
    assert.equal(codeOf(() => resolveReportingWindow({ bsQuarter: '2086-Q1' }, MONTHS)), 'BS_PERIOD_NOT_SEEDED');
    assert.equal(
      codeOf(() => resolveReportingWindow({ bsFiscalYear: '2086-87' }, MONTHS)),
      'BS_PERIOD_NOT_SEEDED'
    );
    assert.match(bsMonthCoverageLabel(MONTHS), /BS 2082-01 to 2083-12/);
    assert.equal(bsMonthCoverageLabel([]), 'No BS months are seeded yet.');
  });

  test('malformed selectors are named as such', () => {
    assert.equal(codeOf(() => resolveReportingWindow({ bsMonth: '2082/04' }, MONTHS)), 'INVALID_BS_MONTH');
    assert.equal(codeOf(() => resolveReportingWindow({ bsMonth: '2082-13' }, MONTHS)), 'INVALID_BS_MONTH');
    assert.equal(codeOf(() => resolveReportingWindow({ bsQuarter: '2082-Q5' }, MONTHS)), 'INVALID_BS_QUARTER');
    // A BS fiscal year is always year-(year+1): 2082-84 cannot exist.
    assert.equal(
      codeOf(() => resolveReportingWindow({ bsFiscalYear: '2082-84' }, MONTHS)),
      'INVALID_BS_FISCAL_YEAR'
    );
  });

  test('two window selectors in one request are refused', () => {
    assert.equal(
      codeOf(() => resolveReportingWindow({ bsMonth: '2082-04', from: '2025-04-14' }, MONTHS)),
      'CONFLICTING_WINDOW'
    );
    assert.equal(
      codeOf(() => resolveReportingWindow({ asOf: '2025-04-14', from: '2025-04-01' }, MONTHS)),
      'CONFLICTING_WINDOW'
    );
  });

  test('an AD range must be complete, real and ordered', () => {
    assert.equal(codeOf(() => resolveReportingWindow({ from: '2025-04-14' }, MONTHS)), 'INCOMPLETE_RANGE');
    assert.equal(
      codeOf(() => resolveReportingWindow({ from: '2025-04-14', to: '2025-04-01' }, MONTHS)),
      'RANGE_REVERSED'
    );
    assert.equal(
      codeOf(() => resolveReportingWindow({ from: '2026-02-30', to: '2026-03-01' }, MONTHS)),
      'INVALID_DATE'
    );
    assert.equal(codeOf(() => resolveReportingWindow({}, MONTHS)), 'EMPTY_WINDOW');
    assert.equal(isIsoDate('2024-02-29'), true);
    assert.equal(isIsoDate('2026-02-29'), false);
  });
});

describe('BS reporting window — the company calendar switch', () => {
  test('dual_date_enabled = FALSE refuses BS selectors instead of ignoring them', () => {
    assert.equal(
      codeOf(() => resolveReportingWindow({ bsMonth: '2082-04', dualDateEnabled: false }, MONTHS)),
      'DUAL_DATE_DISABLED'
    );
    assert.throws(
      () => resolveReportingWindow({ bsQuarter: '2082-Q1', dualDateEnabled: false }, MONTHS),
      /Dual-date reporting is disabled for this company/
    );
  });

  test('an AD-only tenant still reads its AD window', () => {
    const window = resolveReportingWindow(
      { from: '2025-04-14', to: '2025-04-30', dualDateEnabled: false },
      []
    );
    assert.equal(window.calendar, 'AD');
    assert.equal(window.adFrom, '2025-04-14');
  });

  test('calendar=AD bypasses the month dimension entirely', () => {
    const window = resolveReportingWindow({ calendar: 'AD', from: '2025-04-14', to: '2025-04-30' }, []);
    assert.equal(window.adFrom, '2025-04-14');
    assert.equal(window.bsRangeLabel, null);
    assert.equal(
      codeOf(() => resolveReportingWindow({ calendar: 'AD', bsMonth: '2082-04' }, MONTHS)),
      'CONFLICTING_WINDOW'
    );
  });

  test('settings fall back to the documented Nepal defaults', () => {
    assert.deepEqual(normalizeCompanyCalendarSettings({}), {
      dualDateEnabled: true,
      defaultCalendar: 'BS',
      businessTimeZone: 'Asia/Kathmandu',
    });
    assert.deepEqual(
      normalizeCompanyCalendarSettings({
        dualDateEnabled: false,
        defaultCalendar: 'ad',
        businessTimeZone: 'Europe/London',
      }),
      { dualDateEnabled: false, defaultCalendar: 'AD', businessTimeZone: 'Europe/London' }
    );
    // A bogus zone can never reach the formatter, and business dates stay Nepal's.
    assert.equal(normalizeCompanyCalendarSettings({ businessTimeZone: 'Mars/Olympus' }).businessTimeZone, 'Asia/Kathmandu');
    assert.equal(normalizeCompanyCalendarSettings({ defaultCalendar: 'nepali' }).defaultCalendar, 'BS');
  });

  test('the request parser rejects a calendar it does not know', () => {
    assert.deepEqual(parseReportingWindowQuery({ bsMonth: ['2082-04'], calendar: 'bs' }), {
      calendar: 'BS',
      from: null,
      to: null,
      asOf: null,
      bsMonth: '2082-04',
      bsQuarter: null,
      bsFiscalYear: null,
    });
    assert.equal(codeOf(() => parseReportingWindowQuery({ calendar: 'nepali' })), 'INVALID_CALENDAR');
  });
});

describe('BS reporting window — canonical query string', () => {
  test('parameters are emitted in the documented order, empty values dropped', () => {
    assert.equal(
      buildReportingQuery({
        limit: 50,
        from: '2025-04-14',
        branchId: 'BR-1',
        bsMonth: '2082-04',
        q: '',
        status: 'POSTED',
      }),
      'branchId=BR-1&bsMonth=2082-04&from=2025-04-14&status=POSTED&limit=50'
    );
  });

  test('an unknown filter is passed through after the known ones, never dropped', () => {
    assert.deepEqual(orderReportingQuery({ view: 'grid', somethingNew: 'x', fy: 'FY-1' }), [
      ['fy', 'FY-1'],
      ['view', 'grid'],
      ['somethingNew', 'x'],
    ]);
  });
});
