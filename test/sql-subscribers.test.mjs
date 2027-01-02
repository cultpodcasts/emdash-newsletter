// The SQL subscriber stores against the subscriber provider contract, then under the plugin. libSQL
// is local SQLite, in memory or in a temporary file. postgres-subscribers.test.mjs runs the same tests
// against the Postgres server it is given.
import assert from "node:assert/strict";
import { after, test as nodeTest } from "node:test";
import { createNewsletterPlugin, PLUGIN_ID } from "@cultpodcasts/emdash-newsletter";
import { d1RestoreRecord } from "@cultpodcasts/emdash-newsletter-sql";
import { createFakeTransport } from "@cultpodcasts/emdash-newsletter/testing";
import { ContentRepository, PluginManager, SchemaRegistry } from "emdash";
import { runMigrations } from "emdash/db";
import { createDialect } from "emdash/db/sqlite";
import { createSettingsAccess, OptionsRepository, PluginStorageRepository } from "emdash/internal/plugins/host";
import { Kysely } from "kysely";
import { across, copyRecord } from "../packages/core/dist/move.js";
import { builtinSubscribers } from "../packages/core/dist/builtin-subscribers.js";
import { resolveOptions } from "../packages/core/dist/options.js";
import { unsubscribeLinks } from "../packages/core/dist/unsubscribe.js";
import { SUBSCRIBER_INDEXES } from "../packages/core/dist/subscribers.js";
import { openVaults } from "../packages/core/dist/vault.js";
import { subscriberProviderContract } from "./subscriber-provider-contract.mjs";
import { backend } from "./sql-backend.mjs";

const SITE = "https://news.example.com";
const EMAIL = "reader@example.org";
// A throwaway key, made for this run.
process.env.EMDASH_ENCRYPTION_KEY = `emdash_enc_v1_${Buffer.from(crypto.getRandomValues(new Uint8Array(32))).toString("base64url")}`;

const { NAME, subscriberStore, restoreRecord, connect, fileUrl, stored, close } = await backend();
after(close);
const test = (title, body) => nodeTest(title.replace("libSQL", NAME), body);

subscriberProviderContract(NAME, async ({ options, now }) => {
  const store = subscriberStore(connect());
  const vaults = await openVaults();
  return {
    provider: builtinSubscribers(store, options, { now, vaults }),
    held: async () =>
      (await store.query({ limit: 100 })).items.filter(({ data }) => data.status !== "unsubscribed" || data.email).length,
    consent: async (email) => (await store.getVersioned(await vaults[0].idFor(email)))?.value.subscriptions,
  };
});

/** A provider on its own connection to one database file. */
const providerOn = async (url, options = resolveOptions()) =>
  builtinSubscribers(subscriberStore(connect(url)), options, { now: Date.now, vaults: await openVaults() });

test("libSQL: of two confirms that both read before either writes, one succeeds", async () => {
  const store = subscriberStore(connect());
  let waiting = 0;
  let release;
  let bothRead;
  const overlapping = {
    ...store,
    async getVersioned(id) {
      const read = await store.getVersioned(id);
      if (bothRead) {
        if (++waiting === 2) release();
        await bothRead;
      }
      return read;
    },
  };
  const provider = builtinSubscribers(overlapping, resolveOptions(), { now: Date.now, vaults: await openVaults() });
  const { token } = await provider.signup({ email: EMAIL, newsletters: ["weekly"], source: "json" });
  bothRead = new Promise((resolve) => (release = resolve));
  const results = await Promise.all([provider.confirm(token), provider.confirm(token)]);
  assert.deepEqual(results.sort(), ["already-confirmed", "confirmed"]);
});

test("libSQL: of signups for one address over separate connections, one sends", async () => {
  const url = fileUrl();
  const providers = [await providerOn(url), await providerOn(url), await providerOn(url)];
  await providers[0].counts(); // creates the table, ahead of the race
  const made = await Promise.all(providers.map((p) => p.signup({ email: EMAIL, newsletters: ["weekly"], source: "json" })));
  assert.deepEqual(made.map(({ action }) => action).sort(), ["confirm", "none", "none"]);
});

test("libSQL: the file holds no address or link, and after unsubscribing only the keyed hash", async () => {
  const url = fileUrl();
  const provider = await providerOn(url);
  const { token } = await provider.signup({ email: EMAIL, newsletters: ["weekly"], source: "json" });
  await provider.confirm(token);
  const client = connect(url);
  const rows = async () => (await client.execute("SELECT * FROM newsletter_subscribers")).rows;
  const [before] = await rows();
  const bytes = await stored(url);
  for (const secret of [EMAIL, "example.org", token]) {
    assert.ok(!bytes.includes(secret), secret);
    assert.ok(!JSON.stringify(before).includes(secret), secret);
  }

  await provider.unsubscribe(before.id, null);
  const [left] = await rows();
  assert.deepEqual(JSON.parse(left.data), { status: "unsubscribed", keyId: JSON.parse(before.data).keyId });
  const columns = Object.entries({ ...left }).filter(([, value]) => value !== null);
  assert.deepEqual(columns.map(([name]) => name).filter((name) => Number.isNaN(Number(name))).sort(), [
    "data",
    "id",
    "revision",
    "status",
  ]);
});

test("libSQL: pages do not skip or repeat records, and an unknown condition is refused", async () => {
  const store = subscriberStore(connect());
  for (let n = 0; n < 5; n++) {
    await store.compareAndSet(`id${n}`, null, { status: "active", createdAt: `2030-01-0${1 + (n % 2)}`, keyId: "k" });
  }
  for (const orderBy of [undefined, { createdAt: "desc" }, { createdAt: "asc" }]) {
    const seen = [];
    let cursor;
    do {
      const page = await store.query({ where: { status: { in: ["active"] } }, orderBy, limit: 2, cursor });
      seen.push(...page.items.map(({ id }) => id));
      cursor = page.cursor;
      // A record leaving the list behind the reader does not move the reader's place.
      if (seen.length === 2) {
        const held = await store.getVersioned(seen[0]);
        await store.compareAndDelete(seen[0], held.revision);
      }
    } while (cursor);
    assert.equal(new Set(seen).size, 5, JSON.stringify(orderBy));
    assert.equal(seen.length, 5);
    await store.compareAndSet(seen[0], null, { status: "active", createdAt: "2030-01-01", keyId: "k" });
  }
  await assert.rejects(store.count({ email: "x" }), /unknown field/);
  await assert.rejects(store.query({ where: { createdAt: { gt: "x" } } }), /unknown condition/);
});

test("libSQL: a statement that is not answered is given up, and a missing client is refused", async () => {
  const never = () => new Promise(() => {});
  const silent = subscriberStore({ execute: never, query: never }, { timeoutMs: 20 });
  await assert.rejects(silent.count(), { name: "TimeoutError" });
  assert.throws(() => subscriberStore(undefined));
  assert.throws(() => createNewsletterPlugin({}, { subscriberStore: undefined }));
});

const block = (text) => ({
  _type: "block",
  _key: crypto.randomUUID(),
  style: "normal",
  markDefs: [],
  children: [{ _type: "span", _key: crypto.randomUUID(), text, marks: [] }],
});

