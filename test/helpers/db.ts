import { PGlite } from '@electric-sql/pglite';
import { connect, type Db, type Row } from '../../src/db/client.js';
import { migrate } from '../../src/db/schema.js';

interface Runner {
  query: (sql: string, params?: unknown[]) => Promise<{ rows: unknown[] }>;
}

/**
 * A fresh, migrated database for one test. By default it is an in-process Postgres, so the
 * tests need nothing installed. Set TEST_DATABASE_URL to run them against a real server
 * instead; its public schema is wiped first.
 */
export async function testDb(): Promise<Db> {
  const url = process.env.TEST_DATABASE_URL;
  let db: Db;
  if (url) {
    db = connect(url, null);
    await db.query('drop schema public cascade');
    await db.query('create schema public');
  } else {
    const lite = new PGlite();
    const wrap = (runner: Runner): Db => ({
      query: async <T extends Row>(sql: string, params: unknown[] = []) => (await runner.query(sql, params)).rows as T[],
      transaction: (run) => run(wrap(runner)),
      close: async () => undefined,
    });
    db = {
      ...wrap(lite),
      transaction: (run) => lite.transaction((tx) => run(wrap(tx))),
      close: () => lite.close(),
    };
  }
  await migrate(db);
  return db;
}
