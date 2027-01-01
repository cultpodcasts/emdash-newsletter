/**
 * The plugin's subscriber store on libSQL (Turso) or Postgres: the list, the delivery records, queued
 * cleanups and each send's place in the list. One row for each document the plugin keeps, with the values it looks
 * records up by copied into columns. Addresses and tokens in it are already encrypted or hashed by the
 * plugin, which holds the key; this never sees them.
 *
 * Also, for a database of its own, the record of unsubscribes and erasures kept for restores, which
 * can be on Cloudflare D1 too.
 *
 * Every write is one conditional statement, so no transaction is needed for only one of simultaneous
 * writers to succeed. A record that is replaced or deleted leaves nothing of the earlier one in the
 * table.
 */
import type {
  ExternalSubscriberStore,
  RecordCollection,
  RestoreEntry,
  RestoreKind,
  RestoreRecord,
} from "@cultpodcasts/emdash-newsletter";

export const PACKAGE_NAME = "@cultpodcasts/emdash-newsletter-sql";

type Value = string | number | null;

/**
 * What is needed of a client: `createClient` from `@libsql/client` fits, its `/web` one on
 * Cloudflare. Give it the database's primary URL, not a replica: whether someone is still subscribed
 * is read just before each email.
 */
export interface SqlClient {
  execute(statement: { sql: string; args: Value[] }): Promise<{
    rows: ReadonlyArray<Record<string, unknown>>;
    rowsAffected: number;
  }>;
}

/**
 * What is needed of a Postgres client: a `Pool` or `Client` from `pg` fits. On Cloudflare, connect
 * through Hyperdrive with its query caching off, with a new client for each query (see the README).
 * Give it the primary, not a replica.
 */
export interface PostgresClient {
  query(
    text: string,
    values: Value[],
  ): Promise<{
    rows: ReadonlyArray<Record<string, unknown>>;
    rowCount: number | null;
  }>;
}

/** What is needed of a Cloudflare D1 binding. */
export interface D1Client {
  prepare(sql: string): {
    bind(...values: Value[]): {
      all(): Promise<{ results: ReadonlyArray<Record<string, unknown>>; meta: { changes?: number } }>;
    };
  };
}

export interface SqlStoreOptions {
  /** Where the database is held, for the privacy text. Give only what you have checked. */
  dataLocation?: string;
  /** How long its backups are kept, for the privacy text. Give only what you have checked. */
  backupRetention?: string;
  /** How long to wait for one statement. Defaults to 10 seconds. */
  timeoutMs?: number;
}

type Columns = Record<string, readonly [name: string, type: "TEXT" | "INTEGER"]>;

interface Table {
  name: string;
  /** The fields that can be asked about, and their columns. */
  columns: Columns;
  /** By suffix, the columns of each index. */
  indexes: Record<string, string>;
}

const SUBSCRIBERS: Table = {
  name: "newsletter_subscribers",
  columns: {
    status: ["status", "TEXT"],
    createdAt: ["created_at", "TEXT"],
    tokenHash: ["token_hash", "TEXT"],
    tokenExpiresAt: ["token_expires_at", "INTEGER"],
    pendingSince: ["pending_since", "INTEGER"],
    usedTokenHash: ["used_token_hash", "TEXT"],
    usedTokenExpiresAt: ["used_token_expires_at", "INTEGER"],
  },
  // For the pages of a send and of the admin's list, then the lookups.
  indexes: {
    status: "status, id",
    listed: "created_at, id",
    token_hash: "token_hash",
    token_expires_at: "token_expires_at",
    pending_since: "pending_since",
    used_token_hash: "used_token_hash",
    used_token_expires_at: "used_token_expires_at",
  },
};

const DELIVERIES: Table = {
  name: "newsletter_deliveries",
  columns: { campaign: ["campaign", "TEXT"], state: ["state", "TEXT"], cut: ["cut", "INTEGER"] },
  indexes: { state: "campaign, state", cut: "campaign, cut" },
};

const CLEANUPS: Table = {
  name: "newsletter_cleanups",
  columns: { due: ["due", "INTEGER"], subscriber: ["subscriber", "TEXT"] },
  indexes: { due: "due, id", subscriber: "subscriber" },
};

