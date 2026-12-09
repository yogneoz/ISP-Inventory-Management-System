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

/**
 * The target the RUNNING APPLICATION uses.
 *
 * The app's contract is the opposite of the setup commands', and deliberately
 * so: DATABASE_WRITE_URL (the SCALE-3 split) wins, then DATABASE_URL, and only
 * then POSTGRES_*. A setup command must protect a database nobody named; the
 * server must use the URL the deployment configured, even while an operator has
 * POSTGRES_DB exported for a seeding command. Both rules live here so that no
 * other file has to decide either one.
 */
export function resolveRuntimeTarget(env = process.env) {
  const writeUrl = (env.DATABASE_WRITE_URL || '').trim();
  const readUrl = (env.DATABASE_URL || '').trim();
  const urlText = writeUrl || readUrl;
  const configured = Boolean(
    urlText || (env.POSTGRES_HOST || '').trim() || (env.POSTGRES_DB || '').trim()
  );

  if (urlText) {
    const url = new URL(urlText);
    const database = decodeURIComponent(url.pathname.replace(/^\//, ''));
    if (!database) {
      throw new Error('DATABASE_URL names no database; add the database to the URL.');
    }
    return {
      host: url.hostname,
      port: url.port ? Number.parseInt(url.port, 10) : TARGET_DEFAULTS.port,
      database,
      user: decodeURIComponent(url.username) || TARGET_DEFAULTS.user,
      password: decodeURIComponent(url.password) || TARGET_DEFAULTS.password,
      connectionString: urlText,
      source: writeUrl ? 'DATABASE_WRITE_URL' : 'DATABASE_URL',
      configured,
    };
  }

  const parts = {
    host: (env.POSTGRES_HOST || '').trim() || TARGET_DEFAULTS.host,
    port: Number.parseInt(env.POSTGRES_PORT || String(TARGET_DEFAULTS.port), 10),
    database: (env.POSTGRES_DB || '').trim() || TARGET_DEFAULTS.database,
    user: (env.POSTGRES_USER || '').trim() || TARGET_DEFAULTS.user,
    password: env.POSTGRES_PASSWORD || TARGET_DEFAULTS.password,
  };
  return {
    ...parts,
    connectionString: connectionStringFor(parts),
    source: configured ? 'POSTGRES_*' : 'defaults',
    configured,
  };
}

/**
 * The database a disposable-database harness may use, or null when none is
 * configured. Same precedence as the resolver — an explicit POSTGRES_DB wins —
 * but "nothing configured" stays visible instead of falling back to a real
 * database, because a test must skip rather than connect somewhere accidental.
 */
export function testDatabaseConnectionString(env = process.env) {
  // Deliberately DATABASE_URL only, and deliberately NOT the destructive-command
  // precedence: a harness has always used the URL the runner handed it, and .env
  // carries a POSTGRES_DB that would otherwise redirect every throwaway at the
  // application database.
  const url = (env.DATABASE_URL || '').trim();
  return url || null;
}

/** True when a harness has a database it may attempt at all. */
export function hasConfiguredDatabase(env = process.env) {
  return Boolean(
    (env.DATABASE_URL || '').trim() ||
      (env.POSTGRES_HOST || '').trim() ||
      (env.POSTGRES_DB || '').trim() ||
      (env.POSTGRES_USER || '').trim()
  );
}

/**
 * Point this process — and every server it spawns — at `url`.
 *
 * The explicit POSTGRES_DB is cleared, because it outranks DATABASE_URL: without
 * this, a harness that switched to a throwaway could still hand its child the
 * application database the ambient environment named.
 */
export function pointDatabaseAt(url) {
  process.env.DATABASE_URL = url;
  delete process.env.POSTGRES_DB;
}

/** Replace the database in a connection string, keeping host, credentials and options. */
export function withDatabase(connectionString, database) {
  const url = new URL(connectionString);
  url.pathname = `/${database}`;
  return url.toString();
}

/**
 * Assign POSTGRES_* values. An environment fixture — a test proving a closed
 * port fails closed — never a way to choose a target: the keys are validated so
 * this cannot be used to inject a connection string.
 */
export function setTargetEnvironment(values) {
  for (const [key, value] of Object.entries(values)) {
    if (!/^POSTGRES_(HOST|PORT|DB|USER|PASSWORD)$/.test(key)) {
      throw new Error(`setTargetEnvironment refuses to set ${key}`);
    }
    process.env[key] = value;
  }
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
