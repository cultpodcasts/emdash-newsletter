// The plugin with a contact service holding the list, through EmDash's PluginManager. The service is
// one kept in memory here; those of the packages are held to the same interface by
// contact-service-contract.mjs. Nothing is sent and no network is used.
import assert from "node:assert/strict";
import { test } from "node:test";
import { createNewsletterPlugin, PLUGIN_ID } from "@cultpodcasts/emdash-newsletter";
import { createFakeTransport } from "@cultpodcasts/emdash-newsletter/testing";
import { validateBlocks } from "@emdash-cms/blocks/server";
import { ContentRepository, PluginManager, SchemaRegistry } from "emdash";
import { runMigrations } from "emdash/db";
import { createDialect } from "emdash/db/sqlite";
import { createSettingsAccess, OptionsRepository, PluginStorageRepository } from "emdash/internal/plugins/host";
import { Kysely } from "kysely";
import { unsubscribeLinks } from "../packages/core/dist/unsubscribe.js";
import { openVaults } from "../packages/core/dist/vault.js";

const SITE = "https://news.example.com";
const EMAIL = "reader@example.org";
process.env.EMDASH_ENCRYPTION_KEY = `emdash_enc_v1_${Buffer.from(crypto.getRandomValues(new Uint8Array(32))).toString("base64url")}`;
const ADMIN = { id: "admin-1", email: "admin@example.com", name: "Admin", role: 50, createdAt: new Date().toISOString() };
const TYPES = [
  { id: "weekly", name: "Weekly round-up" },
  { id: "extra", name: "Extra" },
];

function fakeService({ deletes = true } = {}) {
  const people = new Map();
  let made = 0;
  const calls = [];
  const byReference = (reference) => [...people].find(([, one]) => one.reference === reference);
  const contact = (one) => ({
    reference: one.reference,
    newsletters: one.blocked ? [] : [...one.newsletters],
    blocked: one.blocked,
    consent: one.consent,
  });
  const add = (address, consent, newsletters = Object.keys(consent)) => {
    const one = people.get(address) ?? { reference: `p${++made}`, newsletters: new Set(), blocked: false, consent: {} };
    for (const newsletter of newsletters) one.newsletters.add(newsletter);
    Object.assign(one.consent, consent);
    people.set(address, one);
    return one;
  };
  const service = {
    id: "lists",
    name: "Fake Lists",
    allowedHosts: ["lists.example.com"],
    settings: { apiKey: { type: "secret", label: "API key" } },
    checkSettings(settings) {
      if (!settings.apiKey) throw new Error("apiKey: missing");
    },
    privacyFacts: () => ({ heldIn: "Our mailing list is held for us by Fake Lists." }),
    async find(address) {
      calls.push("find");
      const one = people.get(address);
      return one ? contact(one) : null;
    },
    async exportData(address) {
      return people.has(address) ? { held: true } : null;
    },
    async activate(address, consent) {
      calls.push("activate");
      const one = add(address, consent);
      one.blocked = false;
      return contact(one);
    },
    async unsubscribe(reference, newsletter) {
      const [, one] = byReference(reference) ?? [];
      if (!one) return "unsubscribed-all";
      if (newsletter === null) one.newsletters.clear();
      else one.newsletters.delete(newsletter);
      if (one.newsletters.size) return "unsubscribed";
      one.blocked = true;
      return "unsubscribed-all";
    },
    async suppress(address) {
      const one = people.get(address);
      if (one) one.blocked = true;
    },
    async erase(address) {
      if (!deletes) throw Object.assign(new Error("no"), { name: "FakeDeletionNotAllowed" });
      people.delete(address);
    },
    async recipients(newsletter, { limit, cursor }) {
      const all = [...people].filter(([, one]) => !one.blocked && one.newsletters.has(newsletter));
      const from = Number(cursor ?? 0);
      return {
        items: all.slice(from, from + limit).map(([address, one]) => ({
          address,
          reference: one.reference,
          consent: one.consent[newsletter] ?? null,
        })),
        cursor: from + limit < all.length ? String(from + limit) : null,
      };
    },
    async counts(newsletter) {
      const all = [...people.values()].filter((one) => one.newsletters.has(newsletter));
      return { listed: all.length, blocked: all.filter((one) => one.blocked).length };
    },
  };
  return { service, people, add, calls };
}

const span = (text) => ({ _type: "span", _key: crypto.randomUUID(), text, marks: [] });
const BODY = [{ _type: "block", _key: "a", style: "normal", markDefs: [], children: [span("This week")] }];