const POSITIONS: Table = { name: "newsletter_send_positions", columns: {}, indexes: {} };

const TABLES = [SUBSCRIBERS, DELIVERIES, CLEANUPS, POSITIONS];

/** The tables and indexes, with a database's own types for the ids and the two kinds of column. */
const schema = (id: string, types: Record<"TEXT" | "INTEGER", string>) =>
  TABLES.flatMap(({ name, columns, indexes }) => [
    `CREATE TABLE IF NOT EXISTS ${name} (id ${id} PRIMARY KEY, revision TEXT NOT NULL, data TEXT NOT NULL${Object.values(columns)
      .map(([column, type]) => `, ${column} ${types[type]}`)
      .join("")})`,
    ...Object.entries(indexes).map(([suffix, on]) => `CREATE INDEX IF NOT EXISTS ${name}_${suffix} ON ${name} (${on})`),
  ]);

const SCHEMA_NAMES = TABLES.flatMap(({ name, indexes }) => [name, ...Object.keys(indexes).map((suffix) => `${name}_${suffix}`)]);

const column = ({ columns }: Table, field: string) => {
  // Refused, never ignored: leaving a condition out would widen what is matched.
  if (!Object.hasOwn(columns, field)) throw new Error("newsletter-sql: unknown field");
  return columns[field]![0];
};

type Where = Parameters<RecordCollection["count"]>[0];

/** SQLite has no booleans. */
const bound = (value: unknown): Value => (typeof value === "boolean" ? Number(value) : ((value ?? null) as Value));

/**
 * Equality, `{ in }` and `{ lte }`, which is what the plugin asks. In SQLite, a `+` before a column
 * stops an index being used for it; `unindexed` does that to the status.
 */
function conditions(table: Table, where: Where = {}, unindexed = false): { sql: string[]; args: Value[] } {
  const sql: string[] = [];
  const args: Value[] = [];
  for (const [field, condition] of Object.entries(where)) {
    const name = (unindexed && field === "status" ? "+" : "") + column(table, field);
    if (["string", "number", "boolean"].includes(typeof condition)) {
      sql.push(`${name} = ?`);
      args.push(bound(condition));
      continue;
    }
    const [operator, ...others] = Object.keys(condition ?? {});
    const { in: list, lte } = (condition ?? {}) as { in?: Value[]; lte?: Value };
    if (!others.length && operator === "in" && list?.length) {
      sql.push(`${name} IN (${list.map(() => "?").join(", ")})`);
      args.push(...list);
    } else if (!others.length && operator === "lte" && lte !== undefined) {
      sql.push(`${name} <= ?`);
      args.push(lte);
    } else throw new Error("newsletter-sql: unknown condition");
  }
  return { sql, args };
}

const clause = (sql: string[]) => (sql.length ? ` WHERE ${sql.join(" AND ")}` : "");

const marks = (count: number) => Array.from({ length: count }, () => "?").join(", ");

const values = ({ columns }: Table, document: object): Value[] => [
  JSON.stringify(document),
  ...Object.keys(columns).map((field) => bound((document as Record<string, unknown>)[field])),
];

type Execute = (sql: string, args?: Value[]) => ReturnType<SqlClient["execute"]>;

/** What differs between the databases. Statements are written with `?` for each value. */
interface Database {
  execute: Execute;
  /** The list's tables and indexes. */
  schema: string[];
  /** How many of so many names, given as values, exist, as `total`. */
  existing: (names: number) => string;
  /** Whether an error creating the schema only says that another request created it first. */
  createdElsewhere(error: unknown): boolean;
  /** SQLite needs telling which index not to use. Postgres chooses from its statistics. */
  hints: boolean;
  /**
   * The placeholder of a number in an insert. Postgres takes those of an insert of several rows for
   * text unless told.
   */
  number: string;
}

/**
 * Whether a conditional write was made. Above read committed, Postgres's default, the loser of two
 * simultaneous writers gets error 40001 in place of no rows: its statement changed nothing either way.
 * Only for one record: of several, it would hide that none was written.
 */
