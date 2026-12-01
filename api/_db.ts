import pg from 'pg';

let pool: pg.Pool | null = null;

function resolveConnectionString(): string {
  const conn = process.env.DATABASE_URL || process.env.POSTGRES_URL;
  if (!conn) {
    throw new Error('DATABASE_URL environment variable is not configured.');
  }
  return conn;
}

export function getDbPool(): pg.Pool {
  if (!pool) {
    pool = new pg.Pool({
      connectionString: resolveConnectionString(),
      ssl: { rejectUnauthorized: false },
      max: 10,
      idleTimeoutMillis: 15000,
      connectionTimeoutMillis: 10000,
    });

    pool.on('error', (err) => {
      console.error('Neon DB Pool error:', err);
    });
  }
  return pool;
}

export async function queryDb<T = any>(
  text: string,
  params?: any[]
): Promise<pg.QueryResult<T>> {
  const p = getDbPool();
  return await p.query<T>(text, params);
}