/** The plugin on a libSQL list, in a site with its own in-memory database. */
async function site(subscriberStore, options, more = {}, transport = {}) {
  const fake = createFakeTransport(transport);
  const clock = { now: Date.parse("2030-01-01T00:01:00Z") };
  const logs = [];
  const scheduled = [];
  const db = new Kysely({ dialect: createDialect({ url: ":memory:" }) });
  await runMigrations(db);
  const registry = new SchemaRegistry(db);
  await registry.createCollection({ slug: "posts", label: "Posts", urlPattern: "/posts/{slug}" });
  await registry.createField("posts", { slug: "title", label: "Title", type: "string" });
  await registry.createField("posts", { slug: "content", label: "Content", type: "portableText" });
  const post = await new ContentRepository(db).create({
    type: "posts",
    slug: "week-1",
    status: "published",
    data: { title: "Weekly summary", content: [block("The first words")] },
    publishedAt: "2030-01-01T00:00:00.000Z",
  });
  const plugin = createNewsletterPlugin(options, { transports: [fake], now: () => clock.now, ...(subscriberStore ? { subscriberStore } : {}), ...more });
  const record = (level) => (message, data) => logs.push(`${level} ${message} ${JSON.stringify(data)}`);
  const cron = {
    list: async () => scheduled,
    schedule: async (name, { schedule }) => scheduled.push({ name, schedule }),
  };
  const runtime = (ctx) => ({
    ...ctx,
    content: ctx.content && { ...ctx.content, getPublicUrl: async () => `${SITE}/posts/week-1` },
    site: { ...ctx.site, name: "Example News", url: SITE },
    url: (path) => SITE + path,
    log: { debug: record("debug"), info: record("info"), warn: record("warn"), error: record("error") },
    cron,
  });
  for (const route of Object.values(plugin.routes)) {
    const handler = route.handler;
    route.handler = (ctx) => handler(runtime(ctx));
  }
  const hook = plugin.hooks.cron.handler;
  plugin.hooks.cron.handler = (event, ctx) => hook(event, runtime(ctx));
  const manager = new PluginManager({ db });
  manager.register(plugin);
  await manager.activate(PLUGIN_ID);
  const access = createSettingsAccess(new OptionsRepository(db), PLUGIN_ID, plugin.admin.settingsSchema);
  const settings = { fromAddress: "news@example.com", postalAddress: "1 Example Street", contactDetails: "hello@example.com" };
  for (const [key, value] of Object.entries(settings)) await access.set(key, value);

  const invoke = (route, body, method = "POST", query = "") =>
    manager.invokeRoute(PLUGIN_ID, route, {
      request: new Request(`${SITE}/_emdash/api/plugins/${PLUGIN_ID}/${route}${query}`, { method }),
      body,
    });
  const signup = (email) => invoke("signup", { email, newsletters: ["weekly"] });
  const confirm = (token) => invoke("confirm", { entries: [{ name: "token", kind: "text", value: token }] });
  const subscribe = async (email) => {
    assert.ok((await signup(email)).success);
    const [, token] = fake.sent.at(-1).message.text.match(/token=([A-Za-z0-9_-]{43})/);
    assert.equal((await confirm(token)).data.status, 303);
  };
  const admin = async (body) => (await invoke("admin", body)).data;
  const run = (name) => manager.invokeCronHook(PLUGIN_ID, { name, scheduledAt: new Date().toISOString() });
  const own = new PluginStorageRepository(db, PLUGIN_ID, "subscribers", SUBSCRIBER_INDEXES);
  const policy = async () => (await invoke("privacy-policy", undefined, "GET")).data;
  const approve = async () => {
    const preview = await admin({ type: "form_submit", action_id: "preview", values: { post: post.id, newsletter: "weekly" } });
    const button = preview.blocks.flatMap((b) => (b.type === "actions" ? b.elements : [])).find((b) => b.action_id === "approve");
    await admin({ type: "block_action", action_id: "approve", value: button.value });
  };
  const sends = new PluginStorageRepository(db, PLUGIN_ID, "sends", plugin.storage.sends.indexes);
  const send = async () => (await sends.query({})).items[0].data;
  const records = (name) => new PluginStorageRepository(db, PLUGIN_ID, name, plugin.storage[name].indexes);
  /** A signed-in admin, as the Subscribers page asks for. */
  const person = async (action_id, address, value = { address }) =>
    (
      await manager.invokeRoute(PLUGIN_ID, "admin", {
        request: new Request(`${SITE}/_emdash/api/plugins/${PLUGIN_ID}/admin`, { method: "POST", headers: { "x-emdash-request": "1" } }),
        user: { id: "admin-1", email: "admin@example.com", name: "Admin", role: 50, createdAt: new Date().toISOString() },
        body: { page: "/subscribers", type: "block_action", action_id, value },
      })
    ).data;
  return { manager, fake, clock, logs, post, invoke, signup, confirm, subscribe, admin, approve, send, run, own, policy, records, person, sends };
}

test("plugin on libSQL: signups are kept there, and a round-up run twice at once reaches each reader once", async () => {
  const store = subscriberStore(connect(fileUrl()));
  const s = await site(store);
  const readers = ["one@example.org", "two@example.org", "three@example.org"];
  for (const email of readers) await s.subscribe(email);
  assert.equal(await store.count({ status: "active" }), 3);
  assert.equal(await s.own.count(), 0, "nothing in the site's own storage");
  s.clock.now += 60_000;
  s.fake.sent.length = 0;

  await s.approve();
  for (let n = 0; n < 3; n++) await Promise.all([s.run("send-roundup"), s.run("send-roundup")]);
  assert.deepEqual(s.fake.sent.map(({ message }) => message.to).sort(), [...readers].sort());

  const link = new URL(s.fake.sent[0].message.headers["List-Unsubscribe"].slice(1, -1));
  assert.ok((await s.invoke("unsubscribe", undefined, "POST", link.search)).success);
  assert.equal(await store.count({ status: "active" }), 2);
  assert.equal(await store.count({ status: "unsubscribed" }), 1);
});

/** Writes that work until the given one, from which the database is gone. */
const failingFrom = (store, first) => {
  let writes = 0;
  return async (...args) => {
    if (++writes >= first) throw new Error("gone");
    return store.compareAndSet(...args);
  };
};

/** A store whose chosen write is made, and then not answered. */
const losingAnswer = (store, lost) => {
  let writes = 0;
  return {
    ...store,
    async compareAndSet(...args) {
      const result = await store.compareAndSet(...args);
      if (++writes === lost) throw Object.assign(new Error("the database did not answer in time"), { name: "TimeoutError" });
      return result;
    },
  };
};

test("plugin on libSQL: a signup written but not answered is not taken as emailed, and a retry sends it", async () => {
  const store = subscriberStore(connect());
  const s = await site(losingAnswer(store, 1));
  assert.equal((await s.signup(EMAIL)).status, 503);
  assert.equal(s.fake.sent.length, 0);
  assert.equal(await store.count({ status: "pending" }), 1, "the write landed");

  s.clock.now += 60_000;
  assert.ok((await s.signup(EMAIL)).success);
  assert.equal(s.fake.sent.length, 1, "well within resendMinutes");
});

test("plugin on libSQL: an email that went but could not be recorded as sent is still answered as sent", async () => {
  const store = subscriberStore(connect());
  const s = await site({ ...store, compareAndSet: failingFrom(store, 2) });
  assert.ok((await s.signup(EMAIL)).success);
  assert.equal(s.fake.sent.length, 1);
  assert.ok(s.logs.some((line) => line.includes("sent but not recorded")));
});

test("plugin on libSQL: an unreachable database fails signup, with nothing kept or sent and no detail logged", async () => {
  const secret = "libsql://secret-host.example?authToken=secret";
  const unreachable = () => Promise.reject(new Error(`cannot reach ${secret}`));
  const down = subscriberStore({ execute: unreachable, query: unreachable });
  const s = await site(down);
  const result = await s.signup(EMAIL);
  assert.equal(result.success, false);
  assert.equal(result.status, 503);
  const form = await s.invoke("signup-form", {
    entries: [
      { name: "email", kind: "text", value: EMAIL },
      { name: "newsletter", kind: "text", value: "weekly" },
    ],
  });
  assert.match(new Headers(form.data.headers).get("location"), /result=unavailable/);
  assert.equal(s.fake.sent.length, 0);
  assert.equal(await s.own.count(), 0);
  assert.ok(s.logs.some((line) => line.includes("subscriber database failed")));
  assert.ok(!s.logs.join("\n").includes("secret"), s.logs.join("\n"));
  // The privacy text does not need the database.
  assert.ok((await s.policy()).sections.length);
});

const textOf = async (s) =>
  (await s.policy()).sections.flatMap((section) => section.blocks.flatMap((b) => b.text ?? b.items)).join("\n");

