import { testDatabaseConnectionString } from '../scripts/dbTarget.mjs';
import { purgeAuditLogs } from './support/purgeAuditLogs';
/**
 * Accounting ledger API — real Express app against real PostgreSQL.
 *
 * This is the gate for slice 1 of the accounting plan. It drives the actual
 * routes (not repositories or handlers in isolation) because four failures are
 * invisible to unit tests:
 *
 *   1. CHART — a group with a statement mapping outside its account type, a
 *      control account without a subledger, and a duplicate posting default must
 *      all be refused, while a valid chart round-trips with its mapping.
 *   2. POSTING — a manual journal must be balanced, one-sided and use active
 *      accounts. The successful posting writes header, lines and subledger
 *      entries together, with a durable journal number and an audit row.
 *   3. PERIOD — a closed month refuses the posting with 409 and writes nothing;
 *      reopening the same period allows it again.
 *   4. RECONCILIATION — the control account's GL balance must equal its
 *      subledger, and a deliberately altered subledger row must show a
 *      difference (so a hard-coded `difference: 0` cannot pass).
 *
 * Branch scope and permission gates are exercised on the same routes: a branch
 * accountant cannot read or post another branch, an empty-scope account gets an
 * empty ledger, and `gl-view`/`gl-post`/`gl-reverse`/`gl-close` are enforced independently.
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
import { ensureBsDayRecords, ensureReferenceData } from './fixtures/referenceData';

dotenv.config();

let pool: pg.Pool | null = null;
let dbReachable = false;
try {
  if (testDatabaseConnectionString()) {
    pool = new pg.Pool({ connectionString: testDatabaseConnectionString() ?? undefined, max: 3, connectionTimeoutMillis: 2000 });
    await pool.query('SELECT 1');
    dbReachable = true;
  }
} catch {
  dbReachable = false;
  pool = null;
}
const skipNoDb = !dbReachable && 'needs a reachable PostgreSQL (requirePostgres gate)';

const BR = 'BRH01';
const WH = 'WH001';
/** A fixed month inside the seeded 2083-84 fiscal year (2026-07-17..2027-07-16). */
const JOURNAL_DATE = '2026-08-15';
const PERIOD_KEY = '2026-08';
const TEST_TAG = 'ACC TEST';
let journalDateBS = '';

const USERS = {
  super: { id: 'acc-super', email: 'acc-super@example.com', name: 'ACC Super', role: 'SUPER_ADMIN', branchId: 'ALL', allowedBranchIds: [], canSwitchUser: false },
  accountant: { id: 'acc-accountant', email: 'acc-accountant@example.com', name: 'ACC Accountant', role: 'ACCOUNTANT', branchId: BR, allowedBranchIds: [BR], canSwitchUser: false },
  auditor: { id: 'acc-auditor', email: 'acc-auditor@example.com', name: 'ACC Auditor', role: 'AUDITOR', branchId: BR, allowedBranchIds: [BR], canSwitchUser: false },
  noView: { id: 'acc-frontdesk', email: 'acc-frontdesk@example.com', name: 'ACC Front Desk', role: 'FRONT_DESK', branchId: BR, allowedBranchIds: [BR], canSwitchUser: false },
  empty: { id: 'acc-empty', email: 'acc-empty@example.com', name: 'ACC Empty', role: 'ACCOUNTANT', branchId: '', allowedBranchIds: [], canSwitchUser: false },
} as const;

const tokens = Object.fromEntries(
  Object.entries(USERS).map(([key, user]) => [key, issueAuthToken(user as any)])
) as Record<keyof typeof USERS, string>;

interface AccountFixture {
  groupAsset: string;
  cash: string;
  bank: string;
  receivable: string;
  payable: string;
  sales: string;
  expense: string;
}