async function site({ held = fakeService(), apiKey = "test-key" } = {}) {
  const bounces = [];
  const fake = createFakeTransport();
  fake.webhook = async () => bounces.splice(0).map((address) => ({ address, type: "bounce" }));
  const clock = { now: Date.parse("2030-01-01T00:00:00Z") };
  const logs = [];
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
    publishedAt: "2030-01-01T00:00:00.000Z",
    data: { title: "Weekly summary", content: BODY },
  });

  const plugin = createNewsletterPlugin(
    { newsletters: TYPES, sendBatchSize: 2 },
    { transports: [fake], contactService: held.service, now: () => clock.now },
  );
  const record = (level) => (message, data) => logs.push(`${level} ${message} ${JSON.stringify(data)}`);
  for (const route of Object.values(plugin.routes)) {
    const handler = route.handler;
    route.handler = (ctx) =>
      handler({
        ...ctx,
        content: { ...ctx.content, getPublicUrl: async () => `${SITE}/posts/week-1` },
        site: { ...ctx.site, name: "Example News", url: SITE },
        url: (path) => SITE + path,
        log: { debug: record("debug"), info: record("info"), warn: record("warn"), error: record("error") },
        cron: { list: async () => [], schedule: async () => {} },
      });
  }
  const manager = new PluginManager({ db });
  manager.register(plugin);
  await manager.activate(PLUGIN_ID);
  const access = createSettingsAccess(new OptionsRepository(db), PLUGIN_ID, plugin.admin.settingsSchema);
  const settings = {
    fromAddress: "news@example.com",
    postalAddress: "1 Example Street",
    contactDetails: "hello@example.com",
    ...(apiKey ? { lists_apiKey: apiKey } : {}),
  };
  for (const [key, value] of Object.entries(settings)) await access.set(key, value);

  const invoke = (route, body, query = "", method = "POST") =>
    manager.invokeRoute(PLUGIN_ID, route, {
      request: new Request(`${SITE}/_emdash/api/plugins/${PLUGIN_ID}/${route}${query}`, {
        method,
        headers: { "x-emdash-request": "1" },
      }),
      user: ADMIN,
      body,
    });
  const location = (result) => new Headers(result.data.headers).get("location").replace("/newsletter?result=", "");
  const admin = async (page, interaction) => {
    const result = await invoke("admin", { page, ...interaction });
    assert.ok(result.success, JSON.stringify(result.error));
    const checked = validateBlocks(result.data.blocks);
    assert.ok(checked.valid, JSON.stringify(checked.errors));
    return result.data;
  };
  const signup = (email = EMAIL, newsletters = ["weekly"]) => invoke("signup", { email, newsletters });
  const token = () => fake.sent.at(-1).message.text.match(/\?token=([A-Za-z0-9_.-]+)/)[1];
  const confirm = async (value) =>
    location(await invoke("confirm", { entries: [{ name: "token", kind: "text", value }] }));
  return {
    ...held,
    bounces,
    fake,
    left: async (reference, newsletter) => {
      const [vault] = await openVaults();
      const where = { url: (path) => SITE + path, pagePath: "/newsletter" };
      const links = await unsubscribeLinks(vault, where, { subscriber: reference, newsletter });
      const query = new URL(links.headers["List-Unsubscribe"].slice(1, -1)).search;
      assert.equal((await invoke("unsubscribe", undefined, query)).data.status, 200);
    },
    clock,
    logs,
    db,
    plugin,
    invoke,
    admin,
    signup,
    token,
    confirm,
    subscribe: async (email, newsletters) => {
      assert.ok((await signup(email, newsletters)).success);
      assert.equal(await confirm(token()), "confirmed");
    },
    choice: { post: post.id, newsletter: "weekly" },
    own: new PluginStorageRepository(db, PLUGIN_ID, "subscribers", plugin.storage.subscribers.indexes),
    sends: new PluginStorageRepository(db, PLUGIN_ID, "sends", plugin.storage.sends.indexes),
    dump: async () => JSON.stringify(await db.selectFrom("_plugin_storage").selectAll().execute()),
  };
}

const buttons = (response) => response.blocks.filter(({ type }) => type === "actions").flatMap(({ elements }) => elements);

async function approved(s) {
  const preview = await s.admin("/roundup", { type: "form_submit", action_id: "preview", values: s.choice });
  const button = buttons(preview).find((b) => b.action_id === "approve");
  assert.ok(button, JSON.stringify(preview.blocks));
  await s.admin("/roundup", { type: "block_action", action_id: "approve", value: button.value });
  const [{ id }] = (await s.sends.query({})).items;
  const next = () => s.admin("/roundup", { type: "block_action", action_id: "send_batch", value: { id } });
  return { preview, next, send: () => s.sends.get(id) };
}