const wrote = (write: ReturnType<Execute>) =>
  write.then(
    ({ rowsAffected }) => rowsAffected === 1,
    (error: unknown) => {
      if ((error as { code?: string } | null)?.code === "40001") return false;
      throw error;
    },
  );

/** One table with the operations of EmDash's plugin storage that the plugin uses. */
function collection(execute: Execute, { hints, number }: Database, table: Table): RecordCollection {
  const { name } = table;
  const names = ["data", ...Object.values(table.columns).map(([column]) => column)];
  const into = `INSERT INTO ${name} (id, revision, ${names.join(", ")}) VALUES `;
  const numbers = Object.values(table.columns).map(([, type]) => (type === "INTEGER" ? number : "?"));
  const row = `(${["?", "?", "?", ...numbers].join(", ")})`;

  return {
    async getVersioned(id) {
      const [found] = (await execute(`SELECT revision, data FROM ${name} WHERE id = ?`, [id])).rows;
      return found ? { value: JSON.parse(String(found["data"])) as object, revision: String(found["revision"]) } : null;
    },

    async getMany(ids) {
      if (!ids.length) return new Map();
      const { rows } = await execute(`SELECT id, data FROM ${name} WHERE id IN (${marks(ids.length)})`, ids);
      return new Map(rows.map((found) => [String(found["id"]), JSON.parse(String(found["data"])) as object]));
    },

    async compareAndSet(id, expected, document) {
      // Random, so that a revision read before a delete never matches the record made after it.
      const revision = crypto.randomUUID();
      const applied = await wrote(
        expected === null
          ? execute(`${into}${row} ON CONFLICT (id) DO NOTHING`, [id, revision, ...values(table, document)])
          : execute(
              `UPDATE ${name} SET revision = ?, ${names.map((column) => `${column} = ?`).join(", ")} WHERE id = ? AND revision = ?`,
              [revision, ...values(table, document), id, expected],
            ),
      );
      return applied ? { applied: true, revision } : { applied: false };
    },

    async compareAndDelete(id, revision) {
      return { applied: await wrote(execute(`DELETE FROM ${name} WHERE id = ? AND revision = ?`, [id, revision])) };
    },

    async insertMany(items) {
      if (!items.length) return;
      await execute(
        `${into}${items.map(() => row).join(", ")} ON CONFLICT (id) DO NOTHING`,
        items.flatMap(({ id, data }) => [id, crypto.randomUUID(), ...values(table, data)]),
      );
    },

    async deleteMany(ids) {
      if (!ids.length) return 0;
      return (await execute(`DELETE FROM ${name} WHERE id IN (${marks(ids.length)})`, ids)).rowsAffected;
    },

    // A page reads no more than it has to: Turso counts the rows read.
    async query({ where, orderBy = {}, limit = 50, cursor } = {}) {
      const order = Object.entries(orderBy);
      const [field, direction] = order[0] ?? [];
      if (order.length > 1) throw new Error("newsletter-sql: one field to order by");
      const key = field ? column(table, field) : null;
      // In order (the admin's list), the order's index is read along, not the status's, which would
      // need every match sorted. A record without the field is left out.
      const { sql, args } = conditions(table, where, hints && key !== null);
      if (key) sql.push(`${key} IS NOT NULL`);
      // By id when no order is asked for. A lookup by another field uses that field's index, so the
      // `+`: reading along the ids would read the whole table.
      const id = hints && !key && Object.keys(where ?? {}).some((name) => name !== "status") ? "+id" : "id";
      const [way, after] = direction === "desc" ? ["DESC", "<"] : ["ASC", ">"];
      // With the id, a position stays good while records change.
      if (cursor) {
        const [value, last] = JSON.parse(atob(cursor)) as [Value, string];
        sql.push(key ? `(${key}, id) ${after} (?, ?)` : `${id} ${after} ?`);
        args.push(...(key ? [value, last] : [last]));
      }
      const size = Math.max(1, Math.min(limit, 100));
      const { rows } = await execute(
        `SELECT id, data, ${key ?? "''"} AS position FROM ${name}${clause(sql)} ORDER BY ${key ? `${key} ${way}, ` : ""}${id} ${way} LIMIT ?`,
        [...args, size + 1],
      );
      const items = rows.slice(0, size).map((found) => ({ id: String(found["id"]), data: JSON.parse(String(found["data"])) as object }));
      const hasMore = rows.length > size;
      const last = rows[size - 1];
      // Keys, ids and times are all ASCII, which is what btoa takes.
      return { items, hasMore, ...(hasMore && last ? { cursor: btoa(JSON.stringify([last["position"], last["id"]])) } : {}) };
    },

    async count(where) {
      const { sql, args } = conditions(table, where);
      const [found] = (await execute(`SELECT COUNT(*) AS total FROM ${name}${clause(sql)}`, args)).rows;
      return Number(found!["total"]);
    },
  };
}

