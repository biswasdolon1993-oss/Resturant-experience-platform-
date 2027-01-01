import { Pool } from 'pg';
import type { PoolConfig, QueryResult, QueryResultRow } from 'pg';

export interface SqlExecutor {
  query<R extends QueryResultRow = QueryResultRow>(
    text: string,
    values?: readonly unknown[],
  ): Promise<QueryResult<R>>;
}

interface PostgresClient extends SqlExecutor {
  release(): void;
}

interface PostgresPool extends SqlExecutor {
  connect(): Promise<PostgresClient>;
  end(): Promise<void>;
}

export interface Database extends SqlExecutor {
  transaction<T>(work: (transaction: SqlExecutor) => Promise<T>): Promise<T>;
  close(): Promise<void>;
}

/**
 * Creates the application database boundary around a pg-compatible pool.
 * The pool is owned by this instance and is closed by close().
 */
export function createDatabaseWithPool(pool: PostgresPool): Database {
  let closed = false;
  let closePromise: Promise<void> | undefined;

  function assertOpen(): void {
    if (closed) throw new Error('Database is closed.');
  }

  const database: Database = {
    async query<R extends QueryResultRow = QueryResultRow>(
      text: string,
      values: readonly unknown[] = [],
    ): Promise<QueryResult<R>> {
      assertOpen();
      return pool.query<R>(text, [...values]);
    },

    async transaction<T>(work: (transaction: SqlExecutor) => Promise<T>): Promise<T> {
      assertOpen();
      if (typeof work !== 'function') throw new TypeError('Transaction callback is required.');

      const client = await pool.connect();
      let began = false;
      let transactionActive = true;
      try {
        await client.query('BEGIN');
        began = true;
        const result = await work({
          async query<R extends QueryResultRow = QueryResultRow>(
            text: string,
            values: readonly unknown[] = [],
          ): Promise<QueryResult<R>> {
            if (!transactionActive) throw new Error('Transaction is no longer active.');
            return client.query<R>(text, [...values]);
          },
        });
        transactionActive = false;
        await client.query('COMMIT');
        began = false;
        return result;
      } catch (error) {
        transactionActive = false;
        if (began) {
          try {
            await client.query('ROLLBACK');
          } catch (rollbackError) {
            throw new AggregateError(
              [error, rollbackError],
              'Transaction failed and rollback could not be completed.',
            );
          }
        }
        throw error;
      } finally {
        transactionActive = false;
        client.release();
      }
    },

    async close(): Promise<void> {
      if (!closePromise) {
        closed = true;
        closePromise = pool.end();
      }
      await closePromise;
    },
  };

  return database;
}

/** Creates a database pool from standard node-postgres configuration. */
export function createPostgresDatabase(config: PoolConfig = {}): Database {
  return createDatabaseWithPool(new Pool(config) as unknown as PostgresPool);
}
