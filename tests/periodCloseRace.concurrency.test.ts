/**
 * Period close racing a posting — the monthly twin of the fiscal-year proof.
 *
 * `postJournal` reads its monthly period through `PERIOD_FOR_SHARE_SQL ... FOR
 * SHARE OF p`, so an open posting holds a shared row lock on the `gl_periods`
 * row for the length of its transaction. The close's `UPDATE gl_periods SET
 * status = 'CLOSED'` writes non-key columns, which takes `FOR NO KEY UPDATE` —
 * a mode a shared lock blocks. This suite proves the serialisation against
 * PostgreSQL instead of reasoning about it:
 *
 *   1. POSTING PARKED → a third connection holds the document-sequence row, so
 *      the posting sits inside `postJournal`, between its period read and its
 *      journal write. The close must wait there and lose its own `lock_timeout`
 *      (SQLSTATE 55P03); the period must stay OPEN; releasing the sequence lets
 *      the posting commit; and the close, retried, then lands with that journal
 *      behind it. Removing `FOR SHARE OF p` makes the close walk straight
 *      through — the executed proof, not the comment, is what pins the clause.
 *      Parking the posting is what makes that true: once a journal row exists,
 *      the foreign key to `gl_periods` takes a KEY SHARE row lock, and a KEY
 *      SHARE does NOT conflict with the close's FOR NO KEY UPDATE, so a posting
 *      that had already inserted would prove nothing.
 *   2. CLOSE FIRST → a later posting reads the committed `status` and is refused
 *      with a 409 naming the period, and no journal lands in it.
 *   3. REOPEN → after the documented reopen, postings are accepted again.
 *
 * Each case owns its own month and posting date, and so its own document
 * sequence: a counter shared between tests would make one case's rollback leak
 * into the next one's numbering.
 *
 * The close is the real `closePeriodWithChecklist`, not a bare UPDATE: the
 * checklists, the inventory-vs-control attestation and the status flip are the
 * path an accountant actually takes, so the lock has to hold through all three.
 *
 * This runs in its own throwaway database: a closed period left behind is
 * visible to every suite that reads a company-wide statement.
 */
import { testDatabaseConnectionString } from '../scripts/dbTarget.mjs';
import { test, describe, after } from 'node:test';
import assert from 'node:assert/strict';
import pg from 'pg';
import dotenv from 'dotenv';
import { createThrowawayDatabase, dropThrowawayDatabase } from './fixtures/throwawayDatabase';
import { postJournal } from '../server/src/services/accounting.service';
import {
  closePeriodWithChecklist,
  reopenPeriodWithChecklist,
} from '../server/src/services/recurringClose.service';
import { ENSURE_JOURNAL_PARTITION_SQL } from '../server/src/models/accounting.repo';

dotenv.config();

const TEST_DB = 'inventory_period_close_race_test';
const BRANCH = 'PCR1';
const FY = 'pcr-fy-2081';
const FY_CODE = 'PCR-2081';
const CASH = 'pcr-cash';
const PAYABLE = 'pcr-payable';

/** Race month, close-first month, reopen month — one per case. */
const JAN = { period: 'pcr-p-2025-01', key: '2025-01', date: '2025-01-15', bs: '2081-10-02' };
const FEB = { period: 'pcr-p-2025-02', key: '2025-02', date: '2025-02-15', bs: '2081-11-02' };
const MAR = { period: 'pcr-p-2025-03', key: '2025-03', date: '2025-03-15', bs: '2081-12-02' };
const PERIOD_END_BS: Record<string, string> = {
  [JAN.period]: '2081-10-18',
  [FEB.period]: '2081-11-18',
  [MAR.period]: '2081-12-18',
};

/** The close refuses a required task left PENDING; this is that written reason. */
const OVERRIDE = 'period close race: the checklist was reviewed offline for this test';

let pool: pg.Pool | null = null;
let adminPool: pg.Pool | null = null;
let ready = false;