/**
 * The database's `execute`, giving up after `timeoutMs`, and creating what is missing of `names`
 * before the first statement, asking first, in one statement, whether they are there: a host may allow
 * one request only so many. Only success is remembered, never a promise: on Cloudflare one left by a
 * cancelled request may never settle, and would hold up all later ones. Simultaneous first statements
 * each create them, which `IF NOT EXISTS` allows (Postgres can still fail one of them, saying it is
 * there already).
 */
function prepared(
  database: Database,
  timeoutMs: number,
  names: string[],
  create: (run: Execute) => Promise<void>,
  check?: (run: Execute) => Promise<void>,
): Execute {
  const run = async (sql: string, args: Value[] = []) => {
    let timer: ReturnType<typeof setTimeout> | undefined;
    const timeout = new Promise<never>((_, reject) => {
      timer = setTimeout(
        () => reject(Object.assign(new Error("the database did not answer in time"), { name: "TimeoutError" })),
        timeoutMs,
      );
    });
    try {
      return await Promise.race([database.execute(sql, args), timeout]);
    } finally {
      clearTimeout(timer);
    }
  };

  let ready = false;
  return async (sql, args) => {
    if (!ready) {
      await check?.(run);
      const [row] = (await run(database.existing(names.length), names)).rows;
      if (Number(row!["total"]) < names.length) await create(run);
      ready = true;
    }
    return run(sql, args);
  };
}

function checkFacts(facts: (string | undefined)[]) {
  if (facts.some((fact) => fact !== undefined && !fact.trim())) {
    throw new Error("newsletter-sql: privacy facts must be text, or left out");
  }
}

/** The store on one kind of database. */
function subscriberStore(
  database: Database,
  { dataLocation, backupRetention, timeoutMs = 10_000 }: SqlStoreOptions,
): ExternalSubscriberStore {
  checkFacts([dataLocation, backupRetention]);

  const execute = prepared(database, timeoutMs, SCHEMA_NAMES, async (run) => {
    for (const statement of database.schema) {
      await run(statement).catch((error: unknown) => {
        if (!database.createdElsewhere(error)) throw error;
      });
    }
  });

  const records = (table: Table) => collection(execute, database, table);

  // The list has only the operations of it that the built-in provider uses.
  const { getVersioned, compareAndSet, compareAndDelete, query, count } = records(SUBSCRIBERS) as unknown as ExternalSubscriberStore;

  return {
    getVersioned,
    compareAndSet,
    compareAndDelete,
    query,
    count,

    privacyFacts: {
      heldIn: "We keep the mailing list ourselves, in a database that we connect to for that purpose.",
      ...(dataLocation ? { dataLocation } : {}),
      ...(backupRetention ? { backupRetention } : {}),
    },

    records: {
      deliveries: records(DELIVERIES),
      cleanups: records(CLEANUPS),
      positions: records(POSITIONS),
    },
  };
}

const inSqlite = (execute: Execute): Database => ({
  execute,
  schema: schema("TEXT", { TEXT: "TEXT", INTEGER: "INTEGER" }),
  existing: (names) => `SELECT COUNT(*) AS total FROM sqlite_master WHERE name IN (${marks(names)})`,
  createdElsewhere: () => false,
  hints: true,
  number: "?",
});

