/**
 * A register's applied scope lives in the URL, so a finding can be sent.
 *
 * The helpers are pure reads and one `replaceState` write; these pins keep the
 * two properties the screens depend on:
 *
 *   1. READING IS TOTAL — any value a hand-edited or truncated link carries
 *      falls back to "no filter" rather than reaching a read the server would
 *      reject (a half-date, a date in another format, blanks).
 *   2. WRITING IS SHRINKING — a cleared filter deletes its param instead of
 *      leaving `?from=` behind, and params owned by another screen survive, so
 *      two registers can each own a shareable link.
 *
 * Source-level only: no DB, no browser.
 */
import { test, describe } from 'node:test';
import assert from 'node:assert/strict';
import {
  readReportFilterUrl,
  reportFilterSearch,
  REPORT_BRANCH_PARAM,
  REPORT_FROM_PARAM,
  REPORT_QUERY_PARAM,
  REPORT_TO_PARAM,
  REPORT_TYPE_PARAM,
  resolveBranchParam,
} from '../client/src/utils/reportFilterUrl';

describe('report filter URL state', () => {
  test('reads the branch, period, family and search a link carries', () => {
    const state = readReportFilterUrl(
      '?branch=BRH01&from=2026-07-17&to=2027-07-16&type=VENDOR_PAYMENT&q=BP-KTM-1'
    );
    assert.deepEqual(state, {
      branchId: 'BRH01',
      fromDate: '2026-07-17',
      toDate: '2027-07-16',
      sourceType: 'VENDOR_PAYMENT',
      query: 'BP-KTM-1',
    });
  });

  test('a missing or malformed value becomes "no filter", never a bad date', () => {
    const state = readReportFilterUrl('?from=yesterday&to=2026-12&branch=%20%20&q=%20BP-1%20');
    assert.equal(state.fromDate, '', 'a non-ISO start must not reach the read');
    assert.equal(state.toDate, '', 'a truncated day must not reach the read');
    assert.equal(state.branchId, '', 'whitespace is not a branch');
    assert.equal(state.query, 'BP-1', 'a shared search is trimmed, not dropped');
  });

  test('writing deletes empty filters and keeps params owned by other screens', () => {
    const search = reportFilterSearch(
      { branchId: 'KTM', fromDate: '', toDate: '2026-12-02', sourceType: '', query: 'BP-1' },
      '?tab=day-book&branch=OLD&from=2020-01-01'
    );
    const params = new URLSearchParams(search);
    assert.equal(params.get(REPORT_BRANCH_PARAM), 'KTM', 'the applied branch replaces the stale one');
    assert.equal(params.get(REPORT_FROM_PARAM), null, 'a cleared start leaves no param behind');
    assert.equal(params.get(REPORT_TO_PARAM), '2026-12-02');
    assert.equal(params.get(REPORT_TYPE_PARAM), null, 'a cleared family leaves no param behind');
    assert.equal(params.get(REPORT_QUERY_PARAM), 'BP-1');
    assert.equal(params.get('tab'), 'day-book', 'another screen\'s param survives');
  });

  test('a branch param resolves by id or by the code a person writes', () => {
    const branches = [
      { id: 'BR-KTM', code: 'KTM' },
      { id: 'BR-PKR', code: 'PKR' },
    ];
    assert.equal(resolveBranchParam('BR-PKR', branches), 'BR-PKR', 'an id is already canonical');
    assert.equal(resolveBranchParam('ktm', branches), 'BR-KTM', 'a lowercase code resolves');
    assert.equal(resolveBranchParam('  PKR  ', branches), 'BR-PKR', 'surrounding space is ignored');
    assert.equal(resolveBranchParam('', branches), '', 'an absent param is not a branch');
    assert.equal(
      resolveBranchParam('NOPE', branches),
      '',
      'an unknown branch falls back to the screen default instead of a refused read'
    );
  });

  test('a scope round-trips through the query string unchanged', () => {
    const scope = {
      branchId: 'BRH01',
      fromDate: '2026-07-17',
      toDate: '2027-07-16',
      sourceType: 'VENDOR_PAYMENT',
      query: 'BP-KTM-202612020001',
    };
    assert.deepEqual(readReportFilterUrl(reportFilterSearch(scope)), scope);
    assert.equal(
      reportFilterSearch({ branchId: '', fromDate: '', toDate: '', sourceType: '', query: '' }, '?branch=KTM&q=x'),
      '',
      'clearing every filter leaves a bare query string, not "?"'
    );
  });
});