try {
  if (testDatabaseConnectionString()) {
    const db = await createThrowawayDatabase(testDatabaseConnectionString(), TEST_DB);
    pool = db.pool;
    adminPool = db.adminPool;

    await pool.query(
      `INSERT INTO branches (id, code, name, location, is_demo)
       VALUES ($1, $1, 'Period Close Race Branch', 'Test', FALSE)`,
      [BRANCH]
    );
    await pool.query(
      `INSERT INTO fiscal_years (id, code, start_date_ad, end_date_ad, start_date_bs, end_date_bs, is_current, is_closed)
       VALUES ($1, $2, '2024-07-17', '2025-07-16', '2081-04-01', '2082-03-32', FALSE, FALSE)`,
      [FY, FY_CODE]
    );
    for (const month of [JAN, FEB, MAR]) {
      // The posting date's BS half, so the ledger write never depends on a
      // calendar read this fixture did not seed.
      await pool.query(
        `INSERT INTO bs_day_records (ad_date, bs_date, bs_year, bs_month, bs_month_name, bs_month_name_np,
           bs_day, day_of_week_name, day_of_week_name_np, fiscal_year, fiscal_year_id, quarter, is_weekend)
         VALUES ($1::date, $2, 2081, 10, 'Poush', 'Poush', 2, 'Wednesday', 'Wednesday', '2081-82', $3, 'Q2', FALSE)`,
        [month.date, month.bs, FY]
      );
    }
    for (const month of [JAN, FEB, MAR]) {
      await pool.query(
        `INSERT INTO gl_periods (id, fiscal_year_id, period_key, start_date_ad, start_date_bs, end_date_ad, end_date_bs, status)
         VALUES ($1, $2, $3, $4::date, '2081-09-18', $5::date, $6, 'OPEN')`,
        [
          month.period,
          FY,
          month.key,
          `${month.key}-01`,
          `${month.key}-28`,
          PERIOD_END_BS[month.period],
        ]
      );
    }
    await pool.query(
      `INSERT INTO gl_account_groups (id, code, name, account_type, statement_group, normal_balance) VALUES
         ('pcr-asset', 'PCRASSET', 'Race Assets', 'ASSET', 'CURRENT_ASSET', 'DEBIT'),
         ('pcr-liab', 'PCRLIAB', 'Race Liabilities', 'LIABILITY', 'CURRENT_LIABILITY', 'CREDIT')`
    );
    for (const month of [JAN, FEB, MAR]) {
      // The first case parks a posting on this sequence row, so it has to exist;
      // each month gets its own so no case can spend another's counter.
      await pool.query(
        `INSERT INTO document_sequence_daily (branch_id, doc_type, date_ad, next_number)
         VALUES ($1, 'JV', $2::date, 0)`,
        [BRANCH, month.date]
      );
      // Provision the ledger partitions up front: the posting provisions them
      // on first use, and that DDL would be a second, unrelated reason for the
      // close to wait.
      await pool.query(ENSURE_JOURNAL_PARTITION_SQL, [month.date]);
    }
    // Balance-sheet accounts only: a P&L balance would make the close post a
    // closing journal, which is not the path under test here.
    await pool.query(
      `INSERT INTO gl_accounts (id, code, name, group_id, normal_balance) VALUES
         ($1, 'PCR1000', 'Race Cash', 'pcr-asset', 'D'),
         ($2, 'PCR2000', 'Race Payable', 'pcr-liab', 'C')`,
      [CASH, PAYABLE]
    );
    // The close attests that inventory valuation equals the INVENTORY control,
    // and that read refuses to guess when a posting default is missing. These
    // three are the defaults it resolves, all at zero against an empty
    // stock register, so the attestation passes with a difference of 0.
    await pool.query(
      `INSERT INTO gl_accounts (id, code, name, group_id, normal_balance, posting_role) VALUES
         ('pcr-inventory', 'PCR1300', 'Race Inventory', 'pcr-asset', 'D', 'INVENTORY'),
         ('pcr-cogs', 'PCR5000', 'Race COGS', 'pcr-liab', 'D', 'COGS'),
         ('pcr-stock-expense', 'PCR5100', 'Race Stock Expense', 'pcr-liab', 'D', 'STOCK_EXPENSE')`
    );
    ready = true;
  }
} catch (error: any) {
  // Never skip silently: a fixture that cannot be built must say why.
  console.error('periodCloseRace fixture setup failed:', error?.message || error);
  ready = false;
  pool = null;
}