function libsql(client: SqlClient): Database {
  if (typeof client?.execute !== "function") throw new Error("newsletter-sql: a libSQL client is needed");
  return inSqlite((sql, args = []) => client.execute({ sql, args }));
}

/** The Postgres codes for a table or index that another request has just created. */
const ALREADY_THERE = new Set(["23505", "42710", "42P07"]);

function postgres(client: PostgresClient): Database {
  if (typeof client?.query !== "function") throw new Error("newsletter-sql: a Postgres client is needed");
  return {
    execute: async (sql, args = []) => {
      let n = 0;
      // `now()` in each read stops Hyperdrive answering it from its cache, should that be left on:
      // a cached read could say that someone who has just unsubscribed still wants the email.
      const text = sql.replace(/^SELECT /, "SELECT now() AS asked_at, ").replace(/\?/g, () => `$${++n}`);
      const { rows, rowCount } = await client.query(text, args);
      return { rows, rowsAffected: rowCount ?? 0 };
    },
    // Byte order, as SQLite compares text, and times in milliseconds, which a number holds exactly.
    schema: schema('TEXT COLLATE "C"', { TEXT: 'TEXT COLLATE "C"', INTEGER: "DOUBLE PRECISION" }),
    // Looked for on the connection's `search_path`, which is where they are used from.
    existing: (names) =>
      `SELECT COUNT(to_regclass(names.name)) AS total FROM (VALUES ${Array.from({ length: names }, () => "(?::text)").join(", ")}) AS names(name)`,
    createdElsewhere: (error) => ALREADY_THERE.has((error as { code?: string } | null)?.code ?? ""),
    hints: false,
    number: "?::double precision",
  };
}

export function libsqlSubscriberStore(client: SqlClient, options: SqlStoreOptions = {}): ExternalSubscriberStore {
  return subscriberStore(libsql(client), options);
}

export function postgresSubscriberStore(client: PostgresClient, options: SqlStoreOptions = {}): ExternalSubscriberStore {
  return subscriberStore(postgres(client), options);
}

const RECORD = "newsletter_restore_record";
const MARKS = "newsletter_restore_mark";
/** What a database holding the list has: its own tables, or EmDash's plugin storage. */
const LIST_TABLES = [SUBSCRIBERS.name, "_plugin_storage"];
const KEY = "at, subscriber, kind, newsletter";

export interface RestoreRecordOptions {
  /** Where the database is held, for the privacy text. Give only what you have checked. */
  dataLocation?: string;
  /** How long its backups are kept, for the privacy text. Give only what you have checked. */
  backupRetention?: string;
  /** How long to wait for one statement. Defaults to 10 seconds. */
  timeoutMs?: number;
}

