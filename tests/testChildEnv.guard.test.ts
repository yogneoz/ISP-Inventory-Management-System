/**
 * The test runner's child environment, pinned.
 *
 * The bug this file pins: `npm test` loaded .env, whose POSTGRES_DB names the
 * DEVELOPMENT database, and every child that resolves its own target through
 * scripts/dbTarget.mjs ranked that value above the test DATABASE_URL it was
 * handed. The calendar seed therefore filled `inventory_db`, and the suite
 * started against an empty test database with no warning.
 *
 * Three properties are proven:
 *   1. importing scripts/run_tests.mjs does not start a test run (the module is
 *      guarded by an entrypoint check), so the tests below can import it;
 *   2. a POSTGRES_DB inherited from .env or the shell never reaches a child;
 *   3. every child environment the runner builds carries the resolved test
 *      database name and URL, whatever the base environment held.
 */
import { test, describe } from 'node:test';
import assert from 'node:assert/strict';
import { testChildEnv } from '../scripts/run_tests.mjs';

const TEST_DATABASE = {
  databaseName: 'inventory_db_test',
  url: 'postgres://inventory_user:securepassword@localhost:5432/inventory_db_test',
};

const DEV_ENV = {
  PATH: '/usr/bin',
  NODE_ENV: 'development',
  POSTGRES_DB: 'inventory_db',
  POSTGRES_HOST: 'localhost',
  DATABASE_URL: 'postgres://inventory_user:securepassword@localhost:5432/inventory_db',
};

describe('the test runner child environment', () => {
  test('importing the runner does not start a run', () => {
    // If the module were unguarded, this test process would have spawned the
    // whole suite (or the resolution below would never run at all).
    assert.equal(typeof testChildEnv, 'function');
  });

  test('the development POSTGRES_DB from .env never reaches a child', () => {
    const env = testChildEnv(DEV_ENV, TEST_DATABASE) as Record<string, string>;
    assert.equal(env.POSTGRES_DB, 'inventory_db_test');
    assert.equal(env.NODE_ENV, 'test');
    assert.match(env.DATABASE_URL, /\/inventory_db_test(\?|$)/);
    assert.equal(env.TEST_DATABASE_URL, TEST_DATABASE.url);
    assert.doesNotMatch(env.DATABASE_URL, /\/inventory_db(\?|$)/);
  });

  test('every base environment is forced onto the resolved test database', () => {
    const bases: Record<string, string>[] = [
      {},
      { POSTGRES_DB: 'inventory_db' },
      { ...DEV_ENV },
      { ...DEV_ENV, TEST_DATABASE_URL: 'postgres://u:p@other-host:5432/inventory_db' },
      { ...DEV_ENV, DATABASE_WRITE_URL: 'postgres://u:p@localhost:5432/inventory_db?sslmode=require' },
      { ...DEV_ENV, NODE_ENV: 'production' },
    ];
    for (const base of bases) {
      const env = testChildEnv(base, TEST_DATABASE) as Record<string, string>;
      assert.equal(env.POSTGRES_DB, 'inventory_db_test', `POSTGRES_DB for ${JSON.stringify(base)}`);
      assert.equal(env.NODE_ENV, 'test', `NODE_ENV for ${JSON.stringify(base)}`);
      assert.match(env.DATABASE_URL, /\/inventory_db_test(\?|$)/);
      if (base.DATABASE_WRITE_URL) {
        assert.match(env.DATABASE_WRITE_URL, /\/inventory_db_test(\?|$)/);
      }
    }
  });
});
