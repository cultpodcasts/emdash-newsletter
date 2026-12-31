/**
 * The plugin's subscriber store on libSQL (Turso). One row for each address: the document the plugin
 * keeps, with the values it looks records up by copied into columns. Addresses and tokens in it are
 * already encrypted or hashed by the plugin, which holds the key; this never sees them.
 *
 * Every write is one conditional statement, so no transaction is needed for only one of simultaneous
 * writers to succeed. A record that is replaced or deleted leaves nothing of the earlier one in the
 * table.
 */
import type { ExternalSubscriberStore, SubscriberDocument } from "@cultpodcasts/emdash-newsletter";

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

const TABLE = "newsletter_subscribers";

/** The fields that can be asked about, and their columns. */
const COLUMNS = {
  status: ["status", "TEXT"],
  createdAt: ["created_at", "TEXT"],
  tokenHash: ["token_hash", "TEXT"],
  tokenExpiresAt: ["token_expires_at", "INTEGER"],
  pendingSince: ["pending_since", "INTEGER"],
  usedTokenHash: ["used_token_hash", "TEXT"],
  usedTokenExpiresAt: ["used_token_expires_at", "INTEGER"],
} as const;
type Field = keyof typeof COLUMNS;

const FIELDS = Object.keys(COLUMNS) as Field[];
const NAMES = FIELDS.map((field) => COLUMNS[field][0]);

const SCHEMA = [
  `CREATE TABLE IF NOT EXISTS ${TABLE} (id TEXT PRIMARY KEY, revision TEXT NOT NULL, data TEXT NOT NULL, ${FIELDS.map(
    (field) => COLUMNS[field].join(" "),
  ).join(", ")})`,
  // For the pages of a send and of the admin's list, then the lookups.
  `CREATE INDEX IF NOT EXISTS ${TABLE}_status ON ${TABLE} (status, id)`,
  `CREATE INDEX IF NOT EXISTS ${TABLE}_listed ON ${TABLE} (created_at, id)`,
  ...NAMES.filter((name) => name !== "status" && name !== "created_at").map(
    (name) => `CREATE INDEX IF NOT EXISTS ${TABLE}_${name} ON ${TABLE} (${name})`,
  ),
];

const column = (field: string) => {
  // Refused, never ignored: leaving a condition out would widen what is matched.
  if (!Object.hasOwn(COLUMNS, field)) throw new Error("newsletter-sql: unknown field");
  return COLUMNS[field as Field][0];
};

type Where = Parameters<ExternalSubscriberStore["count"]>[0];

/**
 * Equality, `{ in }` and `{ lte }`, which is what the plugin asks. In SQL, a `+` before a column stops
 * an index being used for it; `ordered` does that to the status.
 */
function conditions(where: Where = {}, ordered = false): { sql: string[]; args: Value[] } {
  const sql: string[] = [];
  const args: Value[] = [];
  for (const [field, condition] of Object.entries(where)) {
    const name = (ordered && field === "status" ? "+" : "") + column(field);
    if (typeof condition === "string" || typeof condition === "number") {
      sql.push(`${name} = ?`);
      args.push(condition);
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

const values = (document: SubscriberDocument): Value[] => [
  JSON.stringify(document),
  ...FIELDS.map((field) => (document as unknown as Record<Field, Value | undefined>)[field] ?? null),
];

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
   * Creates the table before the first statement. Only success is remembered, never a promise: on
   * Cloudflare one left by a cancelled request may never settle, and would hold up all later ones.
   * Simultaneous first statements each create it, which `IF NOT EXISTS` allows.
   */
  const execute = async (sql: string, args?: Value[]) => {
    if (!ready) {
      for (const statement of SCHEMA) await run(statement);
      ready = true;
    }
    return run(sql, args);
  };

  return {
    privacyFacts: {
      heldIn: "We keep the mailing list ourselves, in a database that we connect to for that purpose.",
      ...(dataLocation ? { dataLocation } : {}),
      ...(backupRetention ? { backupRetention } : {}),
    },

    async getVersioned(id) {
      const [row] = (await execute(`SELECT revision, data FROM ${TABLE} WHERE id = ?`, [id])).rows;
      return row ? { value: JSON.parse(String(row["data"])) as SubscriberDocument, revision: String(row["revision"]) } : null;
    },

    async compareAndSet(id, expected, document) {
      // Random, so that a revision read before a delete never matches the record made after it.
      const revision = crypto.randomUUID();
      const names = ["data", ...NAMES];
      const written =
        expected === null
          ? await execute(
              `INSERT INTO ${TABLE} (id, revision, ${names.join(", ")}) VALUES (${[id, revision, ...names].map(() => "?").join(", ")}) ON CONFLICT (id) DO NOTHING`,
              [id, revision, ...values(document)],
            )
          : await execute(
              `UPDATE ${TABLE} SET revision = ?, ${names.map((name) => `${name} = ?`).join(", ")} WHERE id = ? AND revision = ?`,
              [revision, ...values(document), id, expected],
            );
      return written.rowsAffected === 1 ? { applied: true, revision } : { applied: false };
    },

    async compareAndDelete(id, revision) {
      const { rowsAffected } = await execute(`DELETE FROM ${TABLE} WHERE id = ? AND revision = ?`, [id, revision]);
      return { applied: rowsAffected === 1 };
    },

    // A page reads no more than it has to: Turso counts the rows read.
    async query({ where, orderBy = {}, limit = 50, cursor } = {}) {
      const order = Object.entries(orderBy);
      const [field, direction] = order[0] ?? [];
      if (order.length > 1) throw new Error("newsletter-sql: one field to order by");
      const key = field ? column(field) : null;
      // In order (the admin's list), the order's index is read along, not the status's, which would
      // need every match sorted. A record without the field is left out.
      const { sql, args } = conditions(where, key !== null);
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
        `SELECT id, data, ${key ?? "''"} AS position FROM ${TABLE}${clause(sql)} ORDER BY ${key ? `${key} ${way}, ` : ""}${id} ${way} LIMIT ?`,
        [...args, size + 1],
      );
      const items = rows
        .slice(0, size)
        .map((row) => ({ id: String(row["id"]), data: JSON.parse(String(row["data"])) as SubscriberDocument }));
      const hasMore = rows.length > size;
      const last = rows[size - 1];
      // Keys, ids and times are all ASCII, which is what btoa takes.
      return { items, hasMore, ...(hasMore && last ? { cursor: btoa(JSON.stringify([last["position"], last["id"]])) } : {}) };
    },

    async count(where) {
      const { sql, args } = conditions(where);
      const [row] = (await execute(`SELECT COUNT(*) AS total FROM ${TABLE}${clause(sql)}`, args)).rows;
      return Number(row!["total"]);
    },
  };
}