/** The record on one kind of database. "" stands for every newsletter, which no id can be. */
function restoreRecord(database: Database, { dataLocation, backupRetention, timeoutMs = 10_000 }: RestoreRecordOptions): RestoreRecord {
  checkFacts([dataLocation, backupRetention]);
  const text = database.hints ? "TEXT" : 'TEXT COLLATE "C"';
  const execute = prepared(
    database,
    timeoutMs,
    [RECORD, `${RECORD}_at`, MARKS],
    async (run) => {
      for (const statement of [
        `CREATE TABLE IF NOT EXISTS ${RECORD} (subscriber ${text} NOT NULL, kind ${text} NOT NULL, newsletter ${text} NOT NULL, at ${text} NOT NULL, key_id ${text} NOT NULL, PRIMARY KEY (subscriber, kind, newsletter))`,
        `CREATE INDEX IF NOT EXISTS ${RECORD}_at ON ${RECORD} (${KEY})`,
        `CREATE TABLE IF NOT EXISTS ${MARKS} (id ${text} PRIMARY KEY, mark ${text} NOT NULL)`,
      ]) {
        await run(statement).catch((error: unknown) => {
          if (!database.createdElsewhere(error)) throw error;
        });
      }
    },
    // Asked on every first use, not only when creating: the list may have been put there since.
    async (run) => {
      const [row] = (await run(database.existing(LIST_TABLES.length), LIST_TABLES)).rows;
      // Restoring that database would take the record back with the list.
      if (Number(row!["total"])) throw new Error("newsletter-sql: the restore record needs a database of its own");
    },
  );

  const entries = (rows: ReadonlyArray<Record<string, unknown>>): RestoreEntry[] =>
    rows.map((row) => ({
      subscriber: String(row["subscriber"]),
      keyId: String(row["key_id"]),
      kind: String(row["kind"]) as RestoreKind,
      newsletter: String(row["newsletter"]) || null,
      at: String(row["at"]),
    }));
  const select = `SELECT subscriber, kind, newsletter, at, key_id FROM ${RECORD}`;

  return {
    privacyFacts: { ...(dataLocation ? { dataLocation } : {}), ...(backupRetention ? { backupRetention } : {}) },
    async mark() {
      const [found] = (await execute(`SELECT mark FROM ${MARKS} WHERE id = ?`, ["latest"])).rows;
      return found ? String(found["mark"]) : null;
    },
    async setMark(mark) {
      await execute(`INSERT INTO ${MARKS} (id, mark) VALUES (?, ?) ON CONFLICT (id) DO UPDATE SET mark = excluded.mark`, ["latest", mark]);
    },
    async add({ subscriber, keyId, kind, newsletter, at }) {
      await execute(
        `INSERT INTO ${RECORD} (subscriber, kind, newsletter, at, key_id) VALUES (?, ?, ?, ?, ?) ` +
          `ON CONFLICT (subscriber, kind, newsletter) DO UPDATE SET at = excluded.at, key_id = excluded.key_id WHERE excluded.at > ${RECORD}.at`,
        [subscriber, kind, newsletter ?? "", at, keyId],
      );
    },
    async find(subscribers) {
      if (!subscribers.length) return [];
      const where = `WHERE subscriber IN (${marks(subscribers.length)})`;
      return entries((await execute(`${select} ${where} ORDER BY ${KEY}`, subscribers)).rows);
    },
    async page(limit, cursor) {
      const size = Math.max(1, Math.min(limit, 100));
      const after = cursor ? (JSON.parse(atob(cursor)) as Value[]) : [];
      const where = cursor ? `WHERE (${KEY}) > (?, ?, ?, ?)` : "";
      const { rows } = await execute(`${select} ${where} ORDER BY ${KEY} LIMIT ?`, [...after, size + 1]);
      const items = entries(rows.slice(0, size));
      const last = items.at(-1);
      // Hashes, kinds, ids and times are all ASCII, which is what btoa takes.
      const next =
        rows.length > size && last ? btoa(JSON.stringify([last.at, last.subscriber, last.kind, last.newsletter ?? ""])) : null;
      return { items, cursor: next };
    },
    async remove(subscribers, kinds) {
      if (!subscribers.length || !kinds.length) return;
      const where = `subscriber IN (${marks(subscribers.length)}) AND kind IN (${marks(kinds.length)})`;
      await execute(`DELETE FROM ${RECORD} WHERE ${where}`, [...subscribers, ...kinds]);
    },
    async removeBefore(at) {
      await execute(`DELETE FROM ${RECORD} WHERE at < ?`, [at]);
    },
  };
}

/** The record kept for restores. Give each a database of its own, never the one that holds the list. */
export function libsqlRestoreRecord(client: SqlClient, options: RestoreRecordOptions = {}): RestoreRecord {
  return restoreRecord(libsql(client), options);
}

export function postgresRestoreRecord(client: PostgresClient, options: RestoreRecordOptions = {}): RestoreRecord {
  return restoreRecord(postgres(client), options);
}

export function d1RestoreRecord(binding: D1Client, options: RestoreRecordOptions = {}): RestoreRecord {
  if (typeof binding?.prepare !== "function") throw new Error("newsletter-sql: a D1 binding is needed");
  const database = inSqlite(async (sql, args = []) => {
    const { results, meta } = await binding.prepare(sql).bind(...args).all();
    return { rows: results, rowsAffected: meta.changes ?? 0 };
  });
  return restoreRecord(database, options);
}
