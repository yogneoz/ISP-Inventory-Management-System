import { withDatabase } from './dbTarget.mjs';

/**
 * The ONE place a test database URL is resolved.
 *
 * The suite must never reach the development database the application uses
 * (the DATABASE_URL declared in .env). The runner prefers TEST_DATABASE_URL and
 * derives `<database>_test` on the same server when it is unset; both paths
 * refuse a URL that names the development database. The same rule is repeated at
 * import time in server/src/db/testDatabaseIsolation.ts, so a bare
 * `npx tsx --test` cannot route around the runner.
 */

export const TEST_DATABASE_SUFFIX = '_test';

const clean = (value) => String(value || '').trim().replace(/^["']|["']$/g, '');

/** The database name a connection string names ('' when it is not a URL). */
export function databaseNameOf(url) {
  try {
    return decodeURIComponent(new URL(clean(url)).pathname.replace(/^\/+/, ''));
  } catch {
    return '';
  }
}

/**
 * Same server, port, role and database. The query string is ignored on purpose:
 * the runner adds `options=-c inventory.allow_ledger_purge=on` to the test URL,
 * and that must not make it look like a different database.
 */
export function sameDatabase(a, b) {
  const left = clean(a);
  const right = clean(b);
  if (!left || !right) return false;
  try {
    const one = new URL(left);
    const two = new URL(right);
    return (
      one.hostname.toLowerCase() === two.hostname.toLowerCase() &&
      one.port === two.port &&
      decodeURIComponent(one.pathname.replace(/^\/+/, '')) ===
        decodeURIComponent(two.pathname.replace(/^\/+/, '')) &&
      one.username === two.username
    );
  } catch {
    return left === right;
  }
}

/**
 * `<database>_test` on the same server. A name that already ends in `_test`
 * gets a `_run` suffix instead of colliding with itself.
 */
export function deriveTestDatabaseUrl(devUrl) {
  const url = new URL(clean(devUrl));
  const current = decodeURIComponent(url.pathname.replace(/^\/+/, '')) || 'inventory_db';
  const next = current.endsWith(TEST_DATABASE_SUFFIX)
    ? `${current}_run`
    : `${current}${TEST_DATABASE_SUFFIX}`;
  return { url: withDatabase(url.toString(), next), databaseName: next };
}

const INSTRUCTIONS = [
  '',
  'Tests never run against the development database. Point them at their own:',
  '',
  '  export TEST_DATABASE_URL="postgres://user:password@host:5432/inventory_db_test"',
  '  npm test',
  '',
  'or leave TEST_DATABASE_URL unset: `npm test` then derives `<database>_test`',
  'from DATABASE_URL, creates it and applies scripts/schema.sql when missing.',
].join('\n');

/**
 * Resolve the database the suite runs against.
 *
 * @param {{ testUrl?: string, devUrl?: string, envFileDevUrl?: string }} input
 *   testUrl       explicit TEST_DATABASE_URL
 *   devUrl        the DATABASE_URL this process sees
 *   envFileDevUrl the DATABASE_URL .env declares (the development database)
 */
export function resolveTestDatabaseUrl({ testUrl, devUrl, envFileDevUrl } = {}) {
  const explicit = clean(testUrl);
  const dev = clean(devUrl);
  const declared = clean(envFileDevUrl);

  if (explicit) {
    if (declared && sameDatabase(explicit, declared)) {
      throw new Error(
        `TEST_DATABASE_URL points at the development database (${databaseNameOf(declared)}).` +
          INSTRUCTIONS
      );
    }
    return {
      url: explicit,
      source: 'TEST_DATABASE_URL',
      databaseName: databaseNameOf(explicit),
      devUrl: dev,
    };
  }

  if (!dev) {
    throw new Error(
      'Neither TEST_DATABASE_URL nor DATABASE_URL is set, so there is no database to run tests against.' +
        INSTRUCTIONS
    );
  }

  const derived = deriveTestDatabaseUrl(dev);
  if (declared && sameDatabase(derived.url, declared)) {
    throw new Error(
      `Deriving the test database would reuse the development database (${databaseNameOf(declared)}).` +
        INSTRUCTIONS
    );
  }
  if (sameDatabase(derived.url, dev)) {
    throw new Error(
      `Deriving the test database from ${databaseNameOf(dev)} produced the same database.` +
        INSTRUCTIONS
    );
  }
  return {
    url: derived.url,
    source: 'derived from DATABASE_URL',
    databaseName: derived.databaseName,
    devUrl: dev,
  };
}
