import { Pool as NeonPool } from '@neondatabase/serverless';
import type { PgDatabase, PgQueryResultHKT } from 'drizzle-orm/pg-core';
import { drizzle as drizzleNeon } from 'drizzle-orm/neon-serverless';
import { drizzle as drizzleNodePg } from 'drizzle-orm/node-postgres';
import pg from 'pg';
import * as schema from './schema';

export type Db = PgDatabase<PgQueryResultHKT, typeof schema>;

export type DbDriver = 'node-postgres' | 'neon';

/** A drizzle instance on one connection checked out of a handle's pool. */
export interface DbSession {
  db: Db;
  /** Returns the connection to the pool, or with `destroy` closes it instead. */
  release: (destroy?: boolean) => void;
}

export interface DbHandle {
  db: Db;
  driver: DbDriver;
  /** Checks out one connection, for session settings that must stay off the shared pool. */
  connect: () => Promise<DbSession>;
  close: () => Promise<void>;
}

const LOCAL_HOSTS = new Set(['localhost', '127.0.0.1', '::1', '[::1]']);

/** node-postgres for a local database (dev, CI); the Neon serverless driver otherwise. */
export function driverFor(databaseUrl: string): DbDriver {
  return LOCAL_HOSTS.has(new URL(databaseUrl).hostname) ? 'node-postgres' : 'neon';
}

/** `driver` defaults to {@link driverFor}; tests override it to exercise the Neon driver locally. */
export function createDb(databaseUrl: string, driver = driverFor(databaseUrl)): DbHandle {
  if (driver === 'node-postgres') {
    const pool = new pg.Pool({ connectionString: databaseUrl });
    return {
      db: drizzleNodePg({ client: pool, schema }),
      driver,
      connect: async () => {
        const client = await pool.connect();
        return { db: drizzleNodePg({ client, schema }), release: (d) => client.release(d) };
      },
      close: () => pool.end(),
    };
  }
  const pool = new NeonPool({ connectionString: databaseUrl });
  return {
    db: drizzleNeon({ client: pool, schema }),
    driver,
    connect: async () => {
      const client = await pool.connect();
      return { db: drizzleNeon({ client, schema }), release: (d) => client.release(d) };
    },
    close: () => pool.end(),
  };
}

export function requireDatabaseUrl(env: NodeJS.ProcessEnv = process.env): string {
  const url = env.DATABASE_URL;
  if (!url) throw new Error('DATABASE_URL is not set (run `vercel env pull apps/api/.env.local`)');
  return url;
}
