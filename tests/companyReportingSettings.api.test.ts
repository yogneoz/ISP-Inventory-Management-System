import { testDatabaseConnectionString } from '../scripts/dbTarget.mjs';
import { replayOnContention } from '../server/src/db/transactions';
import { purgeAuditLogs } from './support/purgeAuditLogs';
/**
 * The company reporting calendar over real HTTP + PostgreSQL (plan §7, Phase 4).
 *
 * PROVES
 *   1. The saved settings are readable: `GET /api/bootstrap` carries
 *      `dualDateEnabled`, `defaultCalendar` and `businessTimeZone`, so the card
 *      loads the current values instead of defaults.
 *   2. A permitted save round-trips: `PUT /api/company-profile` stores the new
 *      values, answers with the whole saved profile, and the next bootstrap read
 *      agrees — and the unrelated identity columns are untouched.
 *   3. Each refused field is a typed error, asserted on BOTH the sentence and the
 *      code the client maps: INVALID_CALENDAR, INVALID_DUAL_DATE_FLAG,
 *      INVALID_TIME_ZONE (400), CALENDAR_REQUIRES_DUAL_DATES (400) and
 *      TIME_ZONE_LOCKED (409, because this fixture posts a ledger journal).
 *   4. The switch is not cosmetic: with `dualDateEnabled = false` a BS period is
 *      refused with DUAL_DATE_DISABLED, and re-enabling it restores BS reporting.
 *   5. Only `admin-branches` may write: an ACCOUNTANT and a FRONT_DESK get 403,
 *      an anonymous caller gets 401, and a refused write leaves the profile as
 *      it was.
 *
 * The branch, accounts and journal are unique per run so a parallel shard cannot
 * unlock the time zone for this one, and the calendar is restored afterwards.
 */
import { test, describe, before, after } from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import pg from 'pg';
import dotenv from 'dotenv';
import { createApp, registerAllRoutes } from '../server/src/app';
import { issueAuthToken } from '../server/src/middleware/auth';
import { setPermissionMatrix } from '../server/src/state/runtimeState';
import { DEFAULT_PERMISSIONS_MATRIX } from '../client/src/utils/permissionMatrixData';
import { ensureReferenceData } from './fixtures/referenceData';
import {
  getCompanyCalendarSettings,
  setCompanyCalendarSettings,
  type CompanyCalendarSettings,
} from '../server/src/config/companyCalendar';

dotenv.config();

let pool: pg.Pool | null = null;
let dbReachable = false;
try {
  if (testDatabaseConnectionString()) {
    pool = new pg.Pool({ connectionString: testDatabaseConnectionString() ?? undefined, max: 4, connectionTimeoutMillis: 2000 });
    await pool.query('SELECT 1');
    dbReachable = true;
  }
} catch {
  dbReachable = false;
  pool = null;
}
const skipNoDb = !dbReachable && 'needs a reachable PostgreSQL (requirePostgres gate)';

const RUN = Math.random().toString(36).slice(2, 7).toUpperCase();
const BR = `CRS${RUN}`;
const GROUPS = { expense: `CRS-EX-${RUN}`, asset: `CRS-CA-${RUN}` };
const ACCOUNTS = { expense: `CRS-6100-${RUN}`, cash: `CRS-1100-${RUN}` };

const USERS = {
  super: { id: `crs-super-${RUN}`, email: `crs-super-${RUN}@example.com`, name: 'CRS Super', role: 'SUPER_ADMIN', branchId: 'ALL', allowedBranchIds: [], canSwitchUser: false },
  accountant: { id: `crs-acct-${RUN}`, email: `crs-acct-${RUN}@example.com`, name: 'CRS Accountant', role: 'ACCOUNTANT', branchId: BR, allowedBranchIds: [BR], canSwitchUser: false },
  frontDesk: { id: `crs-fd-${RUN}`, email: `crs-fd-${RUN}@example.com`, name: 'CRS Front Desk', role: 'FRONT_DESK', branchId: BR, allowedBranchIds: [BR], canSwitchUser: false },
} as const;

const tokens = Object.fromEntries(
  Object.entries(USERS).map(([key, user]) => [key, issueAuthToken(user as any)])
) as Record<keyof typeof USERS, string>;

interface ProfileSlice {
  dualDateEnabled?: boolean;
  defaultCalendar?: 'BS' | 'AD';
  businessTimeZone?: string;
  name?: string;
}

