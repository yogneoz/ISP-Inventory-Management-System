/**
 * The shard calendar seed's target, pinned.
 *
 * The bug this file pins: the runner resolved the test database once and handed
 * it to the seed through DATABASE_URL, but scripts/seedShardCalendar.ts resolved
 * its own target through scripts/dbTarget.mjs, which ranks POSTGRES_DB above
 * DATABASE_URL. .env names the DEVELOPMENT database in POSTGRES_DB, so the seed
 * filled `inventory_db` and the suite started with no calendar in the test
 * database.
 *
 * Four properties are proven:
 *   1. `--db-url` wins over a conflicting POSTGRES_DB and is used verbatim;
 *   2. `--db-url=<url>` is accepted the same way as the two-argument form;
 *   3. standalone (no argument), the resolver's existing precedence still
 *      applies, so `npm run seed:bs-calendar` is unchanged;
 *   4. structurally, the seed script resolves through that one function and
 *      only runs when it is the entrypoint, so a test can import it safely.
 */
import { test, describe } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { resolveSeedTarget } from '../scripts/seed/seedTarget';

const TEST_URL = 'postgres://inventory_user:securepassword@localhost:5432/inventory_db_test';
const DEV_URL = 'postgres://inventory_user:securepassword@localhost:5432/inventory_db';
const CONFLICTING_ENV = {
  POSTGRES_DB: 'inventory_db',
  POSTGRES_HOST: 'localhost',
  POSTGRES_PORT: '5432',
  POSTGRES_USER: 'inventory_user',
  POSTGRES_PASSWORD: 'securepassword',
  DATABASE_URL: DEV_URL,
};

describe('the shard calendar seed target', () => {
  test('an explicit --db-url beats a conflicting POSTGRES_DB from .env', () => {
    const target = resolveSeedTarget(['--db-url', TEST_URL], CONFLICTING_ENV);
    assert.equal(target.source, '--db-url');
    assert.equal(target.connectionString, TEST_URL);
    assert.equal(target.database, 'inventory_db_test');
  });

  test('--db-url=<url> is accepted as one argument', () => {
    const target = resolveSeedTarget([`--db-url=${TEST_URL}`], CONFLICTING_ENV);
    assert.equal(target.source, '--db-url');
    assert.equal(target.connectionString, TEST_URL);
  });

  test('standalone, POSTGRES_DB still outranks DATABASE_URL', () => {
    const target = resolveSeedTarget([], CONFLICTING_ENV);
    assert.equal(target.source, 'POSTGRES_DB');
    assert.equal(target.database, 'inventory_db');
    assert.match(target.connectionString, /\/inventory_db$/);
  });

  test('a URL that names no database is refused', () => {
    assert.throws(
      () =>
        resolveSeedTarget(
          ['--db-url', 'postgres://inventory_user:securepassword@localhost:5432'],
          CONFLICTING_ENV
        ),
      /names no database/
    );
    assert.throws(() => resolveSeedTarget(['--db-url'], CONFLICTING_ENV), /needs a PostgreSQL URL/);
  });

  test('the seed script resolves through that function and is entrypoint-guarded', () => {
    const source = fs.readFileSync(path.join(process.cwd(), 'scripts', 'seedShardCalendar.ts'), 'utf8');
    assert.match(source, /import \{[^}]*resolveSeedTarget[^}]*\} from '\.\/seed\/seedTarget'/);
    assert.match(source, /const target = resolveSeedTarget\(\);/);
    assert.match(source, /invokedAsEntrypoint/);
    assert.doesNotMatch(source, /resolveDbTarget\(\)/);
  });
});