describe('accounting ledger API (real HTTP + PostgreSQL)', { skip: skipNoDb }, () => {
  let port = 0;
  let close: (() => Promise<void>) | null = null;
  const accounts = {} as AccountFixture;

  async function request(
    method: 'GET' | 'POST' | 'PATCH' | 'DELETE',
    path: string,
    token?: string,
    body?: unknown
  ) {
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

  const get = (path: string, token?: string) => request('GET', path, token);
  const post = (path: string, token: string | undefined, body: unknown) => request('POST', path, token, body);
  const patch = (path: string, token: string | undefined, body: unknown) => request('PATCH', path, token, body);

  /**
   * INTER_BRANCH_CLEARING is the one posting role with no posting path. The
   * seeded chart now carries it, so a test that needs a free role borrows it
   * from the seeded holder and hands it back afterwards instead of depending on
   * an unassigned role the chart happens to leave loose.
   */
  async function releaseRole(role: string): Promise<{ id: string; postingRole: string } | null> {
    const list = await get('/api/accounting/accounts?includeInactive=1', tokens.super);
    const holder = (list.json as any[]).find((account) => account.postingRole === role);
    if (!holder) return null;
    const cleared = await patch('/api/accounting/accounts/' + holder.id, tokens.super, { postingRole: null });
    assert.equal(cleared.status, 200, JSON.stringify(cleared.json));
    return { id: holder.id, postingRole: role };
  }

  async function restoreRole(holder: { id: string; postingRole: string } | null): Promise<void> {
    if (!holder) return;
    const restored = await patch('/api/accounting/accounts/' + holder.id, tokens.super, {
      postingRole: holder.postingRole,
    });
    assert.equal(restored.status, 200, JSON.stringify(restored.json));
  }
  const del = (path: string, token: string | undefined) => request('DELETE', path, token);

  async function createGroup(code: string, name: string, accountType: string, statementGroup: string) {
    const res = await post('/api/accounting/groups', tokens.super, { code, name, accountType, statementGroup });
    assert.equal(res.status, 201, `group ${code}: ${JSON.stringify(res.json)}`);
    return res.json.id as string;
  }

  async function createAccount(input: Record<string, unknown>) {
    const res = await post('/api/accounting/accounts', tokens.super, input);
    assert.equal(res.status, 201, `account ${String(input.code)}: ${JSON.stringify(res.json)}`);
    return res.json.id as string;
  }

  function line(accountId: string, debit: number, credit: number, extra: Record<string, unknown> = {}) {
    return { accountId, debit, credit, ...extra };
  }

  before(async () => {
    const reference = await ensureReferenceData(pool!, JOURNAL_DATE);
    journalDateBS = `${reference.bsDate} BS`;
    // Later tests post in September; seed its boundaries and voucher days so
    // the dual-date period/journal write succeeds on a schema-only database.
    await ensureBsDayRecords(pool!, [
      '2026-09-01',
      '2026-09-10',
      '2026-09-11',
      '2026-09-30',
    ]);
    // FK order: journals cascade lines/subledger; periods then accounts/groups.
    await pool!.query(
      "DELETE FROM gl_journals WHERE reversal_of_id IN (SELECT id FROM gl_journals WHERE source_id LIKE 'ACC-TEST-%' OR memo LIKE '%ACC TEST%')"
    );
    await pool!.query(
      "DELETE FROM gl_journals WHERE source_id LIKE 'ACC-TEST-%' OR memo LIKE '%ACC TEST%'"
    );
    await pool!.query("DELETE FROM gl_periods WHERE period_key = $1 AND id LIKE 'glp-%'", [PERIOD_KEY]);
    await pool!.query("DELETE FROM gl_accounts WHERE code LIKE 'ATC-%'");
    await pool!.query("DELETE FROM gl_account_groups WHERE code LIKE 'ATC-%'");
    await pool!.query("DELETE FROM accounting_deletion_archives WHERE reason LIKE 'ACC TEST%'");
    await purgeAuditLogs(pool!, "DELETE FROM audit_logs WHERE details LIKE '%ACC TEST%' OR details LIKE '%ATC-%'");

    const matrix = JSON.parse(JSON.stringify(DEFAULT_PERMISSIONS_MATRIX));
    setPermissionMatrix(matrix);

    const app = createApp();
    registerAllRoutes(app);
    const server = http.createServer(app);
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
    port = (server.address() as any).port;
    close = () => new Promise<void>((done) => {
      (server as any).closeAllConnections?.();
      server.close(() => done());
    });

    accounts.groupAsset = await createGroup('ATC-1000', 'ACC Current Assets', 'ASSET', 'CURRENT_ASSET');

    // The reference-data fixture seeds the default chart (the same chart a
    // fresh install gets at boot). Use those posting defaults for posting and
    // reconciliation instead of creating a second account for the same role,
    // which the unique posting-role index would correctly refuse.
    const seeded = await get('/api/accounting/posting-defaults', tokens.super);
    assert.equal(seeded.status, 200, JSON.stringify(seeded.json));
    accounts.cash = seeded.json.defaults.CASH.accountId;
    accounts.bank = seeded.json.defaults.BANK.accountId;
    accounts.receivable = seeded.json.defaults.AR_CONTROL.accountId;
    accounts.payable = seeded.json.defaults.AP_CONTROL.accountId;
    accounts.sales = seeded.json.defaults.SALES.accountId;

    accounts.expense = await createAccount({
      code: 'ATC-5000', name: 'ACC Office Expense', groupId: await createGroup('ATC-5000', 'ACC Expenses', 'EXPENSE', 'OPERATING_EXPENSE'),
    });
  });

  after(async () => {
    if (close) await close();
    setPermissionMatrix({});
    if (pool) {
      await pool.query(
        "DELETE FROM gl_journals WHERE reversal_of_id IN (SELECT id FROM gl_journals WHERE source_id LIKE 'ACC-TEST-%' OR memo LIKE '%ACC TEST%')"
      );
      await pool.query("DELETE FROM gl_journals WHERE source_id LIKE 'ACC-TEST-%' OR memo LIKE '%ACC TEST%'");
      await pool.query("DELETE FROM gl_periods WHERE period_key = $1 AND id LIKE 'glp-%'", [PERIOD_KEY]);
      await pool.query("DELETE FROM gl_accounts WHERE code LIKE 'ATC-%'");
      await pool.query("DELETE FROM gl_account_groups WHERE code LIKE 'ATC-%'");
      await pool.query("DELETE FROM accounting_deletion_archives WHERE reason LIKE 'ACC TEST%'");
      await purgeAuditLogs(pool, "DELETE FROM audit_logs WHERE details LIKE '%ACC TEST%' OR details LIKE '%ATC-%'");
      await pool.end();
    }
  });

  test('the chart round-trips groups and accounts with statement mapping and posting defaults', async () => {
    const groups = await get('/api/accounting/groups', tokens.super);
    assert.equal(groups.status, 200);
    const asset = groups.json.find((group: any) => group.code === 'ATC-1000');
    assert.equal(asset.accountType, 'ASSET');
    assert.equal(asset.statementGroup, 'CURRENT_ASSET');
    assert.equal(asset.normalBalance, 'DEBIT');

    const accountsRes = await get('/api/accounting/accounts', tokens.super);
    assert.equal(accountsRes.status, 200);
    const receivable = accountsRes.json.find((account: any) => account.postingRole === 'AR_CONTROL');
    assert.ok(receivable, 'the seeded default chart must expose the AR control account');
    assert.equal(receivable.isControl, true);
    assert.equal(receivable.subledgerType, 'CUSTOMER');
    assert.equal(receivable.statementGroup, 'CURRENT_ASSET');
    assert.equal(receivable.accountType, 'ASSET');

    const defaults = await get('/api/accounting/posting-defaults', tokens.super);
    assert.equal(defaults.status, 200);
    assert.equal(defaults.json.defaults.AR_CONTROL.accountId, accounts.receivable);
    assert.equal(defaults.json.defaults.AP_CONTROL.accountId, accounts.payable);
    assert.equal(defaults.json.defaults.CASH.accountId, accounts.cash);
    assert.equal(defaults.json.defaults.SALES.accountId, accounts.sales);
  });

  test('cash and bank ledgers are classified, may be multiple, and feed the settlement picker', async () => {
    const bank = await post('/api/accounting/accounts', tokens.super, {
      code: 'ATC-1021',
      name: 'ACC Collection Bank',
      groupId: accounts.groupAsset,
      accountKind: 'BANK',
      bankName: 'ACC Bank',
      bankBranch: 'Main',
      accountNumber: '0123456789',
      accountHolder: 'ACC Company',
      swiftCode: 'ACCSNPKA',
    });
    assert.equal(bank.status, 201, JSON.stringify(bank.json));
    assert.equal(bank.json.accountKind, 'BANK');
    assert.equal(bank.json.bankName, 'ACC Bank');
    assert.equal(bank.json.swiftCode, 'ACCSNPKA');
    assert.equal(bank.json.postingRole, null, 'an extra bank ledger must not steal the BANK default');

    const cash = await post('/api/accounting/accounts', tokens.super, {
      code: 'ATC-1011',
      name: 'ACC Petty Cash',
      groupId: accounts.groupAsset,
      accountKind: 'CASH',
    });
    assert.equal(cash.status, 201, JSON.stringify(cash.json));
    assert.equal(cash.json.accountKind, 'CASH');
    assert.equal(cash.json.postingRole, null);

    const defaults = await get('/api/accounting/posting-defaults', tokens.super);
    assert.equal(defaults.status, 200);
    assert.notEqual(defaults.json.defaults.BANK.accountId, bank.json.id);
    assert.notEqual(defaults.json.defaults.CASH.accountId, cash.json.id);

    const picker = await get('/api/accounting/settlement-accounts', tokens.super);
    assert.equal(picker.status, 200, JSON.stringify(picker.json));
    const chosenBank = picker.json.find((account: any) => account.id === bank.json.id);
    const chosenCash = picker.json.find((account: any) => account.id === cash.json.id);
    assert.ok(chosenBank, 'the extra bank ledger must be available to payments');
    assert.ok(chosenCash, 'the extra cash ledger must be available to payments');
    assert.equal(chosenBank.accountKind, 'BANK');
    assert.equal(chosenBank.bankName, 'ACC Bank');
    assert.equal(chosenCash.accountKind, 'CASH');

    const mismatched = await post('/api/accounting/accounts', tokens.super, {
      code: 'ATC-BAD5',
      name: 'ACC Mismatched Cash',
      groupId: accounts.groupAsset,
      accountKind: 'CASH',
      postingRole: 'SALES',
    });
    assert.equal(mismatched.status, 400, JSON.stringify(mismatched.json));
    assert.match(mismatched.json.message, /cash ledger.*posting role/i);

    const bankDetailsOnOther = await post('/api/accounting/accounts', tokens.super, {
      code: 'ATC-BAD6',
      name: 'ACC Bank Details On Other',
      groupId: accounts.groupAsset,
      accountKind: 'OTHER',
      bankName: 'Not A Bank Ledger',
    });
    assert.equal(bankDetailsOnOther.status, 400, JSON.stringify(bankDetailsOnOther.json));
    assert.match(bankDetailsOnOther.json.message, /bank details/i);
  });

  test('invalid chart entries are refused and change nothing', async () => {
    const badMapping = await post('/api/accounting/groups', tokens.super, {
      code: 'ATC-BAD1', name: 'ACC Bad Mapping', accountType: 'ASSET', statementGroup: 'REVENUE',
    });
    assert.equal(badMapping.status, 400);
    assert.match(badMapping.json.message, /cannot belong/i);

    const controlWithoutSubledger = await post('/api/accounting/accounts', tokens.super, {
      code: 'ATC-BAD2', name: 'ACC Bad Control', groupId: accounts.groupAsset,
      isControl: true, subledgerType: 'NONE',
    });
    assert.equal(controlWithoutSubledger.status, 400);
    assert.match(controlWithoutSubledger.json.message, /control account/i);

    const ordinaryWithSubledger = await post('/api/accounting/accounts', tokens.super, {
      code: 'ATC-BAD3', name: 'ACC Bad Ordinary', groupId: accounts.groupAsset,
      isControl: false, subledgerType: 'CUSTOMER',
    });
    assert.equal(ordinaryWithSubledger.status, 400);

    const duplicateRole = await post('/api/accounting/accounts', tokens.super, {
      code: 'ATC-BAD4', name: 'ACC Duplicate Default', groupId: accounts.groupAsset, postingRole: 'CASH',
    });
    assert.equal(duplicateRole.status, 409);

    const duplicateCode = await get('/api/accounting/accounts', tokens.super);
    assert.ok(!duplicateCode.json.some((account: any) => account.code.startsWith('ATC-BAD')));
  });

  test('a posting-default can be changed through the account PATCH', async () => {
    const holder = await releaseRole('INTER_BRANCH_CLEARING');
    try {
      const res = await patch('/api/accounting/accounts/' + accounts.expense, tokens.super, {
        postingRole: 'INTER_BRANCH_CLEARING',
      });
      assert.equal(res.status, 200, JSON.stringify(res.json));
      assert.equal(res.json.postingRole, 'INTER_BRANCH_CLEARING');
      const defaults = await get('/api/accounting/posting-defaults', tokens.super);
      assert.equal(defaults.json.defaults.INTER_BRANCH_CLEARING.accountId, accounts.expense);

      const cleared = await patch('/api/accounting/accounts/' + accounts.expense, tokens.super, { postingRole: null });
      assert.equal(cleared.status, 200, JSON.stringify(cleared.json));
      assert.equal(cleared.json.postingRole, null);
    } finally {
      await restoreRole(holder);
    }
  });

  test('chart maintenance adds, edits, retires and deletes with guards', async () => {
    const createdGroup = await post('/api/accounting/groups', tokens.super, {
      code: 'ATC-9000', name: 'ACC Vehicle Assets', accountType: 'ASSET', statementGroup: 'NON_CURRENT_ASSET', sortOrder: 30,
    });
    assert.equal(createdGroup.status, 201, JSON.stringify(createdGroup.json));
    assert.equal(createdGroup.json.id, 'glg-ATC-9000', 'new groups must follow the seeded glg-<code> id pattern');
    assert.equal(createdGroup.json.accountType, 'ASSET');
    assert.equal(createdGroup.json.statementGroup, 'NON_CURRENT_ASSET');

    const duplicateGroup = await post('/api/accounting/groups', tokens.super, {
      code: 'ATC-9000', name: 'ACC Duplicate', accountType: 'ASSET', statementGroup: 'CURRENT_ASSET',
    });
    assert.equal(duplicateGroup.status, 409, JSON.stringify(duplicateGroup.json));

    const renamedGroup = await patch('/api/accounting/groups/' + createdGroup.json.id, tokens.super, {
      name: 'ACC Motor Vehicles', sortOrder: 12,
    });
    assert.equal(renamedGroup.status, 200, JSON.stringify(renamedGroup.json));
    assert.equal(renamedGroup.json.name, 'ACC Motor Vehicles');
    assert.equal(renamedGroup.json.sortOrder, 12);

    const immutableGroup = await patch('/api/accounting/groups/' + createdGroup.json.id, tokens.super, {
      statementGroup: 'CURRENT_ASSET',
    });
    assert.equal(immutableGroup.status, 400, JSON.stringify(immutableGroup.json));
    assert.match(immutableGroup.json.message, /cannot be changed/i);

    const createdAccount = await createAccount({
      code: 'ATC-9001', name: 'ACC Delivery Van', groupId: createdGroup.json.id,
    });
    assert.equal(createdAccount, 'gla-ATC-9001', 'new accounts must follow the seeded gla-<code> id pattern');
    const roleHolder = await releaseRole('INTER_BRANCH_CLEARING');
    const editedAccount = await patch('/api/accounting/accounts/' + createdAccount, tokens.super, {
      name: 'ACC Delivery Van 2026', groupId: accounts.groupAsset, description: 'ACC TEST van',
      postingRole: 'INTER_BRANCH_CLEARING',
    });
    assert.equal(editedAccount.status, 200, JSON.stringify(editedAccount.json));
    assert.equal(editedAccount.json.name, 'ACC Delivery Van 2026');
    assert.equal(editedAccount.json.groupId, accounts.groupAsset);
    assert.equal(editedAccount.json.description, 'ACC TEST van');
    assert.equal(editedAccount.json.postingRole, 'INTER_BRANCH_CLEARING');

    const immutableAccount = await patch('/api/accounting/accounts/' + createdAccount, tokens.super, {
      code: 'ATC-9009',
    });
    assert.equal(immutableAccount.status, 400, JSON.stringify(immutableAccount.json));
    assert.match(immutableAccount.json.message, /cannot be changed/i);

    // Retiring an account clears its posting role so nothing posts to a dead default.
    const retired = await patch('/api/accounting/accounts/' + createdAccount, tokens.super, { isActive: false });
    assert.equal(retired.status, 200, JSON.stringify(retired.json));
    assert.equal(retired.json.isActive, false);
    assert.equal(retired.json.postingRole, null);
    await restoreRole(roleHolder);
    const activeList = await get('/api/accounting/accounts', tokens.super);
    assert.ok(!activeList.json.some((account: any) => account.code === 'ATC-9001'), 'inactive accounts leave the active list');
    const fullList = await get('/api/accounting/accounts?includeInactive=1', tokens.super);
    assert.ok(fullList.json.some((account: any) => account.code === 'ATC-9001'), 'includeInactive must still show the retired account');

    // An unused account can be deleted; a group with accounts cannot.
    const secondAccount = await createAccount({ code: 'ATC-9002', name: 'ACC Spare Van', groupId: createdGroup.json.id });
    const groupWithAccount = await del('/api/accounting/groups/' + createdGroup.json.id, tokens.super);
    assert.equal(groupWithAccount.status, 409, JSON.stringify(groupWithAccount.json));
    assert.match(groupWithAccount.json.message, /still has 1 account/i);

    const deletedSecond = await del('/api/accounting/accounts/' + secondAccount, tokens.super);
    assert.equal(deletedSecond.status, 200, JSON.stringify(deletedSecond.json));
    const deletedFirst = await del('/api/accounting/accounts/' + createdAccount, tokens.super);
    assert.equal(deletedFirst.status, 200, JSON.stringify(deletedFirst.json));
    const afterDelete = await get('/api/accounting/accounts?includeInactive=1', tokens.super);
    assert.ok(!afterDelete.json.some((account: any) => account.code === 'ATC-9001'), 'a deleted account is gone');

    const deletedGroup = await del('/api/accounting/groups/' + createdGroup.json.id, tokens.super);
    assert.equal(deletedGroup.status, 200, JSON.stringify(deletedGroup.json));
    assert.equal((await get('/api/accounting/groups', tokens.super)).json.some((group: any) => group.code === 'ATC-9000'), false);

    // Posted history is not configuration: it can be retired, never deleted.
    const posted = await post('/api/accounting/journals', tokens.super, {
      journalDateAD: '2026-09-10',
      branchId: BR,
      memo: 'ACC TEST chart delete guard',
      sourceId: 'ACC-TEST-CHART-DELETE',
      lines: [line(accounts.expense, 100, 0), line(accounts.cash, 0, 100)],
    });
    assert.equal(posted.status, 201, JSON.stringify(posted.json));
    const usedAccount = await del('/api/accounting/accounts/' + accounts.expense, tokens.super);
    assert.equal(usedAccount.status, 409, JSON.stringify(usedAccount.json));
    assert.match(usedAccount.json.message, /posted line/i);
    const roleAccount = await del('/api/accounting/accounts/' + accounts.cash, tokens.super);
    assert.equal(roleAccount.status, 409, JSON.stringify(roleAccount.json));
    assert.match(roleAccount.json.message, /posting role/i);

    // `gl-view` is not enough to maintain the chart.
    const auditorWrite = await del('/api/accounting/accounts/' + accounts.expense, tokens.auditor);
    assert.equal(auditorWrite.status, 403, JSON.stringify(auditorWrite.json));
    assert.equal((await del('/api/accounting/accounts/gla-missing', tokens.super)).status, 404);
  });

  test('group hierarchy nests arbitrary sub-group levels and trial balance subtotals roll up', async () => {
    const parent = await post('/api/accounting/groups', tokens.super, {
      code: 'ATC-9100', name: 'ACC Hierarchy Assets', accountType: 'ASSET', statementGroup: 'CURRENT_ASSET', sortOrder: 5,
    });
    assert.equal(parent.status, 201, JSON.stringify(parent.json));
    assert.equal(parent.json.parentId, null);

    // A sub-group inherits the parent's accounting nature; no type is supplied.
    const child = await post('/api/accounting/groups', tokens.super, {
      parentId: parent.json.id, code: 'ATC-9110', name: 'ACC Cash & Bank', sortOrder: 6,
    });
    assert.equal(child.status, 201, JSON.stringify(child.json));
    assert.equal(child.json.parentId, parent.json.id);
    assert.equal(child.json.accountType, 'ASSET');
    assert.equal(child.json.statementGroup, 'CURRENT_ASSET');
    assert.equal(child.json.normalBalance, 'DEBIT');

    // Any depth is allowed; each level inherits the accounting nature of its
    // nearest parent, so a deep branch cannot change statement classification.
    const thirdLevel = await post('/api/accounting/groups', tokens.super, {
      parentId: child.json.id, code: 'ATC-9120', name: 'ACC Cash Drawer',
    });
    assert.equal(thirdLevel.status, 201, JSON.stringify(thirdLevel.json));
    assert.equal(thirdLevel.json.parentId, child.json.id);
    assert.equal(thirdLevel.json.accountType, 'ASSET');
    assert.equal(thirdLevel.json.statementGroup, 'CURRENT_ASSET');

    const parentAccount = await createAccount({
      code: 'ATC-9101', name: 'ACC Hierarchy Parent Account', groupId: parent.json.id,
    });
    const childAccount = await createAccount({
      code: 'ATC-9102', name: 'ACC Hierarchy Child Account', groupId: child.json.id,
    });
    const thirdAccount = await createAccount({
      code: 'ATC-9103', name: 'ACC Hierarchy Third Account', groupId: thirdLevel.json.id,
    });
    const emptyChild = await post('/api/accounting/groups', tokens.super, {
      parentId: parent.json.id, code: 'ATC-9130', name: 'ACC Empty Sub-group', sortOrder: 7,
    });
    assert.equal(emptyChild.status, 201, JSON.stringify(emptyChild.json));

    const listed = await get('/api/accounting/groups', tokens.super);
    assert.equal(listed.json.find((group: any) => group.code === 'ATC-9110').parentId, parent.json.id);

    const posted = await post('/api/accounting/journals', tokens.super, {
      journalDateAD: '2026-09-11',
      branchId: BR,
      memo: 'ACC TEST group hierarchy',
      sourceId: 'ACC-TEST-GROUP-HIERARCHY',
      lines: [line(parentAccount, 500, 0), line(childAccount, 1000, 0), line(thirdAccount, 250, 0), line(accounts.cash, 0, 1750)],
    });
    assert.equal(posted.status, 201, JSON.stringify(posted.json));

    const trial = await get('/api/accounting/statements/trial-balance?from=2026-09-11&to=2026-09-11&branchId=' + BR, tokens.super);
    assert.equal(trial.status, 200, JSON.stringify(trial.json));
    const top = trial.json.groups.find((group: any) => group.code === 'ATC-9100');
    assert.ok(top, 'the parent group must appear in the trial balance tree');
    assert.equal(top.periodDebit, 1750, 'the parent subtotal must include its direct account and every descendant');
    assert.equal(top.closingDebit, 1750);
    assert.deepEqual(top.accounts.map((account: any) => account.code), ['ATC-9101']);
    const sub = top.children.find((group: any) => group.code === 'ATC-9110');
    assert.ok(sub, 'the sub-group must nest under its parent');
    assert.equal(sub.periodDebit, 1250, 'the sub-group subtotal must include its own account and its child group');
    assert.deepEqual(sub.accounts.map((account: any) => account.code), ['ATC-9102']);
    const third = sub.children.find((group: any) => group.code === 'ATC-9120');
    assert.ok(third, 'a third-level group must nest under its parent');
    assert.equal(third.periodDebit, 250, 'the third-level subtotal must include its own account');
    assert.deepEqual(third.accounts.map((account: any) => account.code), ['ATC-9103']);
    assert.ok(!top.children.some((group: any) => group.code === 'ATC-9130'), 'an empty sub-group is pruned from the statement tree');

    // A group with any child or account is structural history, not editable hierarchy.
    const blockedDelete = await del('/api/accounting/groups/' + parent.json.id, tokens.super);
    assert.equal(blockedDelete.status, 409, JSON.stringify(blockedDelete.json));
    assert.match(blockedDelete.json.message, /1 account and 2 sub-groups/i);
    const blockedMove = await patch('/api/accounting/groups/' + child.json.id, tokens.super, { parentId: null });
    assert.equal(blockedMove.status, 409, JSON.stringify(blockedMove.json));
    assert.match(blockedMove.json.message, /still has 1 account/i);

    // A posted account may be regrouped when the destination preserves its
    // account type, statement group and normal balance. This is the safe path
    // for moving Cash Book / Bank Account under a Cash & Bank sub-group.
    const movedPostedAccount = await patch('/api/accounting/accounts/' + parentAccount, tokens.super, {
      groupId: child.json.id,
    });
    assert.equal(movedPostedAccount.status, 200, JSON.stringify(movedPostedAccount.json));
    assert.equal(movedPostedAccount.json.groupId, child.json.id, 'a same-nature regroup must move a posted account');

    // A move that would change the statement classification of posted history
    // remains refused, and the refusal must leave the account where it was.
    const liabilityGroup = await post('/api/accounting/groups', tokens.super, {
      code: 'ATC-9140', name: 'ACC Cross-nature Liabilities', accountType: 'LIABILITY', statementGroup: 'CURRENT_LIABILITY', sortOrder: 8,
    });
    assert.equal(liabilityGroup.status, 201, JSON.stringify(liabilityGroup.json));
    const refusedCrossNature = await patch('/api/accounting/accounts/' + parentAccount, tokens.super, {
      groupId: liabilityGroup.json.id,
    });
    assert.equal(refusedCrossNature.status, 409, JSON.stringify(refusedCrossNature.json));
    assert.match(refusedCrossNature.json.message, /same account type, statement group and normal balance/i);
    const afterRefusedMove = await get('/api/accounting/accounts?includeInactive=1', tokens.super);
    assert.equal(
      afterRefusedMove.json.find((account: any) => account.code === 'ATC-9101').groupId,
      child.json.id,
      'a refused cross-nature move must write nothing'
    );

    // An empty sub-group may move to the top level and then be removed.
    const moved = await patch('/api/accounting/groups/' + emptyChild.json.id, tokens.super, { parentId: null });
    assert.equal(moved.status, 200, JSON.stringify(moved.json));
    assert.equal(moved.json.parentId, null);
    assert.equal((await del('/api/accounting/groups/' + emptyChild.json.id, tokens.super)).status, 200);
  });

  test('a closed period refuses postings until it is reopened', async () => {
    const opened = await post('/api/accounting/periods', tokens.super, { periodKey: PERIOD_KEY });
    // A seeded/real database already owns this month's period, so the create is
    // correctly refused with 409; the behaviour under test is close → refuse →
    // reopen, so reuse the existing row instead of requiring a virgin table.
    const existing = opened.status === 409
      ? (await pool!.query("SELECT id, status FROM gl_periods WHERE period_key = $1 ORDER BY start_date_ad DESC LIMIT 1", [PERIOD_KEY])).rows[0]
      : null;
    if (existing) {
      if (existing.status === 'CLOSED') {
        const reset = await post(`/api/accounting/periods/${existing.id}/reopen`, tokens.super, {});
        assert.equal(reset.status, 200, JSON.stringify(reset.json));
        existing.status = 'OPEN';
      }
      assert.equal(existing.status, 'OPEN', 'the seeded period must start open');
    } else {
      assert.equal(opened.status, 201, JSON.stringify(opened.json));
      assert.equal(opened.json.periodKey, PERIOD_KEY);
      assert.equal(opened.json.status, 'OPEN');
      assert.equal(opened.json.fiscalYearCode, '2083-84');
    }
    const periodId = existing ? existing.id : opened.json.id;

    const closed = await post(`/api/accounting/periods/${periodId}/close`, tokens.super, {
      overrideReason: 'ACC TEST close without checklist',
    });
    assert.equal(closed.status, 200);
    assert.equal(closed.json.status, 'CLOSED');
    assert.ok(closed.json.closedAt);

    const refused = await post('/api/accounting/journals', tokens.super, {
      journalDateAD: JOURNAL_DATE,
      branchId: BR,
      memo: 'ACC TEST closed period',
      sourceId: 'ACC-TEST-CLOSED',
      lines: [line(accounts.cash, 500, 0), line(accounts.sales, 0, 500)],
    });
    assert.equal(refused.status, 409, JSON.stringify(refused.json));
    assert.match(refused.json.message, /closed/i);

    const afterAttempt = await pool!.query("SELECT COUNT(*)::int AS count FROM gl_journals WHERE source_id = 'ACC-TEST-CLOSED'");
    assert.equal(Number(afterAttempt.rows[0].count), 0, 'a refused closed-period post must write nothing');

    const reopened = await post(`/api/accounting/periods/${periodId}/reopen`, tokens.super, {});
    assert.equal(reopened.status, 200);
    assert.equal(reopened.json.status, 'OPEN');
    assert.equal(reopened.json.closedAt, null);
  });

  test('an unbalanced or malformed journal is refused with no rows written', async () => {
    const unbalanced = await post('/api/accounting/journals', tokens.super, {
      journalDateAD: JOURNAL_DATE,
      branchId: BR,
      memo: 'ACC TEST unbalanced',
      sourceId: 'ACC-TEST-UNBAL',
      lines: [line(accounts.cash, 100, 0), line(accounts.sales, 0, 90)],
    });
    assert.equal(unbalanced.status, 400);
    assert.match(unbalanced.json.message, /not balanced/i);

    const bothSides = await post('/api/accounting/journals', tokens.super, {
      journalDateAD: JOURNAL_DATE,
      branchId: BR,
      memo: 'ACC TEST both sides',
      sourceId: 'ACC-TEST-BOTH',
      lines: [line(accounts.cash, 50, 10), line(accounts.sales, 0, 50)],
    });
    assert.equal(bothSides.status, 400);
    assert.match(bothSides.json.message, /exactly one/i);

    const missingSubledger = await post('/api/accounting/journals', tokens.super, {
      journalDateAD: JOURNAL_DATE,
      branchId: BR,
      memo: 'ACC TEST missing subledger',
      sourceId: 'ACC-TEST-NOSUB',
      lines: [line(accounts.receivable, 200, 0), line(accounts.sales, 0, 200)],
    });
    assert.equal(missingSubledger.status, 400);
    assert.match(missingSubledger.json.message, /requires a CUSTOMER subledger/i);

    const wrongSubledger = await post('/api/accounting/journals', tokens.super, {
      journalDateAD: JOURNAL_DATE,
      branchId: BR,
      memo: 'ACC TEST wrong subledger',
      sourceId: 'ACC-TEST-WRONGSUB',
      lines: [
        line(accounts.receivable, 200, 0, { subledgerType: 'SUPPLIER', partyName: 'ACC Supplier' }),
        line(accounts.sales, 0, 200),
      ],
    });
    assert.equal(wrongSubledger.status, 400);

    const rows = await pool!.query(
      "SELECT COUNT(*)::int AS count FROM gl_journals WHERE source_id LIKE 'ACC-TEST-UNBAL' OR source_id LIKE 'ACC-TEST-BOTH' OR source_id LIKE 'ACC-TEST-NOSUB' OR source_id LIKE 'ACC-TEST-WRONGSUB'"
    );
    assert.equal(Number(rows.rows[0].count), 0);
  });

  test('a balanced manual journal posts header, lines, subledger and audit together', async () => {
    const res = await post('/api/accounting/journals', tokens.accountant, {
      journalDateAD: JOURNAL_DATE,
      branchId: BR,
      memo: 'ACC TEST sale on account',
      sourceId: 'ACC-TEST-BAL',
      lines: [
        line(accounts.receivable, 1130, 0, {
          subledgerType: 'CUSTOMER', partyId: 'ACC-TEST-CUST-1', partyName: 'ACC Test Customer',
        }),
        line(accounts.sales, 0, 1130),
      ],
    });
    assert.equal(res.status, 201, JSON.stringify(res.json));
    assert.equal(res.json.branchId, BR);
    assert.match(res.json.journalNo, /^JV-[A-Za-z0-9_-]+-\d{8}\d{4}$/);
    assert.equal(res.json.status, 'POSTED');
    assert.equal(res.json.journalDateBS, journalDateBS);
    assert.equal(res.json.subledgerEntries[0].entryDateBS, journalDateBS);
    assert.equal(res.json.totalDebit, 1130);
    assert.equal(res.json.totalCredit, 1130);
    assert.equal(res.json.lines.length, 2);
    assert.equal(res.json.subledgerEntries.length, 1);
    assert.equal(res.json.subledgerEntries[0].subledgerType, 'CUSTOMER');
    assert.equal(res.json.subledgerEntries[0].partyId, 'ACC-TEST-CUST-1');

    const stored = await pool!.query(
      `SELECT j.id, j.journal_no, j.posted_by, j.branch_id, j.status,
              (SELECT COUNT(*)::int FROM gl_journal_lines l WHERE l.journal_id = j.id) AS lines,
              (SELECT COUNT(*)::int FROM gl_subledger_entries s WHERE s.journal_id = j.id) AS subledger
       FROM gl_journals j WHERE j.id = $1`,
      [res.json.id]
    );
    assert.equal(stored.rowCount, 1);
    assert.equal(stored.rows[0].posted_by, 'acc-accountant@example.com');
    assert.equal(stored.rows[0].branch_id, BR);
    assert.equal(stored.rows[0].status, 'POSTED');
    assert.equal(Number(stored.rows[0].lines), 2);
    assert.equal(Number(stored.rows[0].subledger), 1);

    const audit = await pool!.query(
      "SELECT * FROM audit_logs WHERE action = 'POST_ACCOUNTING_JOURNAL' AND details LIKE $1",
      [`%${res.json.journalNo}%`]
    );
    assert.equal(audit.rowCount, 1, 'the posting and its audit row must commit together');

    const detail = await get('/api/accounting/journals/' + res.json.id, tokens.super);
    assert.equal(detail.status, 200);
    assert.equal(detail.json.lines.length, 2);
    assert.equal(detail.json.subledgerEntries.length, 1);
    assert.equal(detail.json.subledgerEntries[0].entryDateBS, journalDateBS);

    const period = await pool!.query(
      'SELECT start_date_bs, end_date_bs FROM gl_periods WHERE id = $1',
      [res.json.periodId]
    );
    assert.equal(period.rows[0].start_date_bs, '2083-04-16 BS');
    assert.equal(period.rows[0].end_date_bs, '2083-05-15 BS');
    assert.equal(res.json.sourceType, 'MANUAL');
    assert.equal(res.json.sourceId, null, 'the server owns sourceId on manual journals');
  });

  test('manual journals refuse spoofed source types and ignore server-owned fields', async () => {
    const spoofed = await post('/api/accounting/journals', tokens.super, {
      journalDateAD: JOURNAL_DATE,
      branchId: BR,
      sourceType: 'YEAR_END_CLOSE',
      memo: 'ACC TEST spoofed source type',
      sourceId: 'ACC-TEST-SPOOF',
      lines: [line(accounts.cash, 25, 0), line(accounts.sales, 0, 25)],
    });
    assert.equal(spoofed.status, 400, JSON.stringify(spoofed.json));
    assert.match(String(spoofed.json.message), /MANUAL, CASH_RECEIPT/i);

    const posted = await post('/api/accounting/journals', tokens.super, {
      journalDateAD: JOURNAL_DATE,
      branchId: BR,
      sourceType: 'MANUAL',
      sourceId: 'ACC-TEST-SPOOF-ID',
      reversalOfId: 'glj-forged-reversal',
      memo: 'ACC TEST manual owned fields',
      lines: [line(accounts.cash, 30, 0), line(accounts.sales, 0, 30)],
    });
    assert.equal(posted.status, 201, JSON.stringify(posted.json));
    assert.equal(posted.json.sourceType, 'MANUAL');
    assert.equal(posted.json.sourceId, null, 'sourceId cannot be supplied by a manual caller');
    assert.equal(posted.json.reversalOfId, null, 'reversalOfId cannot be supplied by a manual caller');
  });

  test('a lender control posts to its own LENDER subledger, not AP', async () => {
    const chart = await get('/api/accounting/accounts?includeInactive=1', tokens.super);
    const loan = (chart.json as any[]).find((account) => account.code === '4010');
    assert.ok(loan, 'the seeded Loan Payable control account is required');
    assert.equal(loan.postingRole, 'LOAN_PAYABLE');
    assert.equal(loan.subledgerType, 'LENDER');

    const posted = await post('/api/accounting/journals', tokens.accountant, {
      journalDateAD: JOURNAL_DATE,
      branchId: BR,
      memo: 'ACC TEST lender funding',
      sourceId: 'ACC-TEST-LENDER',
      lines: [
        line(accounts.cash, 1000, 0),
        line(loan.id, 0, 1000, {
          subledgerType: 'LENDER',
          partyId: 'ACC-TEST-LENDER-1',
          partyName: 'ACC Test Lender',
        }),
      ],
    });
    assert.equal(posted.status, 201, JSON.stringify(posted.json));
    assert.equal(posted.json.subledgerEntries[0].subledgerType, 'LENDER');
    assert.equal(posted.json.subledgerEntries[0].partyId, 'ACC-TEST-LENDER-1');
    assert.equal(posted.json.subledgerEntries[0].credit, 1000);

    const ap = await get('/api/accounting/accounts?includeInactive=1', tokens.super);
    const payable = (ap.json as any[]).find((account) => account.code === '5010');
    assert.ok(payable);
    assert.notEqual(loan.id, payable.id, 'loan payable is a separate control from trade AP');
  });

  test('voucher metadata, foreign currency and cash-bank numbering round-trip', async () => {
    const posted = await post('/api/accounting/journals', tokens.accountant, {
      journalDateAD: JOURNAL_DATE,
      branchId: BR,
      sourceType: 'CASH_RECEIPT',
      voucherType: 'CASH_BANK',
      documentType: 'CR',
      referenceNo: 'ACC-TEST-REF-1',
      referenceDateAD: '2026-08-10',
      chequeNo: 'ACC-TEST-CHQ-1',
      chequeDateAD: '2026-08-11',
      currency: 'USD',
      exchangeRate: 130.5,
      memo: 'ACC TEST cash voucher metadata',
      sourceId: 'ACC-TEST-VOUCHER',
      lines: [line(accounts.cash, 1305, 0), line(accounts.sales, 0, 1305)],
    });
    assert.equal(posted.status, 201, JSON.stringify(posted.json));
    assert.match(posted.json.journalNo, /^CR-[A-Z0-9]+-\d{8}\d{4}$/);
    assert.equal(posted.json.sourceType, 'CASH_RECEIPT');
    assert.equal(posted.json.voucherType, 'CASH_BANK');
    assert.equal(posted.json.referenceNo, 'ACC-TEST-REF-1');
    assert.equal(posted.json.referenceDateAD, '2026-08-10');
    assert.match(posted.json.referenceDateBS, /^2083-04-\d{2} BS$/);
    assert.equal(posted.json.chequeNo, 'ACC-TEST-CHQ-1');
    assert.equal(posted.json.chequeDateAD, '2026-08-11');
    assert.match(posted.json.chequeDateBS, /^2083-04-\d{2} BS$/);
    assert.equal(posted.json.currency, 'USD');
    assert.equal(posted.json.exchangeRate, 130.5);

    const detail = await get('/api/accounting/journals/' + posted.json.id, tokens.super);
    assert.equal(detail.status, 200, JSON.stringify(detail.json));
    assert.equal(detail.json.voucherType, 'CASH_BANK');
    assert.equal(detail.json.referenceNo, 'ACC-TEST-REF-1');
    assert.equal(detail.json.currency, 'USD');
    assert.equal(detail.json.exchangeRate, 130.5);

    const zeroRate = await post('/api/accounting/journals', tokens.accountant, {
      journalDateAD: JOURNAL_DATE,
      branchId: BR,
      sourceType: 'CASH_RECEIPT',
      exchangeRate: 0,
      memo: 'ACC TEST zero rate',
      sourceId: 'ACC-TEST-ZERO-RATE',
      lines: [line(accounts.cash, 10, 0), line(accounts.sales, 0, 10)],
    });
    assert.equal(zeroRate.status, 400);
    assert.match(zeroRate.json.message, /exchange rate/i);
  });

  test('cash and bank entry refuses an unallocated AR control line', async () => {
    const posted = await post('/api/accounting/journals', tokens.accountant, {
      journalDateAD: JOURNAL_DATE,
      branchId: BR,
      sourceType: 'CASH_RECEIPT',
      documentType: 'CR',
      memo: 'ACC TEST naked AR control',
      lines: [
        line(accounts.cash, 100, 0),
        line(accounts.receivable, 0, 100, {
          subledgerType: 'CUSTOMER',
          partyId: 'ACC-TEST-CUSTOMER',
          partyName: 'ACC Test Customer',
        }),
      ],
    });
    assert.equal(posted.status, 400, JSON.stringify(posted.json));
    assert.match(String(posted.json.message), /Record Customer Payment or Vendor Payment/);
  });

  test('a contra moves between two custody ledgers under one CT number', async () => {
    const posted = await post('/api/accounting/journals', tokens.accountant, {
      journalDateAD: JOURNAL_DATE,
      branchId: BR,
      sourceType: 'CASH_BANK',
      voucherType: 'CONTRA',
      memo: 'ACC TEST contra',
      sourceId: 'ACC-TEST-CONTRA',
      lines: [line(accounts.cash, 1250, 0), line(accounts.bank, 0, 1250)],
    });
    assert.equal(posted.status, 201, JSON.stringify(posted.json));
    assert.match(posted.json.journalNo, /^CT-[A-Z0-9]+-\d{8}\d{4}$/);
    assert.equal(posted.json.sourceType, 'CASH_BANK');
    assert.equal(posted.json.voucherType, 'CONTRA');
    assert.equal(posted.json.totalDebit, 1250);

    const outside = await post('/api/accounting/journals', tokens.accountant, {
      journalDateAD: JOURNAL_DATE,
      branchId: BR,
      sourceType: 'CASH_BANK',
      voucherType: 'CONTRA',
      sourceId: 'ACC-TEST-CONTRA-BAD',
      lines: [line(accounts.cash, 50, 0), line(accounts.expense, 0, 50)],
    });
    assert.equal(outside.status, 400, JSON.stringify(outside.json));
    assert.match(String(outside.json.message), /cash, bank or wallet ledger/i);
  });

  test('a posted manual voucher reverses through a contra and refuses a second reversal', async () => {
    const original = await post('/api/accounting/journals', tokens.accountant, {
      journalDateAD: JOURNAL_DATE,
      branchId: BR,
      memo: 'ACC TEST reversal original',
      sourceId: 'ACC-TEST-REV',
      lines: [
        line(accounts.receivable, 450, 0, {
          subledgerType: 'CUSTOMER', partyId: 'ACC-TEST-CUST-REV', partyName: 'ACC Test Reversal Customer',
        }),
        line(accounts.sales, 0, 450),
      ],
    });
    assert.equal(original.status, 201, JSON.stringify(original.json));

    const auditorPost = await post(`/api/accounting/journals/${original.json.id}/reverse`, tokens.auditor, {
      journalDateAD: JOURNAL_DATE,
      reason: 'ACC TEST auditor reversal',
    });
    assert.equal(auditorPost.status, 403);

    const noReason = await post(`/api/accounting/journals/${original.json.id}/reverse`, tokens.accountant, {
      journalDateAD: JOURNAL_DATE,
    });
    assert.equal(noReason.status, 400);
    assert.match(noReason.json.message, /reason/i);

    const reversed = await post(`/api/accounting/journals/${original.json.id}/reverse`, tokens.accountant, {
      journalDateAD: JOURNAL_DATE,
      reason: 'ACC TEST duplicate posting',
    });
    assert.equal(reversed.status, 201, JSON.stringify(reversed.json));
    assert.equal(reversed.json.reversalOfId, original.json.id);
    assert.equal(reversed.json.status, 'POSTED');
    assert.equal(reversed.json.totalDebit, 450);
    assert.equal(reversed.json.totalCredit, 450);
    assert.match(reversed.json.journalNo, /^MJ-2083-84-\d{5}$/);

    const originalLines = original.json.lines as any[];
    const reversalLines = reversed.json.lines as any[];
    assert.equal(reversalLines.length, originalLines.length);
    for (const row of originalLines) {
      const contra = reversalLines.find((candidate: any) => candidate.accountId === row.accountId);
      assert.ok(contra, `line for account ${row.accountCode} must be reversed`);
      assert.equal(contra.debit, row.credit);
      assert.equal(contra.credit, row.debit);
    }
    const contraSubledger = reversed.json.subledgerEntries[0];
    assert.equal(contraSubledger.partyId, 'ACC-TEST-CUST-REV');
    assert.equal(contraSubledger.debit, 0);
    assert.equal(contraSubledger.credit, 450);

    const originalNet = await pool!.query(
      `SELECT COALESCE(SUM(l.debit - l.credit), 0)::numeric AS net
       FROM gl_journal_lines l
       WHERE l.journal_id IN ($1, $2)`,
      [original.json.id, reversed.json.id]
    );
    assert.equal(Number(originalNet.rows[0].net), 0, 'the original and its contra must net to zero');

    const detail = await get('/api/accounting/journals/' + original.json.id, tokens.super);
    assert.equal(detail.status, 200);
    assert.equal(detail.json.status, 'POSTED', 'the original stays posted and auditable');
    assert.equal(detail.json.reversalJournalId, reversed.json.id);
    assert.equal(detail.json.reversalJournalNo, reversed.json.journalNo);
    assert.equal(detail.json.reversalOfNo, null);

    // The register reads a period it names: a bare list request is refused.
    const listed = await get(
      `/api/accounting/journals?from=${JOURNAL_DATE}&to=${JOURNAL_DATE}&query=ACC%20TEST%20reversal%20original`,
      tokens.super
    );
    const listedOriginal = listed.json.data.find((row: any) => row.id === original.json.id);
    assert.ok(listedOriginal);
    assert.equal(listedOriginal.reversalJournalId, reversed.json.id);
    assert.equal(listedOriginal.reversalJournalNo, reversed.json.journalNo);
    // The Day Book names the party each voucher was booked against, read from
    // the subledger entry the posting wrote.
    assert.equal(
      listedOriginal.party,
      'ACC Test Reversal Customer',
      'the register row must carry the party the voucher was booked against'
    );

    const second = await post(`/api/accounting/journals/${original.json.id}/reverse`, tokens.accountant, {
      journalDateAD: JOURNAL_DATE,
      reason: 'ACC TEST second attempt',
    });
    assert.equal(second.status, 409);
    assert.match(second.json.message, /already reversed/i);

    const contraAgain = await post(`/api/accounting/journals/${reversed.json.id}/reverse`, tokens.accountant, {
      journalDateAD: JOURNAL_DATE,
      reason: 'ACC TEST contra attempt',
    });
    assert.equal(contraAgain.status, 409);

    const missing = await post('/api/accounting/journals/glj-does-not-exist/reverse', tokens.accountant, {
      journalDateAD: JOURNAL_DATE,
      reason: 'ACC TEST missing',
    });
    assert.equal(missing.status, 404);

    // A manual endpoint may not spoof a server-owned source type.
    const spoofedSource = await post('/api/accounting/journals', tokens.super, {
      journalDateAD: JOURNAL_DATE,
      branchId: BR,
      sourceType: 'SALES_INVOICE',
      memo: 'ACC TEST operational source',
      sourceId: 'ACC-TEST-OP',
      lines: [line(accounts.cash, 90, 0), line(accounts.sales, 0, 90)],
    });
    assert.equal(spoofedSource.status, 400, JSON.stringify(spoofedSource.json));

    // Create a real operational posting through the posting service.
    const { postJournal } = await import('../server/src/services/accounting.service');
    const operationalPosting = await postJournal(pool!, {
      journalDateAD: JOURNAL_DATE,
      branchId: BR,
      sourceType: 'SALES_INVOICE',
      sourceId: 'ACC-TEST-OP',
      memo: 'ACC TEST operational source',
      lines: [line(accounts.cash, 90, 0), line(accounts.sales, 0, 90)],
      actor: USERS.super.email,
    });
    const operational = { status: 201, json: { id: operationalPosting.id } };

    // The Day Book's document-type filter is an exact voucher family: it keeps
    // the matching postings and drops the rest.
    const byFamily = await get(
      `/api/accounting/journals?from=${JOURNAL_DATE}&to=${JOURNAL_DATE}&sourceType=SALES_INVOICE&query=ACC%20TEST%20operational`,
      tokens.accountant
    );
    assert.equal(byFamily.status, 200, JSON.stringify(byFamily.json));
    assert.ok(
      byFamily.json.data.some((row: any) => row.id === operational.json.id),
      'the document-type filter must keep the matching family'
    );
    const otherFamily = await get(
      `/api/accounting/journals?from=${JOURNAL_DATE}&to=${JOURNAL_DATE}&sourceType=MANUAL&query=ACC%20TEST%20operational`,
      tokens.accountant
    );
    assert.equal(otherFamily.status, 200, JSON.stringify(otherFamily.json));
    assert.equal(
      otherFamily.json.data.length,
      0,
      'the document-type filter must drop every other family'
    );
    const operationalReverse = await post(`/api/accounting/journals/${operational.json.id}/reverse`, tokens.super, {
      journalDateAD: JOURNAL_DATE,
      reason: 'ACC TEST operational reversal',
    });
    assert.equal(operationalReverse.status, 409);
    assert.match(operationalReverse.json.message, /document that created it/i);

    const warehouse = await post('/api/accounting/journals', tokens.super, {
      journalDateAD: JOURNAL_DATE,
      branchId: WH,
      memo: 'ACC TEST reversal warehouse',
      sourceId: 'ACC-TEST-REV-WH',
      lines: [line(accounts.cash, 70, 0), line(accounts.sales, 0, 70)],
    });
    assert.equal(warehouse.status, 201, JSON.stringify(warehouse.json));
    const foreign = await post(`/api/accounting/journals/${warehouse.json.id}/reverse`, tokens.accountant, {
      journalDateAD: JOURNAL_DATE,
      reason: 'ACC TEST foreign reversal',
    });
    assert.equal(foreign.status, 403);

    const noScope = await post(`/api/accounting/journals/${original.json.id}/reverse`, tokens.empty, {
      journalDateAD: JOURNAL_DATE,
      reason: 'ACC TEST no scope reversal',
    });
    assert.equal(noScope.status, 403);
  });

  test('a control account reconciles to its subledger and exposes a real difference', async () => {
    const listed = await get(
      `/api/accounting/journals?from=${JOURNAL_DATE}&to=${JOURNAL_DATE}&query=ACC%20TEST%20sale%20on%20account`,
      tokens.super
    );
    assert.equal(listed.status, 200);
    const journal = listed.json.data.find((row: any) => row.branchId === BR);
    assert.ok(journal, 'the posted journal must be listed');

    const reconciled = await get(
      `/api/accounting/reconciliations?accountId=${accounts.receivable}&branchId=${BR}`,
      tokens.super
    );
    assert.equal(reconciled.status, 200, JSON.stringify(reconciled.json));
    assert.equal(reconciled.json.subledgerType, 'CUSTOMER');
    assert.equal(reconciled.json.glBalance, 1130);
    assert.equal(reconciled.json.subledgerBalance, 1130);
    assert.equal(reconciled.json.difference, 0);
    assert.equal(reconciled.json.status, 'RECONCILED');

    // Altering the subledger alone must be visible: this is what catches a
    // hard-coded difference of zero. The GL side is untouched.
    await pool!.query(
      'UPDATE gl_subledger_entries SET debit = debit - 25 WHERE journal_id = $1',
      [journal.id]
    );
    const broken = await get(
      `/api/accounting/reconciliations?accountId=${accounts.receivable}&branchId=${BR}`,
      tokens.super
    );
    assert.equal(broken.status, 200);
    assert.equal(broken.json.glBalance, 1130);
    assert.equal(broken.json.subledgerBalance, 1105);
    assert.equal(broken.json.difference, 25);
    assert.equal(broken.json.status, 'DIFFERENCE');
    assert.equal(broken.json.parties[0].partyId, 'ACC-TEST-CUST-1');

    await pool!.query(
      'UPDATE gl_subledger_entries SET debit = debit + 25 WHERE journal_id = $1',
      [journal.id]
    );
    const restored = await get(
      `/api/accounting/reconciliations?accountId=${accounts.receivable}&branchId=${BR}`,
      tokens.super
    );
    assert.equal(restored.json.status, 'RECONCILED');

    const ordinary = await get(
      `/api/accounting/reconciliations?accountId=${accounts.cash}&branchId=${BR}`,
      tokens.super
    );
    assert.equal(ordinary.status, 400);
    assert.match(ordinary.json.message, /not a control account/i);
  });

  test('a branch accountant sees and posts only its own branch', async () => {
    const brJournal = await post('/api/accounting/journals', tokens.accountant, {
      journalDateAD: JOURNAL_DATE,
      branchId: BR,
      memo: 'ACC TEST branch journal',
      sourceId: 'ACC-TEST-BR',
      lines: [line(accounts.cash, 300, 0), line(accounts.sales, 0, 300)],
    });
    assert.equal(brJournal.status, 201, JSON.stringify(brJournal.json));

    const whJournal = await post('/api/accounting/journals', tokens.super, {
      journalDateAD: JOURNAL_DATE,
      branchId: WH,
      memo: 'ACC TEST warehouse journal',
      sourceId: 'ACC-TEST-WH',
      lines: [line(accounts.cash, 700, 0), line(accounts.sales, 0, 700)],
    });
    assert.equal(whJournal.status, 201, JSON.stringify(whJournal.json));

    const own = await get(
      `/api/accounting/journals?from=${JOURNAL_DATE}&to=${JOURNAL_DATE}&query=ACC%20TEST`,
      tokens.accountant
    );
    assert.equal(own.status, 200);
    assert.ok(own.json.data.length > 0);
    assert.ok(own.json.data.every((row: any) => row.branchId === BR));
    assert.ok(!own.json.data.some((row: any) => row.branchId === WH));

    const forged = await get('/api/accounting/journals?branchId=' + WH, tokens.accountant);
    assert.equal(forged.status, 403);

    const foreignByPost = await post('/api/accounting/journals', tokens.accountant, {
      journalDateAD: JOURNAL_DATE,
      branchId: WH,
      memo: 'ACC TEST foreign post',
      sourceId: 'ACC-TEST-FOREIGN',
      lines: [line(accounts.cash, 10, 0), line(accounts.sales, 0, 10)],
    });
    assert.equal(foreignByPost.status, 403);

    const foreignRead = await get('/api/accounting/journals/' + whJournal.json.id, tokens.accountant);
    assert.equal(foreignRead.status, 403);

    const ownRead = await get('/api/accounting/journals/' + brJournal.json.id, tokens.accountant);
    assert.equal(ownRead.status, 200);
    assert.equal(ownRead.json.branchId, BR);
  });

  test('bounded ledger search matches code/name, filters custody ledgers and excludes retired accounts', async () => {
    const ledgerIds: string[] = [];
    for (let index = 1; index <= 21; index += 1) {
      ledgerIds.push(
        await createAccount({
          code: `ATC-SRCH-${String(index).padStart(3, '0')}`,
          name: `ACC Search Ledger ${String(index).padStart(2, '0')}`,
          groupId: accounts.groupAsset,
        })
      );
    }
    const cashId = await createAccount({
      code: 'ATC-SRCH-KIND-CASH',
      name: 'ACC Search Custody Cash',
      groupId: accounts.groupAsset,
      accountKind: 'CASH',
    });
    await createAccount({
      code: 'ATC-SRCH-KIND-OTHER',
      name: 'ACC Search Non Custody',
      groupId: accounts.groupAsset,
    });
    const retiredId = await createAccount({
      code: 'ATC-SRCH-RETIRED',
      name: 'ACC Search Retired Ledger',
      groupId: accounts.groupAsset,
    });

    const retired = await patch('/api/accounting/accounts/' + retiredId, tokens.super, { isActive: false });
    assert.equal(retired.status, 200, JSON.stringify(retired.json));

    const byCode = await get('/api/accounting/accounts/search?q=ATC-SRCH-001', tokens.super);
    assert.equal(byCode.status, 200, JSON.stringify(byCode.json));
    assert.equal(byCode.json.length, 1);
    assert.equal(byCode.json[0].id, ledgerIds[0]);
    assert.equal(byCode.json[0].code, 'ATC-SRCH-001');
    assert.equal(byCode.json[0].name, 'ACC Search Ledger 01');
    assert.equal(byCode.json[0].isActive, true);

    // The picker asks for a page, not the whole chart: 21 matches, 20 rows.
    const defaultPage = await get('/api/accounting/accounts/search?q=ACC%20Search%20Ledger', tokens.super);
    assert.equal(defaultPage.status, 200, JSON.stringify(defaultPage.json));
    assert.equal(defaultPage.json.length, 20, 'the picker default is 20 rows');

    const shortPage = await get('/api/accounting/accounts/search?q=ACC%20Search%20Ledger&limit=5', tokens.super);
    assert.equal(shortPage.status, 200, JSON.stringify(shortPage.json));
    assert.equal(shortPage.json.length, 5);

    const custody = await get('/api/accounting/accounts/search?q=ATC-SRCH-KIND&kind=CASH_BANK', tokens.super);
    assert.equal(custody.status, 200, JSON.stringify(custody.json));
    assert.deepEqual(custody.json.map((row: any) => row.id), [cashId]);

    const retiredSearch = await get('/api/accounting/accounts/search?q=ATC-SRCH-RETIRED', tokens.super);
    assert.equal(retiredSearch.status, 200);
    assert.deepEqual(retiredSearch.json, []);

    assert.deepEqual((await get('/api/accounting/accounts/search?q=', tokens.super)).json, []);
    assert.equal((await get('/api/accounting/accounts/search?q=ATC-SRCH-001')).status, 401);
  });

  test('ledger search allows a gl-post-only role while the full chart and payroll reads stay on gl-view', async () => {
    const baseline = JSON.parse(JSON.stringify(DEFAULT_PERMISSIONS_MATRIX));
    const postOnly = JSON.parse(JSON.stringify(baseline));
    postOnly['gl-view'].AUDITOR = false;
    postOnly['gl-post'].AUDITOR = true;
    try {
      setPermissionMatrix(postOnly);

      const search = await get('/api/accounting/accounts/search?q=ATC-5000', tokens.auditor);
      assert.equal(search.status, 200, JSON.stringify(search.json));
      assert.ok(search.json.some((row: any) => row.code === 'ATC-5000'));

      // A voucher poster may pick a ledger, but the full chart and the
      // payroll run register keep their own gl-view gate.
      assert.equal((await get('/api/accounting/accounts', tokens.auditor)).status, 403);
      assert.equal((await get(`/api/payroll-runs?branchId=${BR}`, tokens.auditor)).status, 403);
    } finally {
      setPermissionMatrix(baseline);
    }
  });

  test('an account with no branch scope gets an empty ledger and cannot post', async () => {
    // The register reads a period it names; an empty scope answers that read
    // with an empty page rather than a refusal.
    const listed = await get(
      `/api/accounting/journals?from=${JOURNAL_DATE}&to=${JOURNAL_DATE}`,
      tokens.empty
    );
    assert.equal(listed.status, 200);
    assert.deepEqual(listed.json.data, []);
    assert.equal(listed.json.totalItems, 0);

    const refused = await post('/api/accounting/journals', tokens.empty, {
      journalDateAD: JOURNAL_DATE,
      branchId: BR,
      memo: 'ACC TEST no scope',
      lines: [line(accounts.cash, 10, 0), line(accounts.sales, 0, 10)],
    });
    assert.equal(refused.status, 403);
  });

  test('gl-delete needs a reason, archives the full voucher, and writes an audit row', async () => {
    const created = await post('/api/accounting/journals', tokens.accountant, {
      journalDateAD: JOURNAL_DATE,
      branchId: BR,
      memo: 'ACC TEST delete archive voucher',
      sourceId: 'ACC-TEST-DELETE',
      lines: [
        line(accounts.receivable, 310, 0, {
          subledgerType: 'CUSTOMER',
          partyId: 'ACC-TEST-CUST-DEL',
          partyName: 'ACC Test Delete Customer',
        }),
        line(accounts.sales, 0, 310),
      ],
    });
    assert.equal(created.status, 201, JSON.stringify(created.json));

    const denied = await request('DELETE', `/api/accounting/journals/${created.json.id}`, tokens.accountant, {
      reason: 'ACC TEST delete should be denied',
    });
    assert.equal(denied.status, 403, 'an accountant without gl-delete must not delete');

    const noReason = await request('DELETE', `/api/accounting/journals/${created.json.id}`, tokens.super, {});
    assert.equal(noReason.status, 400);
    assert.match(String(noReason.json.message), /reason/i);
    assert.equal(
      (await get(`/api/accounting/journals/${created.json.id}`, tokens.super)).status,
      200,
      'a refused delete leaves the journal in place'
    );

    const reasonTooShort = await request('DELETE', `/api/accounting/journals/${created.json.id}`, tokens.super, {
      reason: 'x',
    });
    assert.equal(reasonTooShort.status, 400);

    const periodRow = await pool!.query(
      "SELECT id FROM gl_periods WHERE period_key = $1 ORDER BY start_date_ad DESC LIMIT 1",
      [PERIOD_KEY]
    );
    const deletePeriodId = periodRow.rows[0]?.id;
    assert.ok(deletePeriodId, 'the delete test needs the open period row');
    const closedForDelete = await post(`/api/accounting/periods/${deletePeriodId}/close`, tokens.super, {
      overrideReason: 'ACC TEST delete closed period refusal',
    });
    assert.equal(closedForDelete.status, 200, JSON.stringify(closedForDelete.json));
    const closedDelete = await request('DELETE', `/api/accounting/journals/${created.json.id}`, tokens.super, {
      reason: 'ACC TEST delete in closed period',
    });
    assert.equal(closedDelete.status, 409, JSON.stringify(closedDelete.json));
    assert.match(String(closedDelete.json.message), /closed/i);
    const reopenedForDelete = await post(`/api/accounting/periods/${deletePeriodId}/reopen`, tokens.super, {});
    assert.equal(reopenedForDelete.status, 200, JSON.stringify(reopenedForDelete.json));

    const { postJournal: postDeleteOperational } = await import('../server/src/services/accounting.service');
    const operational = await postDeleteOperational(pool!, {
      journalDateAD: JOURNAL_DATE,
      branchId: BR,
      sourceType: 'SALES_INVOICE',
      sourceId: 'ACC-TEST-DELETE-OP',
      memo: 'ACC TEST delete operational source',
      lines: [line(accounts.cash, 40, 0), line(accounts.sales, 0, 40)],
      actor: USERS.super.email,
    });
    const operationalDelete = await request('DELETE', `/api/accounting/journals/${operational.id}`, tokens.super, {
      reason: 'ACC TEST delete operational journal',
    });
    assert.equal(operationalDelete.status, 409, JSON.stringify(operationalDelete.json));
    assert.match(String(operationalDelete.json.message), /SALES_INVOICE/i);
    assert.equal(
      (await get(`/api/accounting/journals/${operational.id}`, tokens.super)).status,
      200,
      'an operational journal is never deleted from the manual endpoint'
    );

    const deleteReason = 'ACC TEST delete with full archive';
    const deleted = await request('DELETE', `/api/accounting/journals/${created.json.id}`, tokens.super, {
      reason: deleteReason,
    });
    assert.equal(deleted.status, 200, JSON.stringify(deleted.json));
    assert.equal(deleted.json.deleted, true);
    assert.match(String(deleted.json.archiveId), /^acd-/);

    const archived = await pool!.query('SELECT * FROM accounting_deletion_archives WHERE id = $1', [
      deleted.json.archiveId,
    ]);
    assert.equal(archived.rowCount, 1, 'one archive row is saved');
    const row = archived.rows[0];
    assert.equal(row.journal_id, created.json.id);
    assert.equal(row.journal_no, created.json.journalNo);
    assert.equal(row.branch_id, BR);
    assert.equal(row.reason, deleteReason);
    assert.equal(row.deleted_by_email, USERS.super.email);
    assert.equal(row.deleted_by_name, USERS.super.name);
    assert.equal(row.journal_snapshot.id, created.json.id);
    assert.equal(row.journal_snapshot.memo, 'ACC TEST delete archive voucher');
    assert.equal(row.lines_snapshot.length, 2, 'both journal lines are archived');
    assert.equal(row.subledger_snapshot.length, 1, 'the subledger row is archived');
    assert.equal(row.subledger_snapshot[0].party_id, 'ACC-TEST-CUST-DEL');

    const audit = await pool!.query(
      "SELECT details, user_email, branch_id FROM audit_logs WHERE action = 'DELETE_ACCOUNTING_JOURNAL' AND details LIKE $1",
      [`%${deleted.json.archiveId}%`]
    );
    assert.equal(audit.rowCount, 1, 'the audit row points at the archive');
    assert.match(String(audit.rows[0].details), /ACC TEST delete with full archive/);
    assert.equal(audit.rows[0].user_email, USERS.super.email);
    assert.equal(audit.rows[0].branch_id, BR);
    assert.equal(
      (await get(`/api/accounting/journals/${created.json.id}`, tokens.super)).status,
      404,
      'the journal is gone after the permitted delete'
    );

    // A reversed posting and its posted contra net to zero. Deleting only the
    // original would leave the contra unbalanced in the ledger.
    const reversedOriginal = await post('/api/accounting/journals', tokens.super, {
      journalDateAD: JOURNAL_DATE,
      branchId: BR,
      memo: 'ACC TEST delete reversed original',
      lines: [line(accounts.cash, 60, 0), line(accounts.sales, 0, 60)],
    });
    assert.equal(reversedOriginal.status, 201, JSON.stringify(reversedOriginal.json));
    const postedContra = await post(
      `/api/accounting/journals/${reversedOriginal.json.id}/reverse`,
      tokens.super,
      { journalDateAD: JOURNAL_DATE, reason: 'ACC TEST delete reversed guard' }
    );
    assert.equal(postedContra.status, 201, JSON.stringify(postedContra.json));
    const reversedDelete = await request(
      'DELETE',
      `/api/accounting/journals/${reversedOriginal.json.id}`,
      tokens.super,
      { reason: 'ACC TEST delete reversed journal' }
    );
    assert.equal(reversedDelete.status, 409, JSON.stringify(reversedDelete.json));
    assert.match(String(reversedDelete.json.message), /already reversed/i);
    const reversedStillThere = await get(
      `/api/accounting/journals/${reversedOriginal.json.id}`,
      tokens.super
    );
    assert.equal(reversedStillThere.status, 200, 'the reversed original stays in the ledger');
    assert.equal(reversedStillThere.json.reversalJournalId, postedContra.json.id);
  });

  test('gl-view, gl-post, gl-reverse and gl-close are enforced independently', async () => {
    assert.equal((await get('/api/accounting/accounts', tokens.noView)).status, 403);
    assert.equal((await get('/api/accounting/journals', tokens.noView)).status, 403);

    assert.equal((await get('/api/accounting/accounts', tokens.auditor)).status, 200);
    assert.equal(
      (await get(`/api/accounting/journals?from=${JOURNAL_DATE}&to=${JOURNAL_DATE}`, tokens.auditor)).status,
      200
    );

    const auditorPost = await post('/api/accounting/journals', tokens.auditor, {
      journalDateAD: JOURNAL_DATE,
      branchId: BR,
      memo: 'ACC TEST auditor post',
      lines: [line(accounts.cash, 10, 0), line(accounts.sales, 0, 10)],
    });
    assert.equal(auditorPost.status, 403);

    const auditorClose = await post(`/api/accounting/periods/${PERIOD_KEY}/close`, tokens.auditor, {});
    assert.equal(auditorClose.status, 403);

    // Reversal is its own control. Give this auditor the posting grant but not
    // the reversal grant: posting must succeed while reversal is refused, then
    // the same route must open once gl-reverse is granted.
    const baselineMatrix = JSON.parse(JSON.stringify(DEFAULT_PERMISSIONS_MATRIX));
    try {
      const reversalMatrix = JSON.parse(JSON.stringify(baselineMatrix));
      reversalMatrix['gl-post'].AUDITOR = true;
      reversalMatrix['gl-reverse'].AUDITOR = false;
      setPermissionMatrix(reversalMatrix);

      const auditorJournal = await post('/api/accounting/journals', tokens.auditor, {
        journalDateAD: JOURNAL_DATE,
        branchId: BR,
        memo: 'ACC TEST auditor reversal gate',
        sourceId: 'ACC-TEST-AUD-REV-GATE',
        lines: [line(accounts.cash, 12, 0), line(accounts.sales, 0, 12)],
      });
      assert.equal(auditorJournal.status, 201, JSON.stringify(auditorJournal.json));

      const refusedReverse = await post(`/api/accounting/journals/${auditorJournal.json.id}/reverse`, tokens.auditor, {
        journalDateAD: JOURNAL_DATE,
        reason: 'ACC TEST gl-post only must not reverse',
      });
      assert.equal(refusedReverse.status, 403, 'gl-post alone must not reverse a voucher');

      reversalMatrix['gl-reverse'].AUDITOR = true;
      setPermissionMatrix(reversalMatrix);
      const allowedReverse = await post(`/api/accounting/journals/${auditorJournal.json.id}/reverse`, tokens.auditor, {
        journalDateAD: JOURNAL_DATE,
        reason: 'ACC TEST gl-reverse allows reversal',
      });
      assert.equal(allowedReverse.status, 201, JSON.stringify(allowedReverse.json));
    } finally {
      setPermissionMatrix(baselineMatrix);
    }

    const unauthenticated = await get('/api/accounting/accounts');
    assert.equal(unauthenticated.status, 401);
  });
});
