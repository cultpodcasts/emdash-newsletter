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

test("Postgres: a write refused for the isolation level was not applied, and other errors are passed on", async () => {
  const failing = (code) =>
    postgresSubscriberStore({
      async query(text) {
        if (/^(INSERT|UPDATE|DELETE)/.test(text)) throw Object.assign(new Error("no"), { code });
        return { rows: [{ total: "1000" }], rowCount: 0 };
      },
    });
  const refused = failing("40001");
  assert.deepEqual(await refused.compareAndSet("a", null, {}), { applied: false });
  assert.deepEqual(await refused.compareAndSet("a", "r", {}), { applied: false });
  assert.deepEqual(await refused.compareAndDelete("a", "r"), { applied: false });
  // Several records at once: saying nothing would lose or keep all of them unseen.
  await assert.rejects(refused.records.deliveries.insertMany([{ id: "a", data: {} }]), { code: "40001" });
  await assert.rejects(refused.records.deliveries.deleteMany(["a"]), { code: "40001" });
  await assert.rejects(failing("42501").compareAndSet("a", "r", {}), { code: "42501" });
  await assert.rejects(failing("42501").compareAndDelete("a", "r"), { code: "42501" });
});

if (url) {
  for (const isolation of ["repeatable read", "serializable"]) {
    test(`Postgres: under ${isolation}, the loser of two writes to one record is told it was not made`, async (t) => {
      const { default: pg } = await import("pg");
      const schema = `newsletter_isolation_${process.pid}`;
      const level = isolation.replace(" ", "\\ ");
      const pool = new pg.Pool({
        connectionString: url,
        max: 3,
        options: `-c search_path=${schema} -c default_transaction_isolation=${level}`,
      });
      const other = new pg.Client({ connectionString: url, options: `-c search_path=${schema}` });
      await other.connect();
      t.after(async () => {
        await other.end();
        await pool.query(`DROP SCHEMA ${schema} CASCADE`);
        await pool.end();
      });
      await pool.query(`CREATE SCHEMA ${schema}`);
      assert.equal((await pool.query("SHOW default_transaction_isolation")).rows[0].default_transaction_isolation, isolation);
      const codes = [];
      const store = postgresSubscriberStore({
        query: (text, values) =>
          pool.query(text, values).catch((error) => {
            codes.push(error.code);
            throw error;
          }),
      });
      const { revision } = await store.compareAndSet("a", null, { status: "pending" });

      /** Starts `write` while another transaction holds the row, which then commits a change to it. */
      const against = async (write) => {
        await other.query("BEGIN");
        await other.query("UPDATE newsletter_subscribers SET status = status WHERE id = 'a'");
        const result = write();
        const waiting = "SELECT 1 FROM pg_stat_activity WHERE wait_event_type = 'Lock' AND query LIKE '%newsletter_subscribers%'";
        for (let n = 0; !(await other.query(waiting)).rowCount; n++) {
          assert.ok(n < 500, "the write never waited for the row");
          // A transaction otherwise keeps showing the activity it first read.
          await other.query("SELECT pg_stat_clear_snapshot()");
          await new Promise((resolve) => setTimeout(resolve, 10));
        }
        await other.query("COMMIT");
        return result;
      };

      assert.deepEqual(await against(() => store.compareAndSet("a", revision, { status: "active" })), { applied: false });
      assert.deepEqual(await against(() => store.compareAndDelete("a", revision)), { applied: false });
      assert.deepEqual(codes, ["40001", "40001"]);
    });
  }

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
