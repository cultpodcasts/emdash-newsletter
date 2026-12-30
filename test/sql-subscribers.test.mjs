// The libSQL subscriber store against the subscriber provider contract, then under the plugin. Only
// local SQLite, in memory or in a temporary file: no account and no network.
import assert from "node:assert/strict";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, test } from "node:test";
import { createNewsletterPlugin, PLUGIN_ID } from "@cultpodcasts/emdash-newsletter";
import { createFakeTransport } from "@cultpodcasts/emdash-newsletter/testing";
import { libsqlSubscriberStore } from "@cultpodcasts/emdash-newsletter-sql";
import { createClient } from "@libsql/client";
import { ContentRepository, PluginManager, SchemaRegistry } from "emdash";
import { runMigrations } from "emdash/db";
import { createDialect } from "emdash/db/sqlite";
import { createSettingsAccess, OptionsRepository, PluginStorageRepository } from "emdash/internal/plugins/host";
import { Kysely } from "kysely";
import { builtinSubscribers } from "../packages/core/dist/builtin-subscribers.js";
import { resolveOptions } from "../packages/core/dist/options.js";
import { SUBSCRIBER_INDEXES } from "../packages/core/dist/subscribers.js";
import { openVaults } from "../packages/core/dist/vault.js";
import { subscriberProviderContract } from "./subscriber-provider-contract.mjs";

const SITE = "https://news.example.com";
const EMAIL = "reader@example.org";
// A throwaway key, made for this run.
process.env.EMDASH_ENCRYPTION_KEY = `emdash_enc_v1_${Buffer.from(crypto.getRandomValues(new Uint8Array(32))).toString("base64url")}`;

const directory = await mkdtemp(join(tmpdir(), "newsletter-sql-"));
const clients = [];
after(async () => {
  for (const client of clients) client.close();
  // Windows may still hold the file for a moment.
  await rm(directory, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 }).catch(() => {});
});
const connect = (url = ":memory:") => {
  const client = createClient({ url });
  clients.push(client);
  return client;
};
let files = 0;
const fileUrl = () => `file:${join(directory, `list-${++files}.db`).replaceAll("\\", "/")}`;

subscriberProviderContract("libSQL", async ({ options, now }) => {
  const store = libsqlSubscriberStore(connect());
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
  builtinSubscribers(libsqlSubscriberStore(connect(url)), options, { now: Date.now, vaults: await openVaults() });

test("libSQL: of two confirms that both read before either writes, one succeeds", async () => {
  const store = libsqlSubscriberStore(connect());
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
  const bytes = (await readFile(url.slice("file:".length))).toString("latin1");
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
  const store = libsqlSubscriberStore(connect());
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
  const silent = libsqlSubscriberStore({ execute: () => new Promise(() => {}) }, { timeoutMs: 20 });
  await assert.rejects(silent.count(), { name: "TimeoutError" });
  assert.throws(() => libsqlSubscriberStore(undefined));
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
async function site(subscriberStore, options) {
  const fake = createFakeTransport();
  const clock = { now: Date.parse("2030-01-01T00:00:00Z") };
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
  const plugin = createNewsletterPlugin(options, { transports: [fake], now: () => clock.now, subscriberStore });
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
  const settings = { fromAddress: "news@example.com", postalAddress: "1 Example Street" };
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
  return { fake, clock, logs, post, invoke, signup, subscribe, admin, run, own, policy };
}

test("plugin on libSQL: signups are kept there, and a round-up run twice at once reaches each reader once", async () => {
  const store = libsqlSubscriberStore(connect(fileUrl()));
  const s = await site(store);
  const readers = ["one@example.org", "two@example.org", "three@example.org"];
  for (const email of readers) await s.subscribe(email);
  assert.equal(await store.count({ status: "active" }), 3);
  assert.equal(await s.own.count(), 0, "nothing in the site's own storage");
  s.clock.now += 60_000;
  s.fake.sent.length = 0;

  const preview = await s.admin({ type: "form_submit", action_id: "preview", values: { post: s.post.id, newsletter: "weekly" } });
  const approve = preview.blocks.flatMap((b) => (b.type === "actions" ? b.elements : [])).find((b) => b.action_id === "approve");
  await s.admin({ type: "block_action", action_id: "approve", value: approve.value });
  for (let n = 0; n < 3; n++) await Promise.all([s.run("send-roundup"), s.run("send-roundup")]);
  assert.deepEqual(s.fake.sent.map(({ message }) => message.to).sort(), [...readers].sort());

  const link = new URL(s.fake.sent[0].message.headers["List-Unsubscribe"].slice(1, -1));
  assert.ok((await s.invoke("unsubscribe", undefined, "POST", link.search)).success);
  assert.equal(await store.count({ status: "active" }), 2);
  assert.equal(await store.count({ status: "unsubscribed" }), 1);
});

test("plugin on libSQL: an unreachable database fails signup, with nothing kept or sent and no detail logged", async () => {
  const secret = "libsql://secret-host.example?authToken=secret";
  const down = libsqlSubscriberStore({ execute: () => Promise.reject(new Error(`cannot reach ${secret}`)) });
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

test("plugin on libSQL: not used while the site's own storage holds subscribers, which are still purged", async () => {
  const store = libsqlSubscriberStore(connect());
  const s = await site(store);
  const [vault] = await openVaults();
  const own = builtinSubscribers(s.own, resolveOptions(), { now: () => s.clock.now, vaults: [vault] });
  await own.suppress("bounced@example.org", "bounce");
  await own.signup({ email: "waiting@example.org", newsletters: ["weekly"], source: "json" });

  const result = await s.signup("bounced@example.org");
  assert.equal(result.status, 503);
  assert.equal(s.fake.sent.length, 0);
  assert.equal(await store.count(), 0);

  s.clock.now += 8 * 24 * 60 * 60 * 1000;
  // The run ends in an error, for the external database it may not use, after purging the site's own.
  await s.run("purge-unconfirmed").catch(() => {});
  assert.equal(await s.own.count(), 1, "the unconfirmed one is gone, the bounce remains");
});

test("plugin on libSQL: the privacy text describes the separate database, and only what it was told", async () => {
  const privacy = { dataLocation: "Ireland", backupRetention: "30 days" };
  const text = async (store) =>
    (await (await site(store, { privacy })).policy()).sections
      .flatMap((section) => section.blocks.flatMap((b) => b.text ?? b.items))
      .join("\n");

  const plain = await text(libsqlSubscriberStore(connect()));
  assert.match(plain, /in a database that we connect to for that purpose/);
  assert.match(plain, /This website's database is held in Ireland/);
  assert.match(plain, /Backups of this website's database are kept for 30 days/);
  assert.doesNotMatch(plain, /ourselves, in this website's own database|That database is held|mailing list database/);

  const told = await text(libsqlSubscriberStore(connect(), { dataLocation: "Frankfurt", backupRetention: "one day" }));
  assert.match(told, /The mailing list database is held in Frankfurt\./);
  assert.match(told, /Backups of the mailing list database are kept for one day\./);

});