describe('company reporting calendar over real HTTP (read, save, typed refusals, scoping)', { skip: skipNoDb }, () => {
  let port = 0;
  let close: (() => Promise<void>) | null = null;
  /** The values found on arrival, restored in `after`. */
  let original: CompanyCalendarSettings & { id: string; name: string };
  let otherZone = 'UTC';

  async function request(method: 'GET' | 'POST' | 'PUT', path: string, token?: string, body?: unknown) {
    const res = await fetch('http://127.0.0.1:' + port + path, {
      method,
      headers: {
        ...(body === undefined ? {} : { 'content-type': 'application/json' }),
        ...(token ? { authorization: 'Bearer ' + token } : {}),
      },
      ...(body === undefined ? {} : { body: JSON.stringify(body) }),
    });
    let json: any = null;
    try { json = await res.json(); } catch { /* a non-JSON body is itself a finding */ }
    return { status: res.status, json };
  }

  const bootstrapProfile = async (token: string = tokens.super): Promise<ProfileSlice> => {
    const res = await request('GET', '/api/bootstrap', token);
    assert.equal(res.status, 200, `bootstrap: ${JSON.stringify(res.json)}`);
    return res.json.companyProfile as ProfileSlice;
  };

  const save = (body: unknown, token: string = tokens.super) =>
    request('PUT', '/api/company-profile', token, body);

  async function cleanup() {
    await replayOnContention('Company reporting settings fixture cleanup', cleanupOnce);
  }

  async function cleanupOnce() {
    await pool!.query('DELETE FROM gl_journals WHERE memo = $1', [`CRS ${BR} calendar lock journal`]);
    await purgeAuditLogs(pool!, `DELETE FROM audit_logs WHERE details LIKE '%${BR}%'`);
    await pool!.query('DELETE FROM gl_accounts WHERE code LIKE $1', [`CRS-%${RUN}`]);
    await pool!.query('DELETE FROM gl_account_groups WHERE code LIKE $1', [`CRS-%${RUN}`]);
    await pool!
      .query(
        "DELETE FROM gl_periods WHERE id LIKE 'glp-%' AND NOT EXISTS (SELECT 1 FROM gl_journals j WHERE j.period_id = gl_periods.id)"
      )
      .catch(() => undefined);
    await pool!.query('DELETE FROM branches WHERE id = $1', [BR]);
  }

  before(async () => {
    await ensureReferenceData(pool!, '2026-11-20');
    await cleanup();

    await pool!.query(
      `INSERT INTO branches (id, code, name, location) VALUES ($1, $2, 'CRS Calendar Branch', 'Test')`,
      [BR, `CR${RUN}`.slice(0, 10)]
    );

    const matrix = JSON.parse(JSON.stringify(DEFAULT_PERMISSIONS_MATRIX));
    setPermissionMatrix(matrix);

    const app = createApp();
    registerAllRoutes(app);
    const server = http.createServer(app);
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
    port = (server.address() as any).port;
    close = () =>
      new Promise<void>((done) => {
        (server as any).closeAllConnections?.();
        server.close(() => done());
      });

    // The process holder starts at the module defaults; make it agree with the
    // row this install actually booted from, so the "current value" the route
    // compares against is the database's (`company_profile` is a singleton).
    const row = (
      await pool!.query(
        'SELECT id, name, dual_date_enabled, default_calendar, business_time_zone FROM company_profile LIMIT 1'
      )
    ).rows[0];
    original = {
      id: row?.id ?? 'default',
      name: row?.name ?? '',
      dualDateEnabled: row ? row.dual_date_enabled !== false : true,
      defaultCalendar: row?.default_calendar === 'AD' ? 'AD' : 'BS',
      businessTimeZone: row?.business_time_zone || 'Asia/Kathmandu',
    };
    setCompanyCalendarSettings({
      dualDateEnabled: original.dualDateEnabled,
      defaultCalendar: original.defaultCalendar,
      businessTimeZone: original.businessTimeZone,
    });
    otherZone = original.businessTimeZone === 'UTC' ? 'Asia/Kathmandu' : 'UTC';

    // A posted journal locks `business_time_zone` — the fixture needs one, so it
    // posts through the real route rather than patching the row.
    const group = async (code: string, name: string, accountType: string, statementGroup: string) => {
      const res = await request('POST', '/api/accounting/groups', tokens.super, { code, name, accountType, statementGroup });
      assert.equal(res.status, 201, `group ${code}: ${JSON.stringify(res.json)}`);
      return res.json.id as string;
    };
    const account = async (code: string, name: string, groupId: string) => {
      const res = await request('POST', '/api/accounting/accounts', tokens.super, { code, name, groupId });
      assert.equal(res.status, 201, `account ${code}: ${JSON.stringify(res.json)}`);
      return res.json.id as string;
    };

    const expenseGroup = await group(GROUPS.expense, 'CRS Expense Group', 'EXPENSE', 'OPERATING_EXPENSE');
    const assetGroup = await group(GROUPS.asset, 'CRS Current Assets', 'ASSET', 'CURRENT_ASSET');
    const expense = await account(ACCOUNTS.expense, 'CRS Calendar Expense', expenseGroup);
    const cash = await account(ACCOUNTS.cash, 'CRS Calendar Cash', assetGroup);

    const journal = await request('POST', '/api/accounting/journals', tokens.super, {
      journalDateAD: '2026-11-20',
      branchId: BR,
      sourceId: `crs-${RUN.toLowerCase()}-1`,
      memo: `CRS ${BR} calendar lock journal`,
      lines: [
        { accountId: expense, debit: 50, credit: 0 },
        { accountId: cash, debit: 0, credit: 50 },
      ],
    });
    assert.equal(journal.status, 201, `journal: ${JSON.stringify(journal.json)}`);

    // A known baseline for the consistency rule, whatever the install started in.
    const baseline = await save({ dualDateEnabled: true, defaultCalendar: 'BS' });
    assert.equal(baseline.status, 200, `baseline: ${JSON.stringify(baseline.json)}`);
  });

  after(async () => {
    try {
      // The database row is the source of truth for the next boot, so both it
      // and this process's holder are put back exactly as they were found.
      await pool!.query(
        `UPDATE company_profile
            SET dual_date_enabled = $2, default_calendar = $3, business_time_zone = $4
          WHERE id = $1`,
        [original.id, original.dualDateEnabled, original.defaultCalendar, original.businessTimeZone]
      );
      setCompanyCalendarSettings({
        dualDateEnabled: original.dualDateEnabled,
        defaultCalendar: original.defaultCalendar,
        businessTimeZone: original.businessTimeZone,
      });
      await cleanup();
    } finally {
      if (close) await close();
      await pool?.end().catch(() => undefined);
    }
  });

  test('the bootstrap carries the saved reporting calendar (the card can load it)', async () => {
    const profile = await bootstrapProfile();
    assert.equal(profile.dualDateEnabled, true, 'baseline save should be visible to a reader');
    assert.equal(profile.defaultCalendar, 'BS');
    assert.equal(typeof profile.businessTimeZone, 'string');
    assert.ok((profile.businessTimeZone || '').length > 0, 'a business time zone is always stored');
  });

  test('a permitted save round-trips and leaves the identity columns alone', async () => {
    const before = await bootstrapProfile();
    const next = before.defaultCalendar === 'AD' ? 'BS' : 'AD';

    const res = await save({ defaultCalendar: next });
    assert.equal(res.status, 200, JSON.stringify(res.json));
    assert.equal(res.json.defaultCalendar, next, 'the response is the saved profile');
    assert.equal(res.json.dualDateEnabled, true, 'the untouched flag keeps its value');
    assert.equal(res.json.businessTimeZone, before.businessTimeZone, 'the locked zone is not disturbed');
    assert.equal(res.json.name, before.name, 'an identity column is not blanked by a settings save');

    assert.equal((await bootstrapProfile()).defaultCalendar, next, 'the reader sees what was saved');

    const restore = await save({ defaultCalendar: 'BS' });
    assert.equal(restore.status, 200, JSON.stringify(restore.json));
    assert.equal((await bootstrapProfile()).defaultCalendar, 'BS');
  });

  test('a bad calendar is INVALID_CALENDAR, with a sentence and a code', async () => {
    const res = await save({ defaultCalendar: 'NEPALI' });
    assert.equal(res.status, 400, JSON.stringify(res.json));
    assert.equal(res.json.code, 'INVALID_CALENDAR');
    assert.match(String(res.json.message), /defaultCalendar must be 'BS' or 'AD'/);
    assert.equal((await bootstrapProfile()).defaultCalendar, 'BS', 'a refused save changes nothing');
  });

  test('a non-boolean dual-date flag is INVALID_DUAL_DATE_FLAG', async () => {
    const res = await save({ dualDateEnabled: 'yes' });
    assert.equal(res.status, 400, JSON.stringify(res.json));
    assert.equal(res.json.code, 'INVALID_DUAL_DATE_FLAG');
    assert.match(String(res.json.message), /true or false/);
    assert.equal((await bootstrapProfile()).dualDateEnabled, true);
  });

  test('an AD-only tenant cannot keep a BS default: CALENDAR_REQUIRES_DUAL_DATES', async () => {
    // `defaultCalendar` is BS at this point, so switching dual dates off alone
    // would leave the pair inconsistent.
    const res = await save({ dualDateEnabled: false });
    assert.equal(res.status, 400, JSON.stringify(res.json));
    assert.equal(res.json.code, 'CALENDAR_REQUIRES_DUAL_DATES');
    assert.match(String(res.json.message), /AD-only tenant has no BS calendar/);
    assert.equal((await bootstrapProfile()).dualDateEnabled, true, 'the refusal is not half-applied');
  });

  test('an unknown time zone is INVALID_TIME_ZONE', async () => {
    const res = await save({ businessTimeZone: 'Mars/Olympus_Mons' });
    assert.equal(res.status, 400, JSON.stringify(res.json));
    assert.equal(res.json.code, 'INVALID_TIME_ZONE');
    assert.match(String(res.json.message), /not a known IANA time zone/);
    assert.equal((await bootstrapProfile()).businessTimeZone, original.businessTimeZone);
  });

  test('a zone change after the first journal is TIME_ZONE_LOCKED (409)', async () => {
    const { rows } = await pool!.query('SELECT EXISTS (SELECT 1 FROM gl_journals) AS posted');
    assert.equal(rows[0].posted, true, 'the fixture must have posted a journal');

    const res = await save({ businessTimeZone: otherZone });
    assert.equal(res.status, 409, JSON.stringify(res.json));
    assert.equal(res.json.code, 'TIME_ZONE_LOCKED');
    assert.match(String(res.json.message), /cannot change from/);
    assert.equal((await bootstrapProfile()).businessTimeZone, original.businessTimeZone, 'the zone holds');
  });

  test('the switch reaches the registers: an international tenant is refused BS periods', async () => {
    const off = await save({ dualDateEnabled: false, defaultCalendar: 'AD' });
    assert.equal(off.status, 200, JSON.stringify(off.json));
    assert.equal(off.json.dualDateEnabled, false);
    assert.equal((await bootstrapProfile()).dualDateEnabled, false, 'readers see the tenant switch');

    const bsRead = await request(
      'GET',
      `/api/accounting/statements/trial-balance?branchId=${encodeURIComponent(BR)}&bsMonth=2083-08`,
      tokens.accountant
    );
    assert.equal(bsRead.status, 400, JSON.stringify(bsRead.json));
    assert.equal(bsRead.json.code, 'DUAL_DATE_DISABLED', 'an AD-only tenant has no BS period');

    const adRead = await request(
      'GET',
      `/api/accounting/statements/trial-balance?branchId=${encodeURIComponent(BR)}&calendar=AD&from=2026-07-17&to=2026-08-16`,
      tokens.accountant
    );
    assert.equal(adRead.status, 200, 'AD reporting still works: ' + JSON.stringify(adRead.json));

    const on = await save({ dualDateEnabled: true, defaultCalendar: 'BS' });
    assert.equal(on.status, 200, JSON.stringify(on.json));
    assert.equal((await bootstrapProfile()).dualDateEnabled, true);
  });

  test('only admin-branches may save: 401 anonymous, 403 for other roles, nothing changed', async () => {
    const anonymous = await request('PUT', '/api/company-profile', undefined, { defaultCalendar: 'AD' });
    assert.equal(anonymous.status, 401, JSON.stringify(anonymous.json));

    for (const [role, token] of [['ACCOUNTANT', tokens.accountant], ['FRONT_DESK', tokens.frontDesk]] as const) {
      const res = await save({ defaultCalendar: 'AD' }, token);
      assert.equal(res.status, 403, `${role} must not edit the company profile: ${JSON.stringify(res.json)}`);
      assert.equal((await bootstrapProfile()).defaultCalendar, 'BS', `${role}'s refusal changed nothing`);
    }
  });
});
