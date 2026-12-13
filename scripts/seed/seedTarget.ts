/**
 * The target one seeding command may write to, and nothing else.
 *
 * This module exists so the decision is testable without a database: the
 * calendar seed imports it, and a unit test pins that an explicit `--db-url`
 * outranks every environment variable. Importing scripts/seedShardCalendar.ts
 * itself would pull in tests/fixtures/referenceData and therefore server/db.ts.
 *
 * Why an explicit URL exists: scripts/run_tests.mjs resolves the test database
 * once, and .env's POSTGRES_DB names the DEVELOPMENT database. A seed that
 * re-resolved on its own ranked POSTGRES_DB first and filled the developer's
 * database while the suite started against an empty test one.
 */
import { resolveDbTarget } from '../dbTarget.mjs';

/** One resolved seed target: the connection string, its database and where it came from. */
export interface SeedTarget {
  connectionString: string;
  database: string;
  source: '--db-url' | 'POSTGRES_DB' | 'DATABASE_URL' | 'defaults';
}

/**
 * The database a seed must fill.
 *
 * `--db-url <url>` (or `--db-url=<url>`) is honoured verbatim and outranks every
 * environment variable — that is the point: the caller resolved the test
 * database once and every child must agree with it. With no argument the
 * standalone precedence of scripts/dbTarget.mjs still applies, so
 * `npm run seed:bs-calendar` is unchanged.
 */
export function resolveSeedTarget(
  argv: string[] = process.argv.slice(2),
  env: NodeJS.ProcessEnv = process.env
): SeedTarget {
  let explicit = '';
  let requested = false;
  for (let index = 0; index < argv.length; index += 1) {
    const arg = String(argv[index]);
    if (arg === '--db-url') {
      requested = true;
      explicit = String(argv[index + 1] ?? '');
      index += 1;
    } else if (arg.startsWith('--db-url=')) {
      requested = true;
      explicit = arg.slice('--db-url='.length);
    } else {
      throw new Error(`unknown argument "${arg}" (only --db-url <url> is accepted)`);
    }
  }

  if (requested && !explicit.trim()) {
    throw new Error('--db-url needs a PostgreSQL URL');
  }

  if (explicit.trim()) {
    const raw = explicit.trim();
    let parsed: URL;
    try {
      parsed = new URL(raw);
    } catch {
      throw new Error(`--db-url is not a valid PostgreSQL URL: ${raw.replace(/:[^:/@]*@/, ':***@')}`);
    }
    const database = decodeURIComponent(parsed.pathname.replace(/^\//, ''));
    if (!database) {
      throw new Error('--db-url names no database; add the database name to the URL.');
    }
    return { connectionString: raw, database, source: '--db-url' };
  }

  const resolved = resolveDbTarget(env);
  return {
    connectionString: resolved.connectionString,
    database: resolved.database,
    source: resolved.source,
  };
}
