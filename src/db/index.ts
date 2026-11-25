import { mkdirSync } from "node:fs";
import { fileURLToPath } from "node:url";
import type { PgDatabase, PgQueryResultHKT } from "drizzle-orm/pg-core";
import * as schema from "./schema.js";

export type DB = PgDatabase<PgQueryResultHKT, typeof schema>;

const MIGRATIONS = fileURLToPath(new URL("../../drizzle", import.meta.url));

// Arbitrary constant key for the migration advisory lock.
const MIGRATION_LOCK = 724_101;

let instance: DB | undefined;
let ready = false;
let closeClient: (() => Promise<void>) | undefined;

export function db(): DB {
  if (!instance) throw new Error("database not initialised");
  return instance;
}

export function dbReady(): boolean {
  return ready;
}

/**
 * Connect and migrate. Postgres when DATABASE_URL is set (Railway), otherwise
 * an embedded PGlite: a file under ./.data, or in-memory for tests.
 */
export async function initDb(databaseUrl: string, opts: { memory?: boolean } = {}): Promise<DB> {
  if (databaseUrl) {
    const { default: postgres } = await import("postgres");
    const { drizzle } = await import("drizzle-orm/postgres-js");
    const { migrate } = await import("drizzle-orm/postgres-js/migrator");
    // Migrate on one dedicated connection holding a Postgres advisory lock.
    // During a Railway deploy the old and new instance overlap briefly; the
    // lock makes a second booting instance wait, then find nothing to do,
    // instead of racing the same ALTER TABLE.
    const migrator = postgres(databaseUrl, { max: 1, onnotice: () => {} });
    try {
      await migrator`select pg_advisory_lock(${MIGRATION_LOCK})`;
      await migrate(drizzle(migrator), { migrationsFolder: MIGRATIONS });
      await migrator`select pg_advisory_unlock(${MIGRATION_LOCK})`;
    } finally {
      await migrator.end();
    }
    const client = postgres(databaseUrl, { max: 10, onnotice: () => {} });
    instance = drizzle(client, { schema }) as unknown as DB;
    closeClient = () => client.end({ timeout: 5 });
  } else {
    const { PGlite } = await import("@electric-sql/pglite");
    const { drizzle } = await import("drizzle-orm/pglite");
    const { migrate } = await import("drizzle-orm/pglite/migrator");
    let client;
    if (opts.memory) {
      client = new PGlite();
    } else {
      mkdirSync(".data", { recursive: true });
      client = new PGlite(".data/pglite");
    }
    const d = drizzle(client, { schema });
    await migrate(d, { migrationsFolder: MIGRATIONS });
    instance = d as unknown as DB;
    closeClient = () => client.close();
  }
  ready = true;
  return instance;
}

/** Close the connection pool (graceful shutdown). */
export async function closeDb(): Promise<void> {
  ready = false;
  await closeClient?.();
  closeClient = undefined;
}
