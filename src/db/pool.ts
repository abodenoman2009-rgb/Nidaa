import { Pool, type PoolClient, type QueryResult, type QueryResultRow } from 'pg';

declare global {
  var _nidaaPgPool: Pool | undefined;
}

export function isPostgresConfigured(): boolean {
  return Boolean(process.env.DATABASE_URL?.trim());
}

export function getPgPool(): Pool {
  if (!isPostgresConfigured()) {
    throw new Error('POSTGRES_NOT_CONFIGURED');
  }

  if (!global._nidaaPgPool) {
    const connectionString = process.env.DATABASE_URL!.trim();
    const disableSsl =
      process.env.PGSSLMODE === 'disable' ||
      connectionString.includes('localhost') ||
      connectionString.includes('127.0.0.1');

    global._nidaaPgPool = new Pool({
      connectionString,
      ssl: disableSsl ? false : { rejectUnauthorized: false },
      max: Number(process.env.PG_POOL_MAX || 15),
      idleTimeoutMillis: 30_000,
      connectionTimeoutMillis: 15_000,
    });

    global._nidaaPgPool.on('error', (err) => {
      console.error('PostgreSQL pool idle error:', err.message);
    });
  }

  return global._nidaaPgPool;
}

export async function queryPg<T extends QueryResultRow = QueryResultRow>(
  sql: string,
  params: unknown[] = []
): Promise<QueryResult<T>> {
  const pool = getPgPool();
  return pool.query<T>(sql, params);
}

export async function withPgTransaction<T>(fn: (client: PoolClient) => Promise<T>): Promise<T> {
  const pool = getPgPool();
  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    const result = await fn(client);
    await client.query('COMMIT');
    return result;
  } catch (err) {
    try {
      await client.query('ROLLBACK');
    } catch (rollbackErr) {
      console.error('PostgreSQL rollback failed:', rollbackErr);
    }
    throw err;
  } finally {
    client.release();
  }
}

export async function closePgPool(): Promise<void> {
  if (global._nidaaPgPool) {
    const pool = global._nidaaPgPool;
    global._nidaaPgPool = undefined;
    await pool.end();
  }
}