/** A site that already had subscribers when it was given an external store. */
async function switched(store) {
  const s = await site(store);
  const vaults = await openVaults();
  const own = builtinSubscribers(s.own, resolveOptions(), { now: () => s.clock.now, vaults });
  const { token } = await own.signup({ email: EMAIL, newsletters: ["weekly"], source: "json" });
  await own.confirm(token);
  await own.signup({ email: "waiting@example.org", newsletters: ["weekly"], source: "json" });
  const unsubscribeAll = async () => {
    const id = await vaults[0].idFor(EMAIL);
    const links = await unsubscribeLinks(
      vaults[0],
      { url: (path) => SITE + path, pagePath: "/newsletter" },
      { subscriber: id, newsletter: null },
    );
    const link = new URL(links.headers["List-Unsubscribe"].slice(1, -1));
    return s.invoke("unsubscribe", undefined, "POST", link.search);
  };
  return { ...s, own: s.own, ownList: own, unsubscribeAll };
}

test("plugin on libSQL: while the site's own storage holds the list, it stays there and stays in use", async () => {
  const store = subscriberStore(connect(), { dataLocation: "Frankfurt" });
  const s = await switched(store);
  const text = await textOf(s);
  assert.match(text, /ourselves, in this website's own database\./);
  assert.doesNotMatch(text, /connect to for that purpose|Frankfurt|mailing list database/);

  assert.ok((await s.signup("new@example.org")).success);
  assert.equal(s.fake.sent.length, 1);

  assert.equal((await s.unsubscribeAll()).data.status, 200);
  assert.deepEqual(await s.ownList.suppression(EMAIL), { unsubscribed: true, reported: null });
  assert.equal(await store.count(), 0);

  s.clock.now += 8 * 24 * 60 * 60 * 1000;
  await s.run("purge-unconfirmed");
  assert.equal(await s.own.count(), 1, "the unconfirmed ones are gone, the unsubscribe remains");
});

test("plugin on libSQL: with records in both databases neither is used, and the privacy text names both", async () => {
  const store = subscriberStore(connect());
  await store.compareAndSet("a".repeat(64), null, { status: "unsubscribed", keyId: "k" });
  const s = await switched(store);
  assert.equal((await s.unsubscribeAll()).data.status, 503);
  assert.equal((await s.ownList.suppression(EMAIL)).unsubscribed, false);
  assert.match(await textOf(s), /this website's own database\. Some of it may also be in a separate database/);
});

test("plugin on libSQL: a send that cannot read the list says so, and pauses", async () => {
  const store = subscriberStore(connect());
  let down = false;
  const s = await site({
    ...store,
    query: (options) => (down ? Promise.reject(new Error("gone")) : store.query(options)),
  });
  await s.subscribe(EMAIL);
  s.clock.now += 60_000;
  s.fake.sent.length = 0;
  await s.approve();
  down = true;
  await s.run("send-roundup");
  assert.match((await s.send()).problem, /subscriber list could not be read/);
  for (let n = 0; n < 9; n++) await s.run("send-roundup");
  assert.equal((await s.send()).status, "paused");
  assert.equal(s.fake.sent.length, 0);
});

test("plugin on libSQL: the privacy text describes the separate database, and only what it was told", async () => {
  const privacy = { dataLocation: "Ireland", backupRetention: "30 days" };
  const text = async (store) =>
    (await (await site(store, { privacy })).policy()).sections
      .flatMap((section) => section.blocks.flatMap((b) => b.text ?? b.items))
      .join("\n");

  const plain = await text(subscriberStore(connect()));
  assert.match(plain, /in a database that we connect to for that purpose/);
  assert.match(plain, /This website's database is held in Ireland/);
  assert.match(plain, /Backups of this website's database are kept for 30 days/);
  assert.doesNotMatch(plain, /ourselves, in this website's own database|That database is held|mailing list database/);

  const told = await text(subscriberStore(connect(), { dataLocation: "Frankfurt", backupRetention: "one day" }));
  assert.match(told, /The mailing list database is held in Frankfurt\./);
  assert.match(told, /Backups of the mailing list database are kept for one day\./);

});

const TABLES = { deliveries: "newsletter_deliveries", cleanups: "newsletter_cleanups" };
const idOf = async (email) => (await openVaults())[0].idFor(email);
const sentTo = (s, email) => s.fake.sent.filter(({ message }) => message.to === email && message.subject === "Weekly summary").length;

/** A send approved and part done, with its records then put where the earlier build kept them. */
async function upgraded({ store, options, readers }) {
  const s = await site(store, options);
  for (const email of readers) await s.subscribe(email);
  s.clock.now += 60_000;
  s.fake.sent.length = 0;
  await s.approve();
  await s.run("send-roundup");
  const { items } = await store.records.deliveries.query({ limit: 100 });
  for (const { id, data } of items) await s.records("deliveries").put(id, data);
  await store.records.deliveries.deleteMany(items.map(({ id }) => id));
  const [{ id, data }] = (await s.sends.query({})).items;
  delete data.recordsApart; // Which the earlier build did not write.
  await s.sends.put(id, data);
  // A send that finished in that run holds no position.
  if (data.cursor) {
    const reference = data.cursor.slice("ref:".length);
    const { position } = (await store.records.positions.getVersioned(reference)).value;
    await s.sends.put(id, { ...data, cursor: position });
    await store.records.positions.deleteMany([reference]);
  }
  return { ...s, id };
}

const READERS = ["one@example.org", "two@example.org", "three@example.org"];

test("plugin on libSQL: records left in the site's storage are moved, and nobody is sent a round-up twice", async () => {
  const store = subscriberStore(connect(fileUrl()));
  const s = await upgraded({ store, options: { sendBatchSize: 1 }, readers: READERS });
  assert.equal(s.fake.sent.length, 1);
  assert.doesNotMatch((await s.send()).cursor, /^ref:/, "as the earlier build left it");
  const first = s.fake.sent[0].message.to;
  // Claims from a send of the earlier build: one for a reader not yet reached by it.
  const second = READERS.find((email) => email !== first);
  await s.records("deliveries").put(`${s.id}/${await idOf(second)}`, { campaign: s.id, state: "sent", at: "2030-01-01T00:00:00.000Z" });
  // More than one run moves, all ahead of the two claims.
  for (let n = 0; n < 600; n++) await s.records("deliveries").put(`0.${n}/old`, { campaign: `0.${n}`, subscriber: "old", state: "sent" });
  await s.records("cleanups").put("gone/_all", { subscriber: "gone", newsletter: null, before: "2029-01-01", due: s.clock.now + 1e9 });

  await s.run("send-roundup");
  assert.equal(s.fake.sent.length, 1, "nothing is sent while records are still to be moved");
  assert.ok((await s.records("deliveries").count()) > 0);
  for (let n = 0; n < 8; n++) await s.run("send-roundup");
  assert.equal((await s.send()).status, "sent");
  assert.equal(sentTo(s, first), 1);
  assert.equal(sentTo(s, second), 0, "its claim was moved before anything was sent");
  assert.equal(s.fake.sent.length, 2);
  assert.equal(await s.records("deliveries").count(), 0);
  assert.equal(await s.records("cleanups").count(), 0);
  assert.equal(await store.records.cleanups.count(), 1);
  assert.equal(await store.records.deliveries.count({ campaign: s.id }), 3);
});

test("plugin on libSQL: while records are being moved, an unsubscribe waits its turn and erasure says so", async () => {
  const store = subscriberStore(connect(fileUrl()));
  const s = await upgraded({ store, options: {}, readers: READERS.slice(0, 2) });
  assert.equal((await s.send()).status, "sent");
  for (let n = 0; n < 600; n++) await s.records("deliveries").put(`0.${n}/old`, { campaign: `0.${n}`, subscriber: "old", state: "sent" });
  const [leaver, eraser] = READERS;
  const header = s.fake.sent.find(({ message }) => message.to === leaver).message.headers["List-Unsubscribe"];
  assert.ok((await s.invoke("unsubscribe", undefined, "POST", new URL(header.slice(1, -1)).search)).success);
  const queued = async () => (await store.records.cleanups.query({})).items.map(({ data }) => data.subscriber);
  assert.deepEqual(await queued(), [await idOf(leaver)]);

  assert.match((await s.person("erase", eraser)).toast.message, /still being moved/);
  assert.match(JSON.stringify((await s.person("download", eraser)).blocks), /still being moved/);

  for (let n = 0; n < 6; n++) await s.run("send-roundup");
  assert.equal((await s.send()).recordsApart, true, "marked as its records moved");
  assert.deepEqual(await queued(), []);
  assert.equal(await s.records("deliveries").count(), 0);
  for (const email of [leaver, eraser]) {
    assert.equal((await store.records.deliveries.getVersioned(`${s.id}/${await idOf(email)}`)), null, email);
  }
});

test("plugin on libSQL: with the delivery records unreachable a send stalls and says why, and can still be cancelled", async () => {
  const store = subscriberStore(connect(fileUrl()));
  let down = false;
  const gone = (records) =>
    Object.fromEntries(
      Object.entries(records).map(([name, work]) => [name, (...args) => (down ? Promise.reject(new Error("secret")) : work(...args))]),
    );
  const s = await site({ ...store, records: { ...store.records, deliveries: gone(store.records.deliveries) } });
  await s.subscribe(EMAIL);
  s.clock.now += 60_000;
  s.fake.sent.length = 0;
  await s.approve();
  down = true;
  // The first run stops at the claim, and leaves its lease to run out.
  await s.run("send-roundup").catch(() => {});
  for (let n = 0; n < 10; n++) {
    s.clock.now += 3 * 60_000;
    await s.run("send-roundup");
  }
  assert.equal((await s.send()).status, "paused");
  assert.match((await s.send()).problem, /delivery records could not be read/);
  assert.equal(s.fake.sent.length, 0);
  const page = JSON.stringify(await s.admin({ type: "page_load", page: "/roundup" }));
  assert.match(page, /Cannot be counted just now/);
  assert.match(page, /Cancel send/);
  assert.ok(!s.logs.join("\n").includes("secret"));
});

test("libSQL: a database from before delivery records gets their tables, and after that one statement finds them", async () => {
  const url = fileUrl();
  const client = connect(url);
  const statements = [];
  // libSQL's store calls `execute`, Postgres's `query`.
  const counted = () =>
    subscriberStore({
      execute: (statement) => (statements.push(statement.sql), client.execute(statement)),
      query: (text, values) => (statements.push(text), client.query(text, values)),
    });
  await counted().count();
  for (const table of ["newsletter_deliveries", "newsletter_cleanups", "newsletter_send_positions"]) {
    await client.execute(`DROP TABLE ${table}`);
  }
  await counted().records.deliveries.count();
  statements.length = 0;
  await counted().records.deliveries.count();
  assert.equal(statements.length, 2, statements.join("\n"));
});

test("plugin on libSQL: a store that cannot hold delivery records is refused", () => {
  const { records: _, ...old } = subscriberStore(connect());
  assert.throws(() => createNewsletterPlugin({}, { subscriberStore: old }), /cannot hold delivery records/);
});

/** Positions held in the subscriber database. */
const positionsIn = async (store) => (await store.records.positions.query({ limit: 100 })).items.length;

test("plugin on libSQL: while moving fails, the waiting send says why and pauses", async () => {
  const store = subscriberStore(connect(fileUrl()));
  let down = false;
  const deliveries = {
    ...store.records.deliveries,
    insertMany: (items) => (down ? Promise.reject(new Error("gone")) : store.records.deliveries.insertMany(items)),
  };
  const s = await upgraded({
    store: { ...store, records: { ...store.records, deliveries } },
    options: { sendBatchSize: 1 },
    readers: READERS,
  });
  down = true;
  await s.run("send-roundup");
  assert.match((await s.send()).problem, /could not be moved to the database that holds the list/);
  assert.equal((await s.send()).status, "sending");
  for (let n = 0; n < 9; n++) await s.run("send-roundup");
  assert.equal((await s.send()).status, "paused");
  assert.equal(s.fake.sent.length, 1);
});

test("plugin on libSQL: a long move is said on the send and does not pause it", async () => {
  const store = subscriberStore(connect(fileUrl()));
  const s = await upgraded({ store, options: { sendBatchSize: 1 }, readers: READERS });
  for (let n = 0; n < 600; n++) await s.records("deliveries").put(`0.${n}/old`, { campaign: `0.${n}`, subscriber: "old", state: "sent" });
  await s.run("send-roundup");
  const { status, stalls, problem } = await s.send();
  assert.deepEqual([status, stalls], ["sending", 0]);
  assert.match(problem, /still being moved/);
});

test("plugin on libSQL: of two movers one waits, so an erased record is not put back", async () => {
  const store = subscriberStore(connect(fileUrl()));
  let hold = null;
  let reached;
  const deliveries = {
    ...store.records.deliveries,
    async insertMany(items) {
      const waiting = hold;
      hold = null;
      if (waiting) {
        reached();
        await waiting;
      }
      return store.records.deliveries.insertMany(items);
    },
  };
  const s = await upgraded({ store: { ...store, records: { ...store.records, deliveries } }, options: {}, readers: [EMAIL] });
  const key = `${s.id}/${await idOf(EMAIL)}`;
  let release;
  hold = new Promise((resolve) => (release = resolve));
  const atInsert = new Promise((resolve) => (reached = resolve));
  const first = s.run("send-roundup");
  await atInsert;
  assert.match((await s.person("erase", EMAIL)).toast.message, /still being moved/);
  release();
  await first;
  assert.doesNotMatch((await s.person("erase", EMAIL)).toast.message, /still being moved/);
  assert.equal(await store.records.deliveries.getVersioned(key), null);
  assert.equal(await s.records("deliveries").count(), 0);
});

test("plugin on libSQL: approving a cancelled send again leaves no position behind", async () => {
  const store = subscriberStore(connect(fileUrl()));
  const s = await site(store, { sendBatchSize: 1 });
  for (const email of READERS) await s.subscribe(email);
  s.clock.now += 60_000;
  await s.approve();
  await s.run("send-roundup");
  assert.equal(await positionsIn(store), 1);
  const [{ id }] = (await s.sends.query({})).items;
  await s.admin({ type: "block_action", action_id: "cancel", value: { id } });
  assert.equal(await positionsIn(store), 0, "a cancelled send holds no place in the list");
  await s.approve();
  assert.equal(await positionsIn(store), 0);
});

test("plugin on libSQL: a cancelled send's records there are deleted after 30 days, one from an earlier build too", async () => {
  const store = subscriberStore(connect(fileUrl()));
  const s = await site(store, { sendBatchSize: 1 });
  for (const email of READERS) await s.subscribe(email);
  s.clock.now += 60_000;
  await s.approve();
  await s.run("send-roundup");
  // As an earlier build left it: its place in the list kept, and no time of cancelling.
  const [{ id, data }] = (await s.sends.query({})).items;
  await s.sends.put(id, { ...data, status: "cancelled", leaseUntil: 0 });
  await s.run("send-roundup");
  assert.equal(await positionsIn(store), 0);
  assert.equal(await store.records.deliveries.count(), 1);
  s.clock.now += 30 * 24 * 60 * 60_000;
  await s.run("send-roundup");
  assert.equal(await store.records.deliveries.count(), 0);
  assert.equal((await s.send()).status, "closed");
  assert.equal((await s.send()).counts.sent, 1);
});

test("plugin on libSQL: erasure and expiry delete a position that no send holds", async () => {
  const store = subscriberStore(connect(fileUrl()));
  const s = await site(store);
  await s.subscribe(EMAIL);
  s.clock.now += 60_000;
  await s.approve();
  await s.run("send-roundup");
  const orphan = async () => store.records.positions.compareAndSet(crypto.randomUUID(), null, { position: "left" });
  await orphan();
  await s.person("erase", "someone@example.org");
  assert.equal(await positionsIn(store), 0, "erasure");
  await orphan();
  s.clock.now += 31 * 24 * 60 * 60_000;
  await s.run("send-roundup");
  assert.equal(await positionsIn(store), 0, "expiry");
});

test("plugin on libSQL: while the subscriber database is not in use, a send's due date and counts are left", async () => {
  const store = subscriberStore(connect(fileUrl()));
  const s = await site(store);
  await s.subscribe(EMAIL);
  s.clock.now += 60_000;
  await s.approve();
  await s.run("send-roundup");
  assert.equal((await s.send()).status, "sent");
  // Both now hold subscribers, so neither list is used and the records looked at are the site's.
  await s.own.put("a".repeat(64), { status: "unsubscribed", keyId: "k" });
  s.clock.now += 31 * 24 * 60 * 60_000;
  await s.run("send-roundup");
  const { recordsDue, counts } = await s.send();
  assert.ok(recordsDue > s.clock.now, "kept, and put back");
  assert.equal(counts, undefined);
  assert.match(JSON.stringify(await s.admin({ type: "page_load", page: "/roundup" })), /Cannot be counted just now/);
  await s.own.delete("a".repeat(64));
  s.clock.now = recordsDue;
  await s.run("send-roundup");
  assert.equal((await s.send()).counts.sent, 1);
  assert.equal((await s.send()).recordsDue, undefined);
  assert.equal(await store.records.deliveries.count(), 0);
});

test("plugin on libSQL: records brought back to a send whose records were deleted are deleted again", async () => {
  const store = subscriberStore(connect(fileUrl()));
  const s = await site(store);
  await s.subscribe(EMAIL);
  await s.approve();
  await s.run("send-roundup");
  await s.run("send-roundup");
  assert.equal((await s.send()).status, "sent");
  const { items } = await store.records.deliveries.query({ limit: 10 });
  assert.equal(items.length, 1);
  s.clock.now += 30 * 24 * 60 * 60_000;
  await s.run("send-roundup");
  assert.equal(await store.records.deliveries.count(), 0);
  assert.equal((await s.send()).recordsDue, undefined);
  // As restoring that database to before the deletion would.
  await store.records.deliveries.insertMany(items);
  s.clock.now += 60 * 60_000;
  await s.run("send-roundup");
  assert.equal(await store.records.deliveries.count(), 0);
  assert.equal(s.fake.sent.filter(({ message }) => message.newsletter).length, 1);
});

const DAY = 24 * 60 * 60 * 1000;
const TWO = { newsletters: [{ id: "weekly", name: "Weekly" }, { id: "daily", name: "Daily" }] };

/** A list that can be swapped for a copy made earlier, as a restore does. */
function restorable() {
  let current = subscriberStore(connect(fileUrl()));
  const of = (target) =>
    new Proxy({}, { get: (_, name) => (...args) => target()[name](...args) });
  const collections = ["deliveries", "cleanups", "positions"];
  const store = {
    ...Object.fromEntries(["getVersioned", "compareAndSet", "compareAndDelete", "query", "count"].map((name) => [name, (...args) => current[name](...args)])),
    privacyFacts: current.privacyFacts,
    records: Object.fromEntries(collections.map((name) => [name, of(() => current.records[name])])),
  };
  /** Copies what is held now; the returned function puts the site on that copy. */
  const backUp = async () => {
    const copy = subscriberStore(connect(fileUrl()));
    const into = async (from, to) => {
      const { items } = await from.query({ limit: 100 });
      for (const { id, data } of items) await to.compareAndSet(id, null, data);
    };
    await into(current, copy);
    for (const name of collections) await into(current.records[name], copy.records[name]);
    return () => (current = copy);
  };
  return { store, backUp };
}

/** The list, a record of its own, and a site on both. */
async function recorded(options = TWO, transport = {}) {
  const list = restorable();
  const record = restoreRecord(connect(fileUrl()));
  const s = await site(list.store, options, { restoreRecord: record }, transport);
  const subscribeTo = async (email, newsletters) => {
    assert.ok((await s.invoke("signup", { email, newsletters })).success);
    const [, token] = s.fake.sent.at(-1).message.text.match(/token=([A-Za-z0-9_-]{43})/);
    await s.invoke("confirm", { entries: [{ name: "token", kind: "text", value: token }] });
    s.clock.now += 60_000;
  };
  const vaults = await openVaults();
  const unsubscribe = async (email, newsletter) => {
    const site = { url: (path) => SITE + path, pagePath: "/newsletter" };
    const links = await unsubscribeLinks(vaults[0], site, { subscriber: await vaults[0].idFor(email), newsletter });
    const link = new URL(links.headers["List-Unsubscribe"].slice(1, -1));
    const result = await s.invoke("unsubscribe", undefined, "POST", link.search);
    s.clock.now += 60_000;
    return result.data.status;
  };
  const suppressions = (action_id, value) =>
    s.invoke("admin", { page: "/suppressions", type: "block_action", action_id, value }).then(({ data }) => data);
  const asAdmin = async (action_id, value) =>
    (
      await s.manager.invokeRoute(PLUGIN_ID, "admin", {
        request: new Request(`${SITE}/_emdash/api/plugins/${PLUGIN_ID}/admin`, { method: "POST", headers: { "x-emdash-request": "1" } }),
        user: { id: "admin-1", email: "admin@example.com", name: "Admin", role: 50, createdAt: new Date().toISOString() },
        body: { page: "/suppressions", type: "block_action", action_id, value },
      })
    ).data;
  const held = async (email) => (await list.store.getVersioned(await idOf(email)))?.value ?? null;
  const newslettersOf = async (email) => Object.keys((await held(email))?.subscriptions ?? {}).sort();
  const entries = async () => (await record.page(100)).items;
  const kindsOf = async (email) => {
    const id = await idOf(email);
    return (await record.find([id])).map(({ kind, newsletter }) => `${kind}/${newsletter ?? "all"}`).sort();
  };
  return { ...s, ...list, record, subscribeTo, unsubscribe, suppressions, asAdmin, held, newslettersOf, entries, kindsOf };
}

const PEOPLE = {
  left: "left@example.org",
  erased: "erased@example.org",
  partial: "partial@example.org",
  removed: "removed@example.org",
  back: "back@example.org",
  stays: "stays@example.org",
};

const HOUR = 60 * 60 * 1000;

/** Runs the scheduled purge until it has been through the whole record. */
async function sweep(s) {
  s.clock.now += HOUR;
  for (let run = 0; run < 12; run++) await s.run("purge-unconfirmed");
}

/** Presses the admin's button until the whole record has been applied. */
async function reapplyAll(s) {
  let cursor;
  let changed = 0;
  for (let press = 0; press < 20; press++) {
    const done = await s.asAdmin("reapply", cursor ? { cursor } : {});
    changed += Number(done.toast.message.match(/, (\d+) changed/)[1]);
    cursor = done.blocks.flatMap((b) => b.elements ?? []).find((b) => b.action_id === "reapply")?.value.cursor;
    if (!cursor) return changed;
  }
  assert.fail("the record was never finished");
}

/** Everyone subscribed to both, a backup taken, and then each does their thing. */
async function beforeAndAfterBackup(options) {
  const s = await recorded(options);
  for (const email of Object.values(PEOPLE)) await s.subscribeTo(email, ["weekly", "daily"]);
  const restore = await s.backUp();
  assert.equal(await s.unsubscribe(PEOPLE.left, null), 200);
  assert.equal(await s.unsubscribe(PEOPLE.partial, "weekly"), 200);
  assert.match((await s.person("erase", PEOPLE.erased)).toast.message, /Erased/);
  await s.person("remove", PEOPLE.removed);
  assert.equal(await s.unsubscribe(PEOPLE.back, null), 200);
  return { ...s, restore };
}

test("plugin on libSQL: each unsubscribe and erasure is recorded outside the list, without the address", async () => {
  const s = await beforeAndAfterBackup();
  assert.deepEqual(await s.kindsOf(PEOPLE.left), ["unsubscribe/all"]);
  assert.deepEqual(await s.kindsOf(PEOPLE.partial), ["unsubscribe/weekly"]);
  assert.deepEqual(await s.kindsOf(PEOPLE.erased), ["erase/all", "unsubscribe/all"]);
  assert.deepEqual(await s.kindsOf(PEOPLE.removed), ["unsubscribe/all"]);
  assert.deepEqual(await s.kindsOf(PEOPLE.stays), []);
  assert.ok(!JSON.stringify(await s.entries()).includes("@"));
  assert.match(JSON.stringify((await s.person("download", PEOPLE.left)).blocks), /restoreRecord/);
  assert.match(await textOf(s), /a note is deleted after 30 days/i);
});

test("plugin on libSQL: after a restore, re-applying the record undoes nothing done since and is safe to repeat", async () => {
  const s = await beforeAndAfterBackup();
  s.restore();
  assert.deepEqual(await s.newslettersOf(PEOPLE.left), ["daily", "weekly"], "the restore brought them back");
  const byToken = await s.suppressions("page_load");
  assert.match(JSON.stringify(byToken.blocks), /Signed-in admins only/, "a token cannot re-apply");

  await reapplyAll(s);
  for (const email of [PEOPLE.left, PEOPLE.erased, PEOPLE.removed, PEOPLE.back]) {
    assert.equal((await s.held(email)).status, "unsubscribed", email);
    assert.equal((await s.held(email)).email, undefined, email);
  }
  assert.deepEqual(await s.newslettersOf(PEOPLE.partial), ["daily"]);
  assert.deepEqual(await s.newslettersOf(PEOPLE.stays), ["daily", "weekly"]);
  assert.equal(await reapplyAll(s), 0);

  s.clock.now += 60 * 60_000;
  await s.subscribeTo(PEOPLE.back, ["weekly"]);
  await reapplyAll(s);
  assert.deepEqual(await s.newslettersOf(PEOPLE.back), ["weekly"], "confirmed since, so it stays");
});

test("plugin on libSQL: a restored list is not sent to anyone the record names, straight after the restore", async () => {
  const s = await beforeAndAfterBackup({ ...TWO, sendBatchSize: 10 });
  s.restore();
  s.fake.sent.length = 0;
  await s.approve();
  for (let n = 0; n < 4; n++) await s.run("send-roundup");
  assert.deepEqual(s.fake.sent.map(({ message }) => message.to), [PEOPLE.stays]);
  assert.equal((await s.send()).status, "sent");
});

test("plugin on libSQL: the scheduled tasks bring a restored list up to date, and apply old entries before deleting them", async () => {
  const s = await beforeAndAfterBackup({ ...TWO, sendBatchSize: 2 });
  s.restore();
  // Older than any entry is kept, and none applied yet.
  s.clock.now += 40 * DAY;
  await sweep(s);
  for (const email of [PEOPLE.left, PEOPLE.erased, PEOPLE.removed, PEOPLE.back]) {
    assert.equal((await s.held(email)).email, undefined, email);
  }
  assert.deepEqual(await s.newslettersOf(PEOPLE.partial), ["daily"]);
  assert.deepEqual(await s.newslettersOf(PEOPLE.stays), ["daily", "weekly"]);
  assert.deepEqual(await s.entries(), []);
});

test("plugin on libSQL: a pending signup ended since the backup cannot be confirmed, and is removed", async () => {
  const s = await recorded();
  const tokens = {};
  for (const email of [PEOPLE.erased, PEOPLE.left]) {
    assert.ok((await s.invoke("signup", { email, newsletters: ["weekly"] })).success);
    [, tokens[email]] = s.fake.sent.at(-1).message.text.match(/token=([A-Za-z0-9_-]{43})/);
  }
  const restore = await s.backUp();
  await s.person("erase", PEOPLE.erased);
  await s.person("erase", PEOPLE.left);
  restore();
  const confirm = await s.invoke("confirm", { entries: [{ name: "token", kind: "text", value: tokens[PEOPLE.erased] }] });
  assert.match(new Headers(confirm.data.headers).get("location"), /result=invalid-link/);
  assert.equal((await s.held(PEOPLE.left)).status, "pending");
  await sweep(s);
  assert.equal((await s.held(PEOPLE.left)).status, "unsubscribed");
});

test("plugin on libSQL: simultaneous unsubscribes, and re-applying on a healthy list, hold nothing up", async () => {
  const s = await recorded({ ...TWO, sendBatchSize: 1 });
  for (const email of [PEOPLE.left, PEOPLE.partial, PEOPLE.stays]) await s.subscribeTo(email, ["weekly"]);
  assert.deepEqual(await Promise.all([s.unsubscribe(PEOPLE.left, null), s.unsubscribe(PEOPLE.partial, null)]), [200, 200]);
  await s.subscribeTo(PEOPLE.back, ["weekly"]);
  assert.ok((await s.held(PEOPLE.back)).status === "active");
  // One press of several, so the rest of the record is not yet gone through.
  assert.match((await s.asAdmin("reapply", {})).toast.message, /There are more/);
  s.fake.sent.length = 0;
  await s.approve();
  for (let n = 0; n < 4; n++) await s.run("send-roundup");
  assert.deepEqual(s.fake.sent.map(({ message }) => message.to).sort(), [PEOPLE.back, PEOPLE.stays]);
});

test("plugin on libSQL: an erasure cut off after it was recorded is still done, and survives a restore", async () => {
  const s = await recorded();
  await s.subscribeTo(PEOPLE.erased, ["weekly"]);
  const restore = await s.backUp();
  // The list takes no write, as if the request stopped there.
  const { compareAndSet } = s.store;
  s.store.compareAndSet = () => Promise.reject(new Error("gone"));
  await s.person("erase", PEOPLE.erased);
  s.store.compareAndSet = compareAndSet;
  assert.equal((await s.held(PEOPLE.erased)).status, "active");
  restore();
  await sweep(s);
  assert.equal((await s.held(PEOPLE.erased)).status, "unsubscribed");
});

test("plugin on libSQL: a signup on a restored list is checked against the record first", async () => {
  const s = await recorded(TWO, { webhook: async () => [{ address: "bounced@example.org", type: "bounce" }] });
  await s.subscribeTo("bounced@example.org", ["weekly"]);
  const restore = await s.backUp();
  await s.invoke("email-events", new Uint8Array(), "POST", "?transport=fake");
  restore();
  s.fake.sent.length = 0;
  s.clock.now += DAY;
  assert.ok((await s.invoke("signup", { email: "bounced@example.org", newsletters: ["daily"] })).success);
  assert.equal(s.fake.sent.length, 0);
  assert.equal((await s.held("bounced@example.org")).reason, "bounce");
});

test("plugin on libSQL: erasing an address that was never on the list writes nothing about it", async () => {
  const s = await recorded();
  assert.match((await s.person("erase", "never@example.org")).toast.message, /nothing to erase/);
  assert.deepEqual(await s.entries(), []);
});

test("plugin on libSQL: a send waits while the record cannot be read, and an unsubscribe says it failed", async () => {
  const list = restorable();
  const record = restoreRecord(connect(fileUrl()));
  let down = false;
  const failing = Object.fromEntries(
    Object.entries(record)
      .filter(([, work]) => typeof work === "function")
      .map(([name, work]) => [name, (...args) => (down ? Promise.reject(new Error("secret")) : work(...args))]),
  );
  const s = await site(list.store, {}, { restoreRecord: failing });
  await s.subscribe(EMAIL);
  await s.subscribe("other@example.org");
  s.clock.now += 60_000;
  s.fake.sent.length = 0;
  await s.approve();
  down = true;
  await s.run("send-roundup");
  assert.equal(s.fake.sent.length, 0);
  assert.match((await s.send()).problem, /record of unsubscribes could not be applied/);
  assert.equal((await s.signup("new@example.org")).status, 503);

  const vaults = await openVaults();
  const site_ = { url: (path) => SITE + path, pagePath: "/newsletter" };
  const links = await unsubscribeLinks(vaults[0], site_, { subscriber: await idOf(EMAIL), newsletter: null });
  const link = new URL(links.headers["List-Unsubscribe"].slice(1, -1));
  assert.equal((await s.invoke("unsubscribe", undefined, "POST", link.search)).data.status, 503);
  assert.equal(await list.store.count({ status: "unsubscribed" }), 1, "off the list all the same");

  down = false;
  assert.equal((await s.invoke("unsubscribe", undefined, "POST", link.search)).data.status, 200);
  assert.equal((await record.page(10)).items.length, 1, "asking again recorded it");
  assert.ok(!s.logs.join("\n").includes("secret"));
});

test("plugin on libSQL: a reported address is recorded, lifting it forgets that, and entries go after 30 days", async () => {
  const s = await recorded(TWO, { webhook: async () => [{ address: "bounced@example.org", type: "bounce" }] });
  const restore = await s.backUp();
  assert.equal((await s.invoke("email-events", new Uint8Array(), "POST", "?transport=fake")).data.status, 200);
  assert.deepEqual(await s.kindsOf("bounced@example.org"), ["bounce/all"]);
  restore();
  assert.equal(await s.held("bounced@example.org"), null);
  await reapplyAll(s);
  assert.equal((await s.held("bounced@example.org")).reason, "bounce");

  await s.asAdmin("lift", { address: "bounced@example.org" });
  assert.deepEqual(await s.entries(), []);

  // One left behind does not undo a confirmation made since, which only a lift allows.
  s.clock.now += 60_000;
  await s.subscribeTo("bounced@example.org", ["weekly"]);
  const vaults = await openVaults();
  const old = { subscriber: await idOf("bounced@example.org"), keyId: vaults[0].keyId, kind: "bounce", newsletter: null };
  await s.record.add({ ...old, at: "2029-12-31T00:00:00.000Z" });
  await reapplyAll(s);
  assert.deepEqual(await s.newslettersOf("bounced@example.org"), ["weekly"]);
  await s.record.remove([old.subscriber], ["bounce"]);

  await s.invoke("email-events", new Uint8Array(), "POST", "?transport=fake");
  s.clock.now += 29 * DAY;
  await sweep(s);
  assert.equal((await s.entries()).length, 1);
  s.clock.now += 2 * DAY;
  await sweep(s);
  assert.deepEqual(await s.entries(), []);
});

test("libSQL: the record is refused a database that holds the list", async () => {
  const url = fileUrl();
  await subscriberStore(connect(url)).count();
  await assert.rejects(restoreRecord(connect(url)).page(1), /database of its own/);
  assert.throws(() => createNewsletterPlugin({}, { restoreRecord: undefined }));
});

/** What every restore record must do. */
async function recordContract(record) {
  const entry = (subscriber, at, more = {}) => ({ subscriber, keyId: "k", kind: "unsubscribe", newsletter: null, at, ...more });
  await record.add(entry("a", "2030-01-02T00:00:00.000Z"));
  await record.add(entry("a", "2030-01-01T00:00:00.000Z"));
  await record.add(entry("a", "2030-01-03T00:00:00.000Z", { kind: "bounce" }));
  await record.add(entry("b", "2030-01-01T00:00:00.000Z", { newsletter: "weekly" }));
  await record.add(entry("c", "2030-01-02T00:00:00.000Z"));
  assert.deepEqual(await record.find(["a"]), [
    entry("a", "2030-01-02T00:00:00.000Z"),
    entry("a", "2030-01-03T00:00:00.000Z", { kind: "bounce" }),
  ]);
  const seen = [];
  let cursor;
  do {
    const page = await record.page(2, cursor);
    seen.push(...page.items.map(({ subscriber }) => subscriber));
    cursor = page.cursor;
  } while (cursor);
  assert.deepEqual(seen, ["b", "a", "c", "a"]);
  await record.remove(["a"], ["bounce", "complaint"]);
  await record.removeBefore("2030-01-02T00:00:00.000Z");
  assert.deepEqual((await record.page(10)).items.map(({ subscriber }) => subscriber), ["a", "c"]);
}

test("libSQL: a record used before the list reaches the same database is refused at its next first use", async () => {
  const url = fileUrl();
  await restoreRecord(connect(url)).removeBefore("2030-01-01");
  await subscriberStore(connect(url)).count();
  await assert.rejects(restoreRecord(connect(url)).removeBefore("2030-01-01"), /database of its own/);
});

test("libSQL: the record keeps one entry each, pages through them and deletes them", async () => {
  await recordContract(restoreRecord(connect(fileUrl())));
});

nodeTest("the record on Cloudflare D1, stood in for by local SQLite", { skip: NAME !== "libSQL" }, async () => {
  const client = connect(fileUrl());
  await recordContract(
    d1RestoreRecord({
      prepare: (sql) => ({
        bind: (...args) => ({
          all: async () => {
            const { rows, rowsAffected } = await client.execute({ sql, args });
            return { results: rows, meta: { changes: rowsAffected } };
          },
        }),
      }),
    }),
  );
});

const MINUTES = 60_000;
const COPY = "newsletter_subscribers";

/** Runs the send task until the page says the list has moved. */
async function moved(s) {
  s.clock.now += 3 * MINUTES;
  for (let n = 0; n < 60; n++) {
    await s.run("send-roundup");
    if (/every record was copied and checked/.test(await listPage(s))) return;
  }
  assert.fail("the move did not finish");
}

const listPage = async (s) => JSON.stringify(await s.person("page_load", undefined, {}));
const startMove = (s, to) => s.person("move-list", undefined, { to });
const deleteOld = async (s) => {
  await s.person("delete-old-copy", undefined, {});
  for (let n = 0; n < 30; n++) await s.run("send-roundup");
  assert.match(await listPage(s), /Move the list to/);
};

const unsubscribeLink = async (email) => {
  const vaults = await openVaults();
  const where = { url: (path) => SITE + path, pagePath: "/newsletter" };
  const links = await unsubscribeLinks(vaults[0], where, { subscriber: await idOf(email), newsletter: null });
  return new URL(links.headers["List-Unsubscribe"].slice(1, -1)).search;
};
const leave = async (s, email) =>
  assert.equal((await s.invoke("unsubscribe", undefined, "POST", await unsubscribeLink(email))).data.status, 200);

const tokenIn = (s, email) =>
  s.fake.sent.findLast(({ message }) => message.to === email).message.text.match(/token=([A-Za-z0-9_-]{43})/)[1];
const confirmed = async (s, token) => assert.equal((await s.confirm(token)).data.status, 303);

const site_ = (s) => builtinSubscribers(s.own, resolveOptions(), { now: () => s.clock.now, vaults: s.vaults });
const external_ = (s, store) => builtinSubscribers(store, resolveOptions(), { now: () => s.clock.now, vaults: s.vaults });

/** The moves' two directions: a site with its list on the side it starts from. */
async function movable(from, { options = { sendBatchSize: 2 }, wrap = (store) => store, bounce = [] } = {}) {
  const store = subscriberStore(connect(fileUrl()));
  const transport = { webhook: async () => bounce.map((address) => ({ address, type: "bounce" })) };
  let s;
  if (from === "external") s = await site(wrap(store), options, {}, transport);
  else {
    // Put in the site's storage by a build with no separate database.
    s = await site(wrap(store), options, {}, transport);
    s.vaults = await openVaults();
    const list = site_(s);
    const { token } = await list.signup({ email: "first@example.org", newsletters: ["weekly"], source: "json" });
    await list.confirm(token);
  }
  s.vaults = await openVaults();
  if (from === "external") await s.subscribe("first@example.org");
  return { ...s, store, to: from === "site" ? "external" : "site" };
}

for (const from of ["site", "external"]) {
  test(`plugin on libSQL: a live move from the ${from} database keeps signups, unsubscribes and reports`, async () => {
    const bounce = [];
    const s = await movable(from, { bounce });
    for (const name of ["leaver", "during", "bouncer", "kept", "second"]) await s.subscribe(`${name}@example.org`);
    await s.subscribe("gone@example.org");
    await leave(s, "gone@example.org");
    await s.signup("waiting@example.org");
    const waiting = tokenIn(s, "waiting@example.org");
    const emails = s.fake.sent.length;
    const source = from === "site" ? site_(s) : external_(s, s.store);
    const target = from === "site" ? external_(s, s.store) : site_(s);
    const proof = (await source.held("kept@example.org"))[0];

    await startMove(s, s.to);
    assert.match(await listPage(s), /Moving the list to/);
    assert.equal(s.fake.sent.length, emails, "the move sends nothing");

    // With some records moved and some not.
    await s.subscribe("new@example.org");
    await confirmed(s, waiting);
    await leave(s, "leaver@example.org");
    await leave(s, "first@example.org");
    bounce.push("bouncer@example.org", "stranger@example.org");
    assert.equal((await s.invoke("email-events", new Uint8Array(), "POST", "?transport=fake")).data.status, 200);
    await s.run("send-roundup");
    await leave(s, "during@example.org");
    await moved(s);

    for (const email of ["leaver", "first", "during", "gone"].map((name) => `${name}@example.org`)) {
      assert.deepEqual(await target.suppression(email), { unsubscribed: true, reported: null }, email);
    }
    for (const email of ["bouncer@example.org", "stranger@example.org"]) {
      assert.equal((await target.suppression(email)).reported, "bounce", email);
    }
    for (const email of ["kept", "second", "new", "waiting"].map((name) => `${name}@example.org`)) {
      assert.deepEqual(Object.keys((await target.held(email))[0].subscriptions), ["weekly"], email);
    }
    assert.deepEqual((await target.held("kept@example.org"))[0], proof, "with its proof of consent");
    assert.deepEqual(await target.counts(), { confirmed: 4, unconfirmed: 0, notEmailed: 6 });

    await deleteOld(s);
    assert.equal(from === "site" ? await s.own.count() : await s.store.count(), 0);
    await leave(s, "kept@example.org");
    assert.equal((await target.suppression("kept@example.org")).unsubscribed, true);
    await s.subscribe("after@example.org");
    assert.equal((await target.held("after@example.org")).length, 1);
  });

  test(`plugin on libSQL: a send part done is held while the list moves from the ${from} database, then reaches each reader once`, async () => {
    const s = await movable(from, { options: { sendBatchSize: 1 } });
    const readers = ["first@example.org", ...READERS];
    for (const email of READERS) await s.subscribe(email);
    s.clock.now += MINUTES;
    s.fake.sent.length = 0;
    await s.approve();
    await s.run("send-roundup");
    assert.equal(s.fake.sent.length, 1);

    await startMove(s, s.to);
    await s.run("send-roundup");
    await s.admin({ type: "block_action", action_id: "send", value: { id: (await s.sends.query({})).items[0].id } });
    assert.equal(s.fake.sent.length, 1, "nothing is sent while the list is moving");
    await moved(s);
    for (let n = 0; n < 20; n++) await s.run("send-roundup");
    assert.equal((await s.send()).status, "sent");
    for (const email of readers) assert.equal(sentTo(s, email), 1, email);
    const there = from === "site" ? await s.store.records.deliveries.count() : await s.records("deliveries").count();
    assert.equal(there, readers.length, "the delivery records went with the list");
    await deleteOld(s);
    assert.equal(from === "site" ? await s.records("deliveries").count() : await s.store.records.deliveries.count(), 0);
  });
}

for (const from of ["site", "external"]) {
  test(`plugin on libSQL: deleting the old copy of the ${from} database part way through a send does not strand it`, async () => {
    const s = await movable(from, { options: { sendBatchSize: 1 } });
    for (const email of READERS) await s.subscribe(email);
    await startMove(s, s.to);
    await moved(s);
    s.clock.now += MINUTES;
    s.fake.sent.length = 0;
    await s.approve();
    // Far enough on that the send's place is in the new database's part of the list.
    for (let n = 0; n < 20 && s.fake.sent.length < 2; n++) await s.run("send-roundup");
    assert.equal((await s.send()).status, "sending", "part done");
    await deleteOld(s);
    for (let n = 0; n < 30; n++) await s.run("send-roundup");
    assert.equal((await s.send()).status, "sent");
    for (const email of ["first@example.org", ...READERS]) assert.equal(sentTo(s, email), 1, email);
  });
}

test("plugin on libSQL: a move does not switch while the new database counts fewer records than were copied", async () => {
  let short = true;
  const wrap = (store) => ({
    ...store,
    count: async (where) => (short && where?.status?.in?.includes("removed") ? 0 : store.count(where)),
  });
  const s = await movable("site", { wrap });
  await startMove(s, "external");
  s.clock.now += 3 * MINUTES;
  for (let n = 0; n < 10; n++) await s.run("send-roundup");
  assert.doesNotMatch(await listPage(s), /every record was copied and checked/);
  short = false;
  await moved(s);
});

test("plugin on libSQL: a move stopped part way is taken up again, and an unsubscribe during a copy holds", async () => {
  let failing = false;
  let during = null;
  const wrap = (store) => ({
    ...store,
    async compareAndSet(id, revision, value) {
      if (failing && revision === null) {
        failing = false;
        throw new Error("gone");
      }
      if (during?.id === id && revision === null) {
        const { work } = during;
        during = null;
        await work();
      }
      return store.compareAndSet(id, revision, value);
    },
  });
  const s = await movable("site", { options: { sendBatchSize: 1 }, wrap });
  await s.subscribe("one@example.org");
  await s.subscribe("two@example.org");
  // The admin's button moves a batch at once, which fails here.
  failing = true;
  await startMove(s, "external");
  assert.equal(await s.store.count(), 0, "the copy failed, with its record marked as being moved");
  assert.equal(await s.own.count({ status: "moving" }), 1);

  during = { id: await idOf("two@example.org"), work: () => leave(s, "two@example.org") };
  await moved(s);
  assert.equal(during, null);
  const target = external_(s, s.store);
  assert.deepEqual(await target.suppression("two@example.org"), { unsubscribed: true, reported: null });
  assert.deepEqual(await target.counts(), { confirmed: 2, unconfirmed: 0, notEmailed: 1 });
});

test("libSQL: a request that began before a move follows what has been moved", async () => {
  const [from, to] = [subscriberStore(connect()), subscriberStore(connect())];
  const record = { status: "unsubscribed", keyId: "k" };
  const id = "a".repeat(64);
  await from.compareAndSet(id, null, record);
  const before = across(from, to, false);
  const held = await before.getVersioned(id);

  await copyRecord(from, to, id);
  await copyRecord(from, to, id);
  assert.equal((await before.compareAndSet(id, held.revision, { ...record, reason: "bounce" })).applied, false);
  const now = await before.getVersioned(id);
  assert.deepEqual(now.value, record);
  assert.equal((await before.compareAndSet(id, null, record)).applied, false);
  assert.equal((await before.compareAndDelete(id, now.revision)).applied, true);
  // A copy still on its way cannot put it back.
  await copyRecord(from, to, id);
  assert.equal(await before.getVersioned(id), null);
  assert.equal((await across(from, to, true).getVersioned(id)), null);

  const other = "b".repeat(64);
  assert.equal((await across(from, to, true).compareAndSet(other, null, record)).applied, true);
  assert.equal((await before.compareAndSet(other, null, record)).applied, false, "not made twice");
  assert.equal(await from.count({ status: "unsubscribed" }), 0);
});

test("plugin on libSQL: without its store, a site whose list was moved away says it is unavailable", async () => {
  const s = await site(undefined);
  await s.records("counters").put("list-location", { at: "external" });
  assert.equal((await s.signup(EMAIL)).status, 503);
  assert.equal(await s.own.count(), 0);
  assert.equal(s.fake.sent.length, 0);
});
