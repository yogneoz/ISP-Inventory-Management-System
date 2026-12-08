// ============================================================================
// The ONE answer to "which database is this command pointed at?".
//
// Every setup and seeding entry point imports this module instead of reading
// POSTGRES_* / DATABASE_URL itself. They used to resolve independently, and the
// versions disagreed: `setup:pg` guarded and printed POSTGRES_DB while the child
// process it spawned ranked DATABASE_URL first, so a reset aimed at a throwaway
// database wiped `inventory_db` instead.
//
// Precedence, and why:
//   1. POSTGRES_DB — an operator (or `setup:pg`) naming one database explicitly.
//      It wins over DATABASE_URL, which in .env still points at the default.
//   2. DATABASE_URL — the application's configured connection, used verbatim so
//      the query string (`?options=-c ...`, sslmode) survives.
//   3. POSTGRES_* with the documented defaults.
//
// `assertCurrentDatabase` is the second half: resolve the target, then ask the
// server which database the connection actually reached and refuse to continue
// when the two disagree. Resolution alone cannot see a pgbouncer alias, a
// `currentSchema`-style URL, or a pooler that rewrites the database name.
// ============================================================================

export const TARGET_DEFAULTS = {
  host: 'localhost',
  port: 5432,
  database: 'inventory_db',
  user: 'inventory_user',
  password: 'securepassword',
};

/** Build a connection string from resolved parts, preserving an optional query string. */
export function connectionStringFor({ user, password, host, port, database, search = '' }) {
  return (
    `postgres://${encodeURIComponent(user)}:${encodeURIComponent(password)}` +
    `@${host}:${port}/${encodeURIComponent(database)}${search}`
  );
}

/**
 * Resolve the one database a setup/seeding command may touch.
 *
 * @param {NodeJS.ProcessEnv} [env]
 * @returns {{ host: string, port: number, database: string, user: string, password: string,
 *             source: 'POSTGRES_DB' | 'DATABASE_URL' | 'defaults', connectionString: string }}
 */
export function resolveDbTarget(env = process.env) {
  const explicitDatabase = (env.POSTGRES_DB || '').trim();
  const rawUrl = (env.DATABASE_URL || '').trim();
  let url = null;
  if (rawUrl) {
    try {
      url = new URL(rawUrl);
    } catch {
      throw new Error(
        `DATABASE_URL is not a valid PostgreSQL URL: ${rawUrl.replace(/:[^:/@]*@/, ':***@')}`
      );
    }
  }

  if (explicitDatabase) {
    const host = (env.POSTGRES_HOST || '').trim() || TARGET_DEFAULTS.host;
    const port = Number.parseInt(env.POSTGRES_PORT || String(TARGET_DEFAULTS.port), 10);
    const user = (env.POSTGRES_USER || '').trim() || TARGET_DEFAULTS.user;
    const password = env.POSTGRES_PASSWORD || TARGET_DEFAULTS.password;
    // Keep DATABASE_URL's session options (pgbouncer/ledger flags, sslmode) only
    // when that URL names the same server: carrying them across servers would
    // apply one host's configuration to another.
    const search = url && url.hostname === host && url.search ? url.search : '';
    return {
      host,
      port,
      database: explicitDatabase,
      user,
      password,
      source: 'POSTGRES_DB',
      connectionString: connectionStringFor({ user, password, host, port, database: explicitDatabase, search }),
    };
  }

  if (url) {
    const database = decodeURIComponent(url.pathname.replace(/^\//, ''));
    if (!database) {
      throw new Error('DATABASE_URL names no database; set POSTGRES_DB or add the database to the URL.');
    }
    return {
      host: url.hostname,
      port: url.port ? Number.parseInt(url.port, 10) : TARGET_DEFAULTS.port,
      database,
      user: decodeURIComponent(url.username) || TARGET_DEFAULTS.user,
      password: decodeURIComponent(url.password) || TARGET_DEFAULTS.password,
      source: 'DATABASE_URL',
      // Verbatim: the URL's query string carries session settings pg must keep.
      connectionString: rawUrl,
    };
  }

  const target = { ...TARGET_DEFAULTS };
  return {
    ...target,
    source: 'defaults',
    connectionString: connectionStringFor(target),
  };
}

/** `user@host:port/database (from SOURCE)` — what the command prints before it writes. */
export function describeTarget(target) {
  return `${target.user}@${target.host}:${target.port}/${target.database} (from ${target.source})`;
}

/**
 * Ask the server which database this connection reached and REFUSE to continue
 * on a mismatch. Call it after connecting and before the first destructive
 * statement: a target that only exists in the environment is not a target.
 */
export async function assertCurrentDatabase(client, target, { label = 'setup target' } = {}) {
  const { rows } = await client.query(
    "SELECT current_database() AS db, COALESCE(inet_server_addr()::text, 'local') AS host, inet_server_port() AS port"
  );
  const actual = rows[0];
  const reached = `${actual.host}:${actual.port}/${actual.db}`;
  const requested = `${target.host}:${target.port}/${target.database}`;
  if (actual.db !== target.database) {
    throw new Error(
      `refusing to continue: the ${label} resolves to ${requested} (from ${target.source}) but this ` +
        `connection reached ${reached}. Point POSTGRES_DB/DATABASE_URL at the database you meant.`
    );
  }
  return { ...actual, reached, requested };
}
