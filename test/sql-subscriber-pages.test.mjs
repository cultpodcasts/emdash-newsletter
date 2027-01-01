// What a page of the libSQL subscriber store reads: Turso counts the rows. SQLite does not report
// that, so these check the query plan of each statement the store sends. Local SQLite, in memory.
import assert from "node:assert/strict";
import { test } from "node:test";
import { libsqlSubscriberStore } from "@cultpodcasts/emdash-newsletter-sql";
import { createClient } from "@libsql/client";

const TABLE = "newsletter_subscribers";

/** A store of a few subscribers and suppressions, and the plan of the query it sends for a page. */
async function world(t) {
  const client = createClient({ url: ":memory:" });
  t.after(() => client.close());
  let sent;
  const store = libsqlSubscriberStore({
    execute: (statement) => {
      sent = statement;
      return client.execute(statement);
    },
  });
  const add = (id, document) => store.compareAndSet(id, null, { keyId: "k", ...document });
  for (let n = 0; n < 6; n++) {
    // Two share each time, so that pages turn between records of the same one.
    await add(`id${n}`, {
      status: n % 2 ? "pending" : "active",
      createdAt: `2030-01-0${1 + (n >> 1)}`,
      pendingSince: n,
      tokenHash: `hash${n}`,
    });
  }
  await add("gone", { status: "unsubscribed" });

  /** The first page and the next, each with the plan of its statement. */
  const pages = async (options) => {
    const found = [];
    let cursor;
    for (let n = 0; n < 2; n++) {
      const page = await store.query({ ...options, limit: 1, ...(cursor ? { cursor } : {}) });
      const { rows } = await client.execute({ sql: `EXPLAIN QUERY PLAN ${sent.sql}`, args: sent.args });
      found.push({ ids: page.items.map(({ id }) => id), plan: rows.map((row) => row.detail).join(" | ") });
      cursor = page.cursor;
    }
    return found;
  };
  return { store, add, pages };
}

test("libSQL reads: a send page starts at its place in the status index", async (t) => {
  const { pages } = await world(t);
  const [first, next] = await pages({ where: { status: "active" } });
  assert.equal(first.plan, `SEARCH ${TABLE} USING INDEX ${TABLE}_status (status=?)`);
  assert.equal(next.plan, `SEARCH ${TABLE} USING INDEX ${TABLE}_status (status=? AND id>?)`);
  assert.deepEqual([first.ids, next.ids], [["id0"], ["id2"]]);
});

test("libSQL reads: the admin's list is read along its index, from its place and with nothing to sort", async (t) => {
  const { pages } = await world(t);
  for (const [direction, expected] of [
    ["desc", [["id5"], ["id4"]]],
    ["asc", [["id0"], ["id1"]]],
  ]) {
    const [first, next] = await pages({
      where: { status: { in: ["active", "pending"] } },
      orderBy: { createdAt: direction },
    });
    for (const { plan } of [first, next]) {
      assert.match(plan, new RegExp(`^SEARCH ${TABLE} USING INDEX ${TABLE}_listed \\([^|]+$`), direction);
    }
    assert.match(next.plan, /\(created_at,id\)[<>]\(\?,\?\)/, direction);
    assert.deepEqual([first.ids, next.ids], expected, direction);
  }
});

test("libSQL reads: a lookup reads its own index, not the whole table in id order", async (t) => {
  const { pages } = await world(t);
  for (const [where, index, expected] of [
    [{ tokenHash: "hash3" }, "token_hash", [["id3"], ["id3"]]],
    [{ pendingSince: { lte: 1 } }, "pending_since", [["id0"], ["id1"]]],
    [{ tokenExpiresAt: { lte: 1 } }, "token_expires_at", [[], []]],
    [{ usedTokenExpiresAt: { lte: 1 } }, "used_token_expires_at", [[], []]],
  ]) {
    for (const { plan } of await pages({ where })) {
      assert.match(plan, new RegExp(`SEARCH ${TABLE} USING INDEX ${TABLE}_${index} \\(`), index);
    }
    assert.deepEqual((await pages({ where })).map(({ ids }) => ids), expected, index);
  }
});

test("libSQL reads: a record without the field a query is ordered by is left out of it", async (t) => {
  const { store } = await world(t);
  const { items } = await store.query({ orderBy: { createdAt: "desc" }, limit: 100 });
  assert.deepEqual(
    items.map(({ id }) => id),
    ["id5", "id4", "id3", "id2", "id1", "id0"],
  );
});

test("one person's delivery records are read along the index of their reference", async (t) => {
  const client = createClient({ url: ":memory:" });
  t.after(() => client.close());
  let sent;
  const store = libsqlSubscriberStore({
    execute: (statement) => {
      sent = statement;
      return client.execute(statement);
    },
  });
  const { deliveries } = store.records;
  for (let n = 0; n < 6; n++) {
    const subscriber = `s${n % 2}`;
    await deliveries.compareAndSet(`weekly.${n}/${subscriber}`, null, { campaign: `weekly.${n}`, subscriber, state: "sent" });
  }
  const asked = { where: { subscriber: "s1" }, orderBy: { subscriber: "asc" }, limit: 2 };
  const first = await deliveries.query(asked);
  const second = await deliveries.query({ ...asked, cursor: first.cursor });
  assert.deepEqual([...first.items, ...second.items].map(({ id }) => id), ["weekly.1/s1", "weekly.3/s1", "weekly.5/s1"]);
  const { rows } = await client.execute({ sql: `EXPLAIN QUERY PLAN ${sent.sql}`, args: sent.args });
  const plan = rows.map(({ detail }) => detail).join("; ");
  assert.match(plan, /USING INDEX newsletter_deliveries_subscriber/);
  assert.doesNotMatch(plan, /TEMP B-TREE/);
});