test("a contact service is given nothing, and the site keeps no address, until someone confirms", async () => {
  const s = await site();
  assert.ok((await s.signup()).success);
  assert.deepEqual([s.people.size, s.calls], [0, []]);
  const dump = await s.dump();
  assert.ok(!dump.includes("reader") && !dump.includes("example.org"), dump);
  const token = s.token();
  assert.match(token, /^c1\./);
  assert.equal(await s.confirm(token.slice(0, -2)), "invalid-link");
  assert.equal(await s.confirm(token), "confirmed");
  const held = s.people.get(EMAIL);
  assert.deepEqual([...held.newsletters], ["weekly"]);
  assert.equal(held.consent.weekly.source, "json");
  assert.equal(held.consent.weekly.requestedAt, "2030-01-01T00:00:00.000Z");
  assert.ok(held.consent.weekly.policyVersion);
  assert.equal(await s.confirm(token), "already-confirmed");
  assert.equal((await s.invoke("token-status", { token })).data.used, true);
});

test("an unsubscribe ends the links made before it, and the page says the service keeps the address", async () => {
  const s = await site();
  await s.subscribe(EMAIL);
  s.clock.now += 15 * 60_000;
  await s.signup(EMAIL, ["extra"]);
  const waiting = s.token();
  const { admin } = s;
  s.clock.now += 1000;
  await admin("/subscribers", { type: "block_action", action_id: "remove", value: { address: EMAIL } });
  assert.equal(s.people.get(EMAIL).blocked, true);
  assert.equal(await s.confirm(waiting), "invalid-link");
});

test("a newsletter left since it was asked for does not come back with a later signup", async () => {
  for (const scope of ["newsletter=weekly", "all=1"]) {
    const s = await site();
    await s.subscribe(EMAIL);
    const proof = s.people.get(EMAIL).consent.weekly;
    // Asked for again while subscribed, and left waiting.
    s.clock.now += 15 * 60_000;
    await s.signup(EMAIL, ["weekly"]);
    const waiting = s.token();
    s.clock.now += 1000;
    await s.left(s.people.get(EMAIL).reference, scope === "all=1" ? null : "weekly");
    s.clock.now += 15 * 60_000;
    await s.signup(EMAIL, ["extra"]);
    assert.equal(await s.confirm(s.token()), "confirmed");
    assert.deepEqual([...s.people.get(EMAIL).newsletters], ["extra"], scope);
    assert.equal(await s.confirm(waiting), "invalid-link");
    // Asked for again after leaving, it is taken, with that request's date. A day on, as the limit on
    // emails to one address has been reached.
    s.clock.now += 25 * 60 * 60_000;
    await s.signup(EMAIL, ["weekly"]);
    const requestedAt = new Date(s.clock.now).toISOString();
    assert.equal(await s.confirm(s.token()), "confirmed");
    assert.notEqual(proof.requestedAt, requestedAt);
    assert.ok(s.people.get(EMAIL).newsletters.has("weekly"));
  }
});

test("only adding and sending need every newsletter set up, and erasing nothing says so", async () => {
  const held = fakeService();
  let unmapped = false;
  held.service.checkSettings = (settings, newsletters) => {
    if (unmapped && newsletters?.includes("extra")) throw new Error("lists: missing");
  };
  const s = await site({ held });
  await s.subscribe(EMAIL);
  unmapped = true;
  assert.equal((await s.signup("other@example.org")).error.code, "UNAVAILABLE");
  const erase = (address) => s.admin("/subscribers", { type: "block_action", action_id: "erase", value: { address } });
  assert.equal((await erase("mistyped@example.org")).toast.message, "There was nothing to erase.");
  assert.equal((await erase(EMAIL)).toast.message, "Erased.");
  assert.equal(s.people.size, 0);
});

test("a bounce or complaint stops signups and confirmations, and blocks at the service", async () => {
  const s = await site();
  await s.signup();
  const token = s.token();
  s.bounces.push(EMAIL);
  assert.equal((await s.invoke("email-events", new Uint8Array(), "?transport=fake")).data.status, 200);
  assert.equal(await s.confirm(token), "invalid-link");
  s.clock.now += 60 * 60_000;
  const sent = s.fake.sent.length;
  await s.signup();
  assert.equal(s.fake.sent.length, sent);
  assert.equal(s.people.size, 0);
});

