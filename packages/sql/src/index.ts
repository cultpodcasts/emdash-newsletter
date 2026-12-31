/**
 * The plugin's subscriber store on libSQL (Turso): the list, the delivery records, queued cleanups and
 * each send's place in the list. One row for each document the plugin keeps, with the values it looks
 * records up by copied into columns. Addresses and tokens in it are already encrypted or hashed by the
 * plugin, which holds the key; this never sees them.
 *
 * Every write is one conditional statement, so no transaction is needed for only one of simultaneous
 * writers to succeed. A record that is replaced or deleted leaves nothing of the earlier one in the
 * table.
 */
import type { ExternalSubscriberStore, RecordCollection } from "@cultpodcasts/emdash-newsletter";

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

const SCHEMA = TABLES.flatMap(({ name, columns, indexes }) => [
  `CREATE TABLE IF NOT EXISTS ${name} (id TEXT PRIMARY KEY, revision TEXT NOT NULL, data TEXT NOT NULL${Object.values(columns)
    .map((column) => `, ${column.join(" ")}`)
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
 * Equality, `{ in }` and `{ lte }`, which is what the plugin asks. In SQL, a `+` before a column stops
 * an index being used for it; `ordered` does that to the status.
 */
function conditions(table: Table, where: Where = {}, ordered = false): { sql: string[]; args: Value[] } {
  const sql: string[] = [];
  const args: Value[] = [];
  for (const [field, condition] of Object.entries(where)) {
    const name = (ordered && field === "status" ? "+" : "") + column(table, field);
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

/** One table with the operations of EmDash's plugin storage that the plugin uses. */
function collection(execute: Execute, table: Table): RecordCollection {
  const { name } = table;
  const names = ["data", ...Object.values(table.columns).map(([column]) => column)];
  const into = `INSERT INTO ${name} (id, revision, ${names.join(", ")}) VALUES `;
  const row = `(${marks(names.length + 2)})`;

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
      const written =
        expected === null
          ? await execute(`${into}${row} ON CONFLICT (id) DO NOTHING`, [id, revision, ...values(table, document)])
          : await execute(
              `UPDATE ${name} SET revision = ?, ${names.map((column) => `${column} = ?`).join(", ")} WHERE id = ? AND revision = ?`,
              [revision, ...values(table, document), id, expected],
            );
      return written.rowsAffected === 1 ? { applied: true, revision } : { applied: false };
    },

    async compareAndDelete(id, revision) {
      const { rowsAffected } = await execute(`DELETE FROM ${name} WHERE id = ? AND revision = ?`, [id, revision]);
      return { applied: rowsAffected === 1 };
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
      const { sql, args } = conditions(table, where, key !== null);
      if (key) sql.push(`${key} IS NOT NULL`);
      // By id when no order is asked for. A lookup by another field uses that field's index, so the
      // `+`: reading along the ids would read the whole table.
      const id = !key && Object.keys(where ?? {}).some((name) => name !== "status") ? "+id" : "id";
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

export function libsqlSubscriberStore(
  client: SqlClient,
  { dataLocation, backupRetention, timeoutMs = 10_000 }: SqlStoreOptions = {},
): ExternalSubscriberStore {
  if (typeof client?.execute !== "function") throw new Error("newsletter-sql: a libSQL client is needed");
  for (const fact of [dataLocation, backupRetention]) {
    if (fact !== undefined && !fact.trim()) throw new Error("newsletter-sql: privacy facts must be text, or left out");
  }

  const run = async (sql: string, args: Value[] = []) => {
    let timer: ReturnType<typeof setTimeout> | undefined;
    const timeout = new Promise<never>((_, reject) => {
      timer = setTimeout(
        () => reject(Object.assign(new Error("the database did not answer in time"), { name: "TimeoutError" })),
        timeoutMs,
      );
    });
    try {
      return await Promise.race([client.execute({ sql, args }), timeout]);
    } finally {
      clearTimeout(timer);
    }
  };

  let ready = false;
  /**
   * Creates the tables before the first statement, asking first, in one statement, whether they are
   * there: a host may allow one request only so many. Only success is remembered, never a promise: on
   * Cloudflare one left by a cancelled request may never settle, and would hold up all later ones.
   * Simultaneous first statements each create them, which `IF NOT EXISTS` allows.
   */
  const execute: Execute = async (sql, args) => {
    if (!ready) {
      const [row] = (await run(`SELECT COUNT(*) AS total FROM sqlite_master WHERE name IN (${marks(SCHEMA_NAMES.length)})`, SCHEMA_NAMES))
        .rows;
      if (Number(row!["total"]) < SCHEMA_NAMES.length) for (const statement of SCHEMA) await run(statement);
      ready = true;
    }
    return run(sql, args);
  };

  // The list has only the operations of it that the built-in provider uses.
  const { getVersioned, compareAndSet, compareAndDelete, query, count } = collection(execute, SUBSCRIBERS) as unknown as ExternalSubscriberStore;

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
      deliveries: collection(execute, DELIVERIES),
      cleanups: collection(execute, CLEANUPS),
      positions: collection(execute, POSITIONS),
    },
  };
}