const skipNoDb = !ready && 'needs a reachable PostgreSQL (period-close race fixture)';

function journalLines(amount: number) {
  return [
    { accountId: CASH, debit: amount, credit: 0 },
    { accountId: PAYABLE, debit: 0, credit: amount },
  ];
}

async function post(client: pg.PoolClient, date: string, amount: number) {
  return postJournal(client, {
    journalDateAD: date,
    branchId: BRANCH,
    sourceType: 'MANUAL',
    memo: 'period close race',
    lines: journalLines(amount),
  });
}

async function periodStatus(periodId: string): Promise<string> {
  const row = (await pool!.query('SELECT status FROM gl_periods WHERE id = $1', [periodId])).rows[0];
  return String(row.status);
}

async function manualJournalCount(date: string): Promise<number> {
  const row = (
    await pool!.query(
      `SELECT COUNT(*)::int AS n FROM gl_journals
       WHERE fiscal_year_id = $1 AND source_type = 'MANUAL' AND journal_date_ad = $2::date`,
      [FY, date]
    )
  ).rows[0];
  return Number(row.n);
}

/** The close an accountant runs: checklists, inventory attestation, status flip. */
async function closePeriod(client: pg.PoolClient, periodId: string) {
  return closePeriodWithChecklist(client, periodId, null, OVERRIDE);
}

after(async () => {
  if (pool) await pool.end().catch(() => undefined);
  await dropThrowawayDatabase(adminPool, TEST_DB);
});

