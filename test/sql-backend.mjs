// Where sql-subscribers.test.mjs keeps its list: local SQLite through libSQL or, when
// NEWSLETTER_TEST_BACKEND is "postgres", the server at NEWSLETTER_TEST_POSTGRES_URL. A client from
// `connect` takes libSQL's `execute({ sql, args })` either way, for the tests' own statements.
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { libsqlRestoreRecord, libsqlSubscriberStore, postgresRestoreRecord, postgresSubscriberStore } from "@cultpodcasts/emdash-newsletter-sql";

export const backend = () => (process.env.NEWSLETTER_TEST_BACKEND === "postgres" ? postgres() : libsql());

async function libsql() {
  const { createClient } = await import("@libsql/client");
  const directory = await mkdtemp(join(tmpdir(), "newsletter-sql-"));
  const clients = [];
  let files = 0;
  return {
    NAME: "libSQL",
    subscriberStore: libsqlSubscriberStore,
    restoreRecord: libsqlRestoreRecord,
    connect(url = ":memory:") {
      const client = createClient({ url });
      clients.push(client);
      return client;
    },
    fileUrl: () => `file:${join(directory, `list-${++files}.db`).replaceAll("\\", "/")}`,
    /** Everything the database holds, as text. */
    stored: async (url) => (await readFile(url.slice("file:".length))).toString("latin1"),
    async close() {
      for (const client of clients) client.close();
      // Windows may still hold the file for a moment.
      await rm(directory, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 }).catch(() => {});
    },
  };
}

/** A schema of its own stands for each database file, and one for each database in memory. */
async function postgres() {
  const { default: pg } = await import("pg");
  const connectionString = process.env.NEWSLETTER_TEST_POSTGRES_URL;
  const admin = new pg.Pool({ connectionString, max: 2 });
  const pools = [];
  const schemas = new Map();
  let made = 0;
  const name = () => `newsletter_test_${process.pid}_${++made}`;
  const create = (schema) => {
    if (!schemas.has(schema)) schemas.set(schema, admin.query(`CREATE SCHEMA ${schema}`));
    return schemas.get(schema);
  };
  const connect = (schema = name()) => {
    // Idle connections are given up at once, or the many databases the tests make use all the server has.
    const pool = new pg.Pool({ connectionString, max: 3, idleTimeoutMillis: 100, options: `-c search_path=${schema}` });
    pools.push(pool);
    const query = async (text, values) => {
      await create(schema);
      return pool.query(text, values);
    };
    return {
      query,
      async execute(statement) {
        const { sql, args = [] } = typeof statement === "string" ? { sql: statement } : statement;
        const { rows, rowCount } = await query(sql, args);
        return { rows, rowsAffected: rowCount ?? 0 };
      },
    };
  };
  return {
    NAME: "Postgres",
    subscriberStore: postgresSubscriberStore,
    restoreRecord: postgresRestoreRecord,
    connect: (url) => connect(url === ":memory:" ? undefined : url),
    fileUrl: name,
    stored: async (schema) => {
      const { rows: tables } = await admin.query("SELECT tablename FROM pg_tables WHERE schemaname = $1", [schema]);
      const held = [];
      for (const { tablename } of tables) held.push((await admin.query(`SELECT * FROM ${schema}.${tablename}`)).rows);
      return JSON.stringify(held);
    },
    async close() {
      await Promise.all(pools.map((pool) => pool.end()));
      for (const schema of schemas.keys()) await admin.query(`DROP SCHEMA ${schema} CASCADE`);
      await admin.end();
    },
  };
}
