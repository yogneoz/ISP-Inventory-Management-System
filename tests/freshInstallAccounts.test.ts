/**
 * Fresh-install account rules.
 *
 * A fresh database must not seed demo logins (the six accounts included a
 * Super Admin with the known password Demo@123). The only first account is
 * created through the setup-token path. Default permission rows are seeded as
 * the baseline, with no user-specific overrides or sets.
 */
import { test, describe } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { createRequire } from 'node:module';
import fs from 'node:fs';
import path from 'node:path';
import { testDatabaseConnectionString } from '../scripts/dbTarget.mjs';
import { createThrowawayDatabase, dropThrowawayDatabase } from './fixtures/throwawayDatabase';
import { seedBsCalendar } from '../scripts/seed/bsCalendarSeed';
import { verifyPassword } from '../server/src/middleware/auth';

const root = path.resolve(import.meta.dirname, '..');
const read = (rel: string): string => fs.readFileSync(path.join(root, rel), 'utf8');
const tsxCli = (() => {
  try {
    return createRequire(import.meta.url).resolve('tsx/cli');
  } catch {
    return path.join(root, 'node_modules', 'tsx', 'dist', 'cli.mjs');
  }
})();
const SEED_TEST_DB = 'inventory_fresh_demo_seed_test';

describe('fresh install accounts', () => {
  test('fresh database boot inserts no demo users', () => {
    const boot = read('server/src/boot/dbBoot.ts');
    assert.doesNotMatch(boot, /INITIAL_EXAMPLE_USERS/);
    assert.doesNotMatch(boot, /EXAMPLE_USER_PASSWORD/);
    const seed = read('server/src/config/seedData.ts');
    assert.doesNotMatch(seed, /EXAMPLE_USER_PASSWORD/);
    assert.doesNotMatch(seed, /INITIAL_EXAMPLE_USERS/);
    assert.doesNotMatch(seed, /Demo@123/);
    const app = read('server/src/app.ts');
    assert.doesNotMatch(app, /INITIAL_EXAMPLE_USERS/);
    assert.doesNotMatch(app, /EXAMPLE_USER_PASSWORD/);
  });

  test('the setup-token path remains the only first Super Admin creation path', () => {
    const auth = read('server/src/controllers/auth.controller.ts');
    assert.match(auth, /verifySetupToken/);
    assert.match(auth, /A setup token is required to create the first Super Admin/);
  });

  test('fresh demo seed keeps only Super Admin unlinked and creates one linked employee login per staff role', () => {
    const script = read('scripts/seed_fresh_demo.ts');
    assert.match(script, /wipeOperationalData/, 'fresh demo seed wipes all operational tables and logs');
    assert.match(script, /replaceUsersWithOnboardingEmployees/);
    const workplace = read('scripts/seed/freshDemoWorkplace.ts');
    assert.match(workplace, /applyOnboardingRoleWorkplaceFixtures/);
    assert.match(workplace, /employee_stock_holdings/);
    assert.match(workplace, /payroll_run_lines/);
    const accounts = read('scripts/seed/freshDemoAccounts.ts');
    for (const role of [
      'Manager',
      'Branch Manager',
      'Front Desk',
      'Accountant',
      'Sub Super Admin',
      'HR Manager',
      'HR Officer',
      'Procurement Officer',
      'Field Technician',
      'Auditor',
      'HR Self Service',
    ]) {
      assert.ok(accounts.includes(`roleLabel: '${role}'`), `fresh demo seed must cover ${role}`);
    }
    assert.match(accounts, /DELETE FROM users WHERE email <> \$1/, 'only old demo users are removed');
    assert.match(accounts, /UPDATE employees SET is_active = FALSE/, 'old fixture employees are deactivated');
    assert.match(accounts, /insertRows\(client, 'users'/, 'linked logins are inserted');
    assert.match(accounts, /user_id: employee\.userId/, 'each role employee is linked to its login');
    assert.match(accounts, /FRESH_DEMO_PASSWORD = 'Demo@123'/);
    assert.match(script, /--yes/, 'a wipe needs explicit confirmation');
    assert.match(script, /NODE_ENV === 'production'/, 'the wipe refuses production');
    assert.match(script, /BACKUP_PG_DUMP/, 'an optional pre-wipe backup is supported');
    assert.match(script, /spawnSync/, 'the backup runs the dump tool without a shell');
  });

  test('the real seed runs on a throwaway database and every role login verifies Demo@123', async () => {
    const base = testDatabaseConnectionString();
    if (!base) return; // DB-free unit runs skip this integration check
    const db = await createThrowawayDatabase(base, SEED_TEST_DB);
    try {
      await seedBsCalendar(db.pool as any);
      const url = new URL(db.url);
      const result = spawnSync(
        process.execPath,
        [tsxCli, path.join(root, 'scripts', 'seed_fresh_demo.ts'), '--yes'],
        {
          cwd: root,
          encoding: 'utf8',
          timeout: 180_000,
          env: {
            ...process.env,
            NODE_ENV: 'test',
            DATABASE_URL: db.url,
            TEST_DATABASE_URL: db.url,
            POSTGRES_DB: SEED_TEST_DB,
            POSTGRES_HOST: url.hostname,
            POSTGRES_PORT: url.port || '5432',
            POSTGRES_USER: decodeURIComponent(url.username),
            POSTGRES_PASSWORD: decodeURIComponent(url.password),
          },
        }
      );
      assert.equal(
        result.status,
        0,
        `fresh seed failed (exit ${result.status}): ${(result.stderr || result.stdout || '').slice(-4000)}`
      );
      const rows = (
        await db.pool.query(
          `SELECT u.email, u.role, u.status, u.password, u.must_change_password,
                  e.employee_code, e.is_active
             FROM users u
             LEFT JOIN employees e ON e.user_id = u.id
            ORDER BY u.email`
        )
      ).rows as Array<Record<string, any>>;
      assert.equal(rows.length, 12, 'Super Admin plus the 11 role logins');
      const superAdmin = rows.find((row) => row.email === 'superadmin@example.com');
      assert.ok(superAdmin, 'the break-glass Super Admin remains');
      assert.equal(superAdmin.employee_code, null, 'Super Admin stays unlinked');
      const linked = rows.filter((row) => row.employee_code);
      assert.equal(linked.length, 11, 'one linked employee per staff role');
      assert.deepEqual(
        linked.map((row) => row.role).sort(),
        [
          'ACCOUNTANT',
          'AUDITOR',
          'BRANCH_MANAGER',
          'FIELD_TECHNICIAN',
          'FRONT_DESK',
          'HEAD_OFFICE_ADMIN',
          'HR_MANAGER',
          'HR_OFFICER',
          'HR_SELF_SERVICE',
          'INVENTORY_MANAGER',
          'PROCUREMENT_OFFICER',
        ].sort()
      );
      for (const row of linked) {
        assert.equal(row.status, 'active', `${row.email} login is active`);
        assert.equal(row.is_active, true, `${row.email} employee is active`);
        assert.equal(row.must_change_password, false, `${row.email} can sign in immediately`);
        assert.match(String(row.employee_code), /^EMP-R\d{2}$/);
        assert.equal(
          verifyPassword('Demo@123', row.password).valid,
          true,
          `${row.email} must verify the demo password`
        );
      }

      const workplaceCounts = (
        await db.pool.query(
          `SELECT e.employee_code,
                  (SELECT count(*)::int FROM hr_attendance a WHERE a.employee_id = e.id) AS attendance,
                  (SELECT count(*)::int FROM hr_leave_balances b WHERE b.employee_id = e.id) AS leave_balances,
                  (SELECT count(*)::int FROM hr_leave_requests r WHERE r.employee_id = e.id) AS leave_requests,
                  (SELECT count(*)::int FROM hr_employee_documents d WHERE d.employee_id = e.id) AS documents,
                  (SELECT count(*)::int FROM employee_stock_holdings h WHERE h.employee_id = e.id) AS holdings,
                  (SELECT count(*)::int FROM employee_stock_movements m WHERE m.employee_id = e.id) AS movements,
                  (SELECT count(*)::int FROM payroll_run_lines l
                    JOIN payroll_runs pr ON pr.id = l.run_id
                   WHERE l.employee_id = e.id AND pr.status = 'POSTED') AS payslips
             FROM employees e
            WHERE e.employee_code LIKE 'EMP-R%'
            ORDER BY e.employee_code`
        )
      ).rows as Array<Record<string, any>>;
      assert.equal(workplaceCounts.length, 11, 'every linked role employee has workplace rows');
      for (const counts of workplaceCounts) {
        assert.ok(counts.attendance > 0, `${counts.employee_code} has attendance`);
        assert.equal(counts.leave_balances, 3, `${counts.employee_code} has three leave balances`);
        assert.ok(counts.leave_requests > 0, `${counts.employee_code} has leave requests`);
        assert.ok(counts.documents > 0, `${counts.employee_code} has documents`);
        assert.ok(counts.holdings > 0, `${counts.employee_code} has custody holdings`);
        assert.ok(counts.movements > 0, `${counts.employee_code} has custody movements`);
        assert.ok(counts.payslips > 0, `${counts.employee_code} has posted payslips`);
      }
    } finally {
      await db.pool.end().catch(() => undefined);
      await dropThrowawayDatabase(db.adminPool, SEED_TEST_DB);
    }
  });

  test('a fresh boot leaves no user permission overrides or permission sets', () => {
    const boot = read('server/src/boot/dbBoot.ts');
    assert.match(boot, /INSERT INTO permission_matrix/);
    assert.doesNotMatch(boot, /INSERT INTO user_permission_overrides/i);
    assert.doesNotMatch(boot, /INSERT INTO user_permission_sets/i);
    assert.doesNotMatch(boot, /INSERT INTO user_permission_set_grants/i);
  });
});
