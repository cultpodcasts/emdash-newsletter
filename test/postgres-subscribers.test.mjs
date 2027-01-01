// The Postgres subscriber store against a real server, named by NEWSLETTER_TEST_POSTGRES_URL (CI
// starts one). Without it these are skipped, but for those of the statements sent, which need none.
import assert from "node:assert/strict";
import { test } from "node:test";
import { postgresSubscriberStore } from "@cultpodcasts/emdash-newsletter-sql";

const url = process.env.NEWSLETTER_TEST_POSTGRES_URL;

/** A client that records what it is sent, and answers that the tables are there and nothing is held. */
const recording = (sent = []) => ({
  sent,
  async query(text, values) {
    sent.push({ text, values });
    return { rows: /COUNT/.test(text) ? [{ total: "1000" }] : [], rowCount: 0 };
  },
});

test("Postgres statements: every value is numbered, and no read can be answered from Hyperdrive's cache", async () => {
  const client = recording();
  const store = postgresSubscriberStore(client);
  await store.getVersioned("a");
  await store.count({ status: "active" });
  await store.query({ where: { status: { in: ["active", "pending"] } }, orderBy: { createdAt: "desc" } });
  await store.records.deliveries.getMany(["a", "b"]);
  await store.compareAndSet("a", null, { status: "active" });
  for (const { text, values } of client.sent) {
    assert.doesNotMatch(text, /\?|\+id|\+status/, text);
    assert.equal(new Set(text.match(/\$\d+/g)).size, values.length, text);
    if (text.startsWith("SELECT")) assert.match(text, /^SELECT now\(\) AS asked_at, /);
  }
});

test("Postgres: a statement that is not answered is given up, and a missing client is refused", async () => {
  const silent = postgresSubscriberStore({ query: () => new Promise(() => {}) }, { timeoutMs: 20 });
  await assert.rejects(silent.count(), { name: "TimeoutError" });
  assert.throws(() => postgresSubscriberStore(undefined), /Postgres client/);
  assert.throws(() => postgresSubscriberStore(recording(), { dataLocation: " " }), /privacy facts/);
});

test("Postgres: an error creating the tables is passed on, unless another request created them", async () => {
  const failing = (code) =>
    postgresSubscriberStore({
      async query(text) {
        if (text.startsWith("CREATE")) throw Object.assign(new Error("no"), { code });
        return { rows: [{ total: "0" }], rowCount: 0 };
      },
    });
  await assert.rejects(failing("42501").getVersioned("a"), { code: "42501" });
  assert.equal(await failing("23505").count(), 0);
});

if (url) {
  test("Postgres: simultaneous first statements all succeed on an empty database", async (t) => {
    const { default: pg } = await import("pg");
    const schema = `newsletter_race_${process.pid}`;
    const pool = new pg.Pool({ connectionString: url, max: 8, options: `-c search_path=${schema}` });
    t.after(async () => {
      await pool.query(`DROP SCHEMA ${schema} CASCADE`);
      await pool.end();
    });
    for (let round = 0; round < 5; round++) {
      await pool.query(`DROP SCHEMA IF EXISTS ${schema} CASCADE`);
      await pool.query(`CREATE SCHEMA ${schema}`);
      const counts = await Promise.all(Array.from({ length: 8 }, () => postgresSubscriberStore(pool).count()));
      assert.deepEqual(counts, Array(8).fill(0), `round ${round}`);
    }
  });

  // The tests of sql-subscribers.test.mjs, on this server.
  process.env.NEWSLETTER_TEST_BACKEND = "postgres";
  await import("./sql-subscribers.test.mjs");
} else {
  test("Postgres: against a server", { skip: "NEWSLETTER_TEST_POSTGRES_URL is not set" }, () => {});
}
