import { readFileSync } from 'node:fs';
import pg from 'pg';

export type Row = Record<string, unknown>;

/** The small slice of Postgres the bot uses, so tests can swap in an in-process database. */
export interface Db {
  query<T extends Row = Row>(sql: string, params?: unknown[]): Promise<T[]>;
  /** Run several statements that must all succeed or all be undone. */
  transaction<T>(run: (tx: Db) => Promise<T>): Promise<T>;
  close(): Promise<void>;
}

const LOCAL_HOSTS = new Set(['localhost', '127.0.0.1', '[::1]']);

/** A database on this machine, or on a host's private network, such as `postgres.railway.internal`. */
const isPrivateHost = (hostname: string) => LOCAL_HOSTS.has(hostname) || hostname.endsWith('.internal');

/**
 * Work out how to connect. With a CA file the connection is encrypted and the server's
 * certificate is checked against it. Without one, the connection string decides.
 */
export function connectionOptions(databaseUrl: string, caFile: string | null): pg.PoolConfig {
  const url = new URL(databaseUrl);
  if (caFile) {
    // An sslmode in the string would replace the settings below, so it is taken out.
    url.searchParams.delete('sslmode');
    return { connectionString: url.toString(), ssl: { ca: readFileSync(caFile, 'utf8') } };
  }
  if (!url.searchParams.has('sslmode') && !isPrivateHost(url.hostname)) {
    console.warn(
      'Warning: the database connection is not encrypted. Set DATABASE_CA_FILE to the ' +
        "database's CA certificate unless the bot and database share a private network.",
    );
  }
  return { connectionString: databaseUrl };
}

export function connect(databaseUrl: string, caFile: string | null): Db {
  const pool = new pg.Pool({ ...connectionOptions(databaseUrl, caFile), max: 5 });
  // An idle connection dropping must not take the bot down; the pool opens a new one.
  pool.on('error', (error) => console.error('Database connection error:', error.message));

  const wrap = (runner: { query: (sql: string, params?: unknown[]) => Promise<{ rows: unknown[] }> }): Db => ({
    query: async <T extends Row>(sql: string, params: unknown[] = []) => (await runner.query(sql, params)).rows as T[],
    transaction: (run) => run(wrap(runner)),
    close: async () => undefined,
  });

  return {
    query: async <T extends Row>(sql: string, params: unknown[] = []) => (await pool.query(sql, params)).rows as T[],
    transaction: async (run) => {
      const client = await pool.connect();
      try {
        await client.query('begin');
        const result = await run(wrap(client));
        await client.query('commit');
        return result;
      } catch (error) {
        await client.query('rollback');
        throw error;
      } finally {
        client.release();
      }
    },
    close: () => pool.end(),
  };
}