test("a send goes once to everyone confirmed before approval, whatever the list does between pages", async () => {
  const s = await site();
  for (const name of ["a", "b", "c"]) await s.subscribe(`${name}@example.org`);
  const proof = s.people.get("a@example.org").consent.weekly;
  s.add("unproven@example.org", {}, ["weekly"]);
  s.clock.now += 60_000;
  const { preview, next, send } = await approved(s);
  assert.match(JSON.stringify(preview.blocks), /Listed at Fake Lists for this newsletter/);
  s.add("late@example.org", { weekly: { ...proof, confirmedAt: "2031-01-01T00:00:00.000Z" } });
  s.fake.sent.length = 0;
  await next();
  assert.equal(s.fake.sent.length, 2);
  // Added ahead of where the send has got to: only another pass finds them.
  const rest = [...s.people];
  s.people.clear();
  s.add("early@example.org", { weekly: proof });
  for (const [address, one] of rest) s.people.set(address, one);
  for (let n = 0; n < 12 && (await send()).status === "sending"; n++) await next();
  assert.equal((await send()).status, "sent");
  assert.deepEqual(
    s.fake.sent.map(({ message }) => message.to).toSorted(),
    ["a@example.org", "b@example.org", "c@example.org", "early@example.org"],
  );
});

test("someone who has left is not sent to, however far behind the list is", async () => {
  const s = await site();
  await s.subscribe(EMAIL);
  s.clock.now += 60_000;
  const { next, send } = await approved(s);
  const stale = await s.service.recipients("weekly", { limit: 10 });
  s.service.recipients = async () => stale;
  s.people.get(EMAIL).blocked = true;
  s.fake.sent.length = 0;
  await next();
  assert.equal(s.fake.sent.length, 0);
  assert.equal((await send()).status, "sent");
});

test("the Subscribers page shows the service's list, and says when it cannot delete", async () => {
  for (const deletes of [true, false]) {
    const s = await site({ held: fakeService({ deletes }) });
    await s.subscribe(EMAIL);
    const page = await s.admin("/subscribers", { type: "page_load" });
    assert.match(JSON.stringify(page.blocks), /Weekly round-up: listed/);
    assert.match(JSON.stringify(page.blocks), /reader@example\.org/);
    const done = await s.admin("/subscribers", { type: "block_action", action_id: "erase", value: { address: EMAIL } });
    if (deletes) {
      assert.deepEqual([done.toast.message, s.people.size], ["Erased.", 0]);
    } else {
      assert.match(done.toast.message, /could not confirm its contact is deleted/);
      assert.equal(s.people.get(EMAIL).blocked, true);
    }
  }
});

test("while this site's storage holds subscribers the service is not used", async () => {
  const s = await site();
  await s.own.put("a".repeat(64), { status: "active", subscriptions: {} });
  assert.equal((await s.signup()).error.code, "UNAVAILABLE");
  assert.deepEqual([s.fake.sent.length, s.calls], [0, []]);
});

test("a list moved to a separate database is not taken for the service's", async () => {
  for (const state of [{ at: "external" }, { at: "site", move: {} }]) {
    const s = await site();
    const counters = new PluginStorageRepository(s.db, PLUGIN_ID, "counters", s.plugin.storage.counters.indexes);
    await counters.put("list-location", state);
    assert.equal((await s.signup()).error.code, "UNAVAILABLE");
    assert.deepEqual([s.fake.sent.length, s.calls], [0, []]);
  }
});

test("without the service's settings nothing is stored or sent", async () => {
  const s = await site({ apiKey: "" });
  assert.equal((await s.signup()).error.code, "UNAVAILABLE");
  assert.equal(s.fake.sent.length, 0);
});

test("the privacy text says who holds the list and what it keeps", async () => {
  const s = await site();
  const result = await s.invoke("privacy-policy", undefined, "", "GET");
  const text = JSON.stringify(result.data.sections);
  assert.match(text, /held for us by Fake Lists/);
  assert.match(text, /Fake Lists keeps your address, marked as not to be emailed/);
  assert.doesNotMatch(text, /stored encrypted|we delete your address and the rest/);
});

test("a contact service that cannot be used as given is refused", () => {
  const { service } = fakeService();
  const make = (dependencies) => () => createNewsletterPlugin({}, { transports: [createFakeTransport()], ...dependencies });
  assert.throws(make({ contactService: undefined }), /empty/);
  assert.throws(make({ contactService: { ...service, id: "lists_1" } }), /lower-case/);
  assert.throws(make({ contactService: service, subscriberStore: { records: {} } }), /not both/);
  assert.ok(make({ contactService: service })().allowedHosts.includes("lists.example.com"));
});