describe('period close racing a posting', { skip: skipNoDb }, () => {
  test('a posting parked before its journal write holds the close back, and the close lands once it commits', async () => {
    const posting = await pool!.connect();
    const closing = await pool!.connect();
    const locker = await pool!.connect();
    try {
      const postingPid = Number((await posting.query('SELECT pg_backend_pid() AS pid')).rows[0].pid);
      const closingPid = Number((await closing.query('SELECT pg_backend_pid() AS pid')).rows[0].pid);
      const lockerPid = Number((await locker.query('SELECT pg_backend_pid() AS pid')).rows[0].pid);
      assert.equal(
        new Set([postingPid, closingPid, lockerPid]).size,
        3,
        'the proof needs three real pool connections'
      );

      // Park the posting inside `postJournal`, after `ensureOpenPeriod` and
      // before it writes the journal row. That window is the whole point.
      await locker.query('BEGIN');
      const parkedRow = await locker.query(
        `SELECT 1 FROM document_sequence_daily
         WHERE branch_id = $1 AND doc_type = 'JV' AND date_ad = $2::date
         FOR UPDATE`,
        [BRANCH, JAN.date]
      );
      assert.equal(parkedRow.rowCount, 1, 'the sequence row the posting claims must exist to park it');

      await posting.query('BEGIN');
      await posting.query("SET LOCAL statement_timeout = '20000ms'");
      const postingAttempt = post(posting, JAN.date, 500).then(
        (value) => ({ ok: true as const, value }),
        (error) => ({ ok: false as const, error })
      );

      let parked = false;
      const parkDeadline = Date.now() + 5000;
      while (Date.now() < parkDeadline) {
        const waitsFor = (await pool!.query('SELECT pg_blocking_pids($1) AS pids', [postingPid])).rows[0]
          .pids as number[];
        if (waitsFor.map(Number).includes(lockerPid)) {
          parked = true;
          break;
        }
        await new Promise((resolve) => setTimeout(resolve, 25));
      }
      assert.ok(parked, 'the posting must be parked on its document sequence before the close is tried');

      // The close must now wait for that uncommitted posting instead of flipping
      // the period under it. Its own lock_timeout turns "still waiting" into a
      // named SQLSTATE instead of a hung suite.
      await closing.query('BEGIN');
      await closing.query("SET LOCAL lock_timeout = '1200ms'");
      await closing.query("SET LOCAL statement_timeout = '6000ms'");
      const closeAttempt = closePeriod(closing, JAN.period).then(
        (value) => ({ ok: true as const, value }),
        (error) => ({ ok: false as const, error })
      );
      await new Promise((resolve) => setTimeout(resolve, 400));
      const blockedBy = (await pool!.query('SELECT pg_blocking_pids($1) AS pids', [closingPid])).rows[0]
        .pids as number[];
      const closeOutcome = await closeAttempt;
      const closeError: any = closeOutcome.ok ? undefined : closeOutcome.error;
      await closing.query('ROLLBACK');

      assert.ok(
        blockedBy.map(Number).includes(postingPid),
        'the close must be blocked by the in-flight posting itself, on the period row it read'
      );
      assert.equal(
        closeError?.code,
        '55P03',
        'the close must wait on the period row lock the open posting holds (55P03 from its lock_timeout)'
      );
      assert.equal(await periodStatus(JAN.period), 'OPEN', 'a blocked close must not have closed the period');

      // Release the sequence: the posting finishes normally, in a period that is
      // still open.
      await locker.query('ROLLBACK');
      const posted = await postingAttempt;
      assert.ok(posted.ok, 'the posting must complete once the sequence is free');
      await posting.query('COMMIT');
      assert.equal(await manualJournalCount(JAN.date), 1, 'the posting must have written its journal');
      assert.equal(await periodStatus(JAN.period), 'OPEN', 'the posting must not have landed in a closed period');

      // And now the very same close succeeds, with that journal behind it.
      await closing.query('BEGIN');
      await closePeriod(closing, JAN.period);
      await closing.query('COMMIT');
      assert.equal(await periodStatus(JAN.period), 'CLOSED', 'the close must land once the posting is done');
      assert.equal(await manualJournalCount(JAN.date), 1, 'the pre-close posting must survive the close');
    } finally {
      // Release the parking lock first: the posting's own transaction may still
      // be queued behind it, and rolling that back first would wait for it.
      await locker.query('ROLLBACK').catch(() => undefined);
      await posting.query('ROLLBACK').catch(() => undefined);
      await closing.query('ROLLBACK').catch(() => undefined);
      locker.release();
      posting.release();
      closing.release();
    }
  });

  test('a posting after the close observes the committed status and is refused', async () => {
    const client = await pool!.connect();
    try {
      await client.query('BEGIN');
      await closePeriod(client, FEB.period);
      await client.query('COMMIT');
      assert.equal(await periodStatus(FEB.period), 'CLOSED', 'the fixture close must land');

      await client.query('BEGIN');
      await client.query("SET LOCAL statement_timeout = '5000ms'");
      let postError: any = null;
      try {
        await post(client, FEB.date, 250);
      } catch (error) {
        postError = error;
      }
      await client.query('ROLLBACK');

      assert.equal(postError?.status, 409, 'a closed period must refuse the posting');
      assert.match(String(postError?.message), /Accounting period 2025-02 is closed/);
      assert.equal(await manualJournalCount(FEB.date), 0, 'the refused posting must write nothing');
    } finally {
      await client.query('ROLLBACK').catch(() => undefined);
      client.release();
    }
  });

  test('reopening the period lets the next posting back in', async () => {
    const client = await pool!.connect();
    try {
      await client.query('BEGIN');
      await closePeriod(client, MAR.period);
      await client.query('COMMIT');
      assert.equal(await periodStatus(MAR.period), 'CLOSED', 'the fixture close must land');

      await client.query('BEGIN');
      const reopened = await reopenPeriodWithChecklist(client, MAR.period, null);
      await client.query('COMMIT');
      assert.equal(reopened.period.status, 'OPEN', 'the reopen must leave the period open');

      await client.query('BEGIN');
      const journal = await post(client, MAR.date, 125);
      await client.query('COMMIT');
      assert.ok(journal.id, 'a posting into a reopened period must reach the ledger');
      assert.equal(await manualJournalCount(MAR.date), 1, 'the reopened period must accept the journal');
    } finally {
      await client.query('ROLLBACK').catch(() => undefined);
      client.release();
    }
  });
});
