// Approval and the real send, through EmDash's PluginManager with an in-memory database. The fake
// transport sends nothing.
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
import { builtinSubscribers } from "../packages/core/dist/builtin-subscribers.js";
import { resolveOptions } from "../packages/core/dist/options.js";
import { unsubscribeLinks } from "../packages/core/dist/unsubscribe.js";
import { openVaults } from "../packages/core/dist/vault.js";

const SITE = "https://news.example.com";
const APPROVED_AT = Date.parse("2030-01-02T00:00:00Z");
process.env.EMDASH_ENCRYPTION_KEY = `emdash_enc_v1_${Buffer.from(crypto.getRandomValues(new Uint8Array(32))).toString("base64url")}`;

const block = (text) => ({
  _type: "block",
  _key: crypto.randomUUID(),
  style: "normal",
  markDefs: [],
  children: [{ _type: "span", _key: crypto.randomUUID(), text, marks: [] }],
});
const SETTINGS = { fromAddress: "news@example.com", testAddress: "editor@example.org", postalAddress: "1 Example Street", contactDetails: "hello@example.com" };
const WEEKLY = { confirmedAt: "2030-01-01T00:00:00.000Z" };

async function site({ settings = SETTINGS, transport, options, siteUrl = SITE, sendBudgetMs, cronMissing = false } = {}) {
  const fake = transport ?? createFakeTransport();
  const clock = { now: APPROVED_AT };
  const logs = [];
  const scheduled = [];
  const db = new Kysely({ dialect: createDialect({ url: ":memory:" }) });
  await runMigrations(db);
  const registry = new SchemaRegistry(db);
  await registry.createCollection({ slug: "posts", label: "Posts", urlPattern: "/posts/{slug}" });
  await registry.createField("posts", { slug: "title", label: "Title", type: "string" });
  await registry.createField("posts", { slug: "content", label: "Content", type: "portableText" });
  const content = new ContentRepository(db);
  const post = await content.create({
    type: "posts",
    slug: "week-1",
    status: "published",
    data: { title: "Weekly summary", content: [block("The first words")] },
    publishedAt: "2030-01-01T00:00:00.000Z",
  });

  const plugin = createNewsletterPlugin(
    { newsletters: [{ id: "weekly", name: "Weekly round-up" }, { id: "extra", name: "Extra" }], ...options },
    { transports: [fake], now: () => clock.now, sendBudgetMs },
  );
  const record = (level) => (message, data) => logs.push(`${level} ${message} ${JSON.stringify(data)}`);
  const cron = {
    list: async () => scheduled,
    schedule: async (name, { schedule }) => scheduled.push({ name, schedule }),
  };
  // PluginManager has no site URL, site name or cron; the EmDash runtime does.
  const runtime = (ctx) => ({
    ...ctx,
    content: ctx.content && { ...ctx.content, getPublicUrl: async () => `${siteUrl}/posts/week-1` },
    site: { ...ctx.site, name: "Example News", url: siteUrl },
    url: (path) => siteUrl + path,
    log: { debug: record("debug"), info: record("info"), warn: record("warn"), error: record("error") },
    cron: cronMissing ? undefined : cron,
  });
  /**
   * `deliveries`: while true, delivery records cannot be read. `beforeCut`: run as one is about to be
   * cut down. `sendReads` counts the pages of sends read. `beforeSendWrite`: run as a send is about to
   * be written, with what is to be written. `lookedUp`: when a list, gets the id of every delivery record
   * looked for by id.
   */
  const fault = { deliveries: false, beforeCut: null, sendReads: 0, expiry: null, beforeSendWrite: null, lookedUp: null };
  const wrap = (collection, override) =>
    new Proxy(collection, {
      get: (target, key) => override(target, key) ?? (typeof target[key] === "function" ? target[key].bind(target) : target[key]),
    });
  const faulty = (ctx) => ({
    ...ctx,
    storage: {
      ...ctx.storage,
      deliveries: wrap(ctx.storage.deliveries, (target, key) => {
        if (fault.deliveries && key === "getMany") return async () => { throw new Error("storage is down"); };
        if (fault.lookedUp && key === "getMany") return async (ids) => (fault.lookedUp.push(...ids), target.getMany(ids));
        if (fault.expiry && key === "count") {
          return async (where) => {
            if (where.campaign === fault.expiry) throw new Error("storage is down");
            return target.count(where);
          };
        }
        if (fault.asked && (key === "query" || key === "count")) {
          return async (asked) => (fault.asked.push(key), target[key](asked));
        }
        if (fault.beforeCut && key === "compareAndSet") {
          return async (id, revision, data) => {
            if (data.cut) await fault.beforeCut();
            return target.compareAndSet(id, revision, data);
          };
        }
      }),
      sends: wrap(ctx.storage.sends, (target, key) => {
        if (key === "query") return async (options) => (fault.sendReads++, target.query(options));
        if (fault.beforeSendWrite && key === "compareAndSet") {
          return async (id, revision, data) => {
            await fault.beforeSendWrite?.(data);
            return target.compareAndSet(id, revision, data);
          };
        }
      }),
    },
  });
  for (const name of ["admin", "unsubscribe", "email-events"]) {
    const route = plugin.routes[name].handler;
    plugin.routes[name].handler = (ctx) => route(faulty(runtime(ctx)));
  }
  const hook = plugin.hooks.cron.handler;
  plugin.hooks.cron.handler = (event, ctx) => hook(event, faulty(runtime(ctx)));
  const manager = new PluginManager({ db });
  manager.register(plugin);
  await manager.activate(PLUGIN_ID);
  const access = createSettingsAccess(new OptionsRepository(db), PLUGIN_ID, plugin.admin.settingsSchema);
  for (const [key, value] of Object.entries(settings)) await access.set(key, value);

  const storage = (name) => new PluginStorageRepository(db, PLUGIN_ID, name, plugin.storage[name].indexes);
  const subscribers = storage("subscribers");
  const deliveries = storage("deliveries");
  const sends = storage("sends");
  const cleanups = storage("cleanups");

  /** A button press on a signed unsubscribe link, as the page or a mail program makes it. */
  const unsubscribe = async (subscriber, newsletter = null) => {
    const [vault] = await openVaults();
    const links = await unsubscribeLinks(vault, { url: (path) => SITE + path, pagePath: "/newsletter" }, { subscriber, newsletter });
    const token = new URL(links.url).searchParams.get("unsubscribe");
    const result = await manager.invokeRoute(PLUGIN_ID, "unsubscribe", {
      request: new Request(`${SITE}/_emdash/api/plugins/${PLUGIN_ID}/unsubscribe?token=${token}`, { method: "POST" }),
    });
    assert.ok(result.success, JSON.stringify(result.error));
    return result.data.status;
  };
  /** A report from the email service; the fake transport believes its body. */
  const report = async (address, type) => {
    const result = await manager.invokeRoute(PLUGIN_ID, "email-events", {
      request: new Request(`${SITE}/_emdash/api/plugins/${PLUGIN_ID}/email-events?transport=fake`, { method: "POST" }),
      body: new TextEncoder().encode(JSON.stringify([{ address, type }])),
    });
    assert.ok(result.success, JSON.stringify(result.error));
    return result.data.status;
  };

  const admin = async (body) => {
    const result = await manager.invokeRoute(PLUGIN_ID, "admin", {
      request: new Request(`${SITE}/_emdash/api/plugins/${PLUGIN_ID}/admin`, { method: "POST" }),
      body,
    });
    assert.ok(result.success, JSON.stringify(result.error));
    const checked = validateBlocks(result.data.blocks);
    assert.ok(checked.valid, JSON.stringify(checked.errors));
    return result.data;
  };
  const press = (action_id, value) => admin({ type: "block_action", action_id, value });
  /** A signed-in admin on the Subscribers page. */
  const person = async (action_id, address) => {
    const result = await manager.invokeRoute(PLUGIN_ID, "admin", {
      request: new Request(`${SITE}/_emdash/api/plugins/${PLUGIN_ID}/admin`, {
        method: "POST",
        headers: { "x-emdash-request": "1" },
      }),
      user: { id: "admin-1", email: "admin@example.com", name: "Admin", role: 50, createdAt: new Date().toISOString() },
      body: { page: "/subscribers", type: "block_action", action_id, value: { address } },
    });
    assert.ok(result.success, JSON.stringify(result.error));
    const checked = validateBlocks(result.data.blocks);
    assert.ok(checked.valid, JSON.stringify(checked.errors));
    return result.data;
  };
  /** What the download shows for an address. */
  const download = async (address) =>
    JSON.parse((await person("download", address)).blocks.filter(({ type }) => type === "code").map(({ code }) => code).join(""));
  const choice = { post: post.id, newsletter: "weekly" };
  const preview = (values = choice) => admin({ type: "form_submit", action_id: "preview", values });
  const buttons = (response) => response.blocks.flatMap((b) => (b.type === "actions" ? b.elements : []));
  const approveValue = async () => buttons(await preview()).find((b) => b.action_id === "approve")?.value;

  let next = 0;
  /** A subscriber record as confirmation leaves it. */
  const subscribe = async (email, subscriptions = { weekly: WEEKLY }, extra = {}) => {
    const [vault] = await openVaults();
    const id = await vault.idFor(email);
    const at = new Date(Date.parse("2030-01-01T00:00:00Z") + next++ * 1000).toISOString();
    await subscribers.put(id, {
      email: await vault.seal(email, id),
      keyId: vault.keyId,
      status: "active",
      createdAt: at,
      updatedAt: at,
      subscriptions,
      pending: {},
      emailTimes: [],
      asked: [],
      sendFailed: false,
      ...extra,
    });
    // The list is read in the order it was stored, and records stored in one millisecond in the order
    // of their hashed ids, which differs from run to run. Tests rely on the order they were added.
    for (const stored = Date.now(); Date.now() === stored; ) await new Promise((resolve) => setTimeout(resolve, 1));
    return id;
  };
  const subscribeMany = async (count) => {
    for (let i = 0; i < count; i++) await subscribe(`reader${i}@example.org`);
  };
  const run = () => manager.invokeCronHook(PLUGIN_ID, { name: "send-roundup", scheduledAt: new Date().toISOString() });
  const send = async () => (await sends.query({})).items[0];
  /** Runs the task until the send is no longer sending. */
  const drain = async () => {
    for (let i = 0; i < 50 && (await send()).data.status === "sending"; i++) await run();
  };
  return {
    fake,
    clock,
    logs,
    scheduled,
    plugin,
    content,
    post,
    access,
    admin,
    press,
    person,
    download,
    preview,
    buttons,
    approveValue,
    approve: async () => press("approve", await approveValue()),
    subscribe,
    subscribeMany,
    subscribers,
    deliveries,
    sends,
    cleanups,
    fault,
    unsubscribe,
    report,
    queued: async () => (await cleanups.query({ limit: 100 })).items,
    send,
    run,
    drain,
    recipients: () => fake.sent.map(({ message }) => message.to).sort(),
    states: async () => (await deliveries.query({ limit: 100 })).items.map(({ data }) => data.state).sort(),
  };
}

const readers = (count) => Array.from({ length: count }, (_, i) => `reader${i}@example.org`).sort();

test("approval records the send, sends nothing itself, and schedules the task", async () => {
  const s = await site();
  await s.subscribeMany(2);
  const preview = await s.preview();
  const approve = s.buttons(preview).find((b) => b.action_id === "approve");
  assert.ok(approve.confirm, "asks before sending");
  const response = await s.press("approve", approve.value);
  assert.equal(response.toast.type, "success");
  assert.equal(s.fake.sent.length, 0);
  assert.deepEqual(s.scheduled, [{ name: "send-roundup", schedule: "* * * * *" }]);
  assert.equal((await s.send()).data.status, "sending");
  assert.ok(!s.buttons(response).some((b) => b.action_id === "approve"), "no second approval offered");
});

test("each confirmed subscriber is sent HTML and text, with their own unsubscribe links and headers", async () => {
  const s = await site();
  const id = await s.subscribe("one@example.org");
  await s.subscribe("two@example.org");
  await s.approve();
  await s.drain();
  assert.deepEqual(s.recipients(), ["one@example.org", "two@example.org"]);
  const { message } = s.fake.sent.find((item) => item.message.to === "one@example.org");
  assert.equal(message.newsletter, true);
  assert.equal(message.subject, "Weekly summary");
  for (const part of [message.text, message.html]) {
    assert.ok(part.includes(`?unsubscribe=u1.${id}.weekly.`), "this newsletter");
    assert.ok(part.includes(`?unsubscribe=u1.${id}._all.`), "all newsletters");
    assert.ok(part.includes("The first words"));
    // CASL, SOR/2012-36 section 2: who sent it, a mailing address and a way to make contact.
    assert.ok(part.includes("Sent by Example News, 1 Example Street. Contact: hello@example.com"), part);
  }
  assert.ok(message.headers["List-Unsubscribe"].includes(`u1.${id}.weekly.`));
  assert.equal(message.headers["List-Unsubscribe-Post"], "List-Unsubscribe=One-Click");
  assert.equal((await s.send()).data.status, "sent");
});

test("an address reported as bouncing during a send is left out of the later batches", async () => {
  const s = await site({ options: { sendBatchSize: 1 } });
  await s.subscribeMany(3);
  await s.approve();
  await s.run();
  const [vault] = await openVaults();
  const waiting = readers(3).filter((email) => !s.recipients().includes(email));
  const id = await vault.idFor(waiting[0]);
  // What a report leaves; see email-events.test.mjs.
  await builtinSubscribers(s.subscribers, resolveOptions(), { now: () => APPROVED_AT, vaults: [vault] }).suppress(waiting[0], "bounce");
  assert.equal((await s.subscribers.get(id)).reason, "bounce");
  await s.drain();
  assert.deepEqual(s.recipients(), readers(3).filter((email) => email !== waiting[0]));
  assert.equal((await s.send()).data.status, "sent");
});

test("approval is refused once the email would differ from the preview", async () => {
  for (const change of [
    (s) => s.content.update("posts", s.post.id, { data: { title: "Weekly summary", content: [block("Other words")] } }),
    (s) => s.content.update("posts", s.post.id, { data: { title: "Another title" } }),
    (s) => s.access.set("postalAddress", "2 Example Street"),
    (s) => s.access.set("fromAddress", "other@example.com"),
  ]) {
    const s = await site();
    const value = await s.approveValue();
    await change(s);
    const response = await s.press("approve", value);
    assert.match(response.toast.message, /changed since that preview/);
    assert.equal(await s.send(), undefined);
  }
  const s = await site();
  const value = await s.approveValue();
  for (const digest of [undefined, "", "0".repeat(64)]) {
    assert.equal((await s.press("approve", { ...value, digest })).toast.type, "error");
  }
  assert.equal((await s.press("approve", { ...value, newsletter: "extra" })).toast.type, "error");
  assert.equal(await s.send(), undefined);
});

test("what was approved is what goes out, even if the post is edited afterwards", async () => {
  const s = await site();
  await s.subscribeMany(1);
  await s.approve();
  await s.content.update("posts", s.post.id, { data: { title: "Rewritten", content: [block("Never approved")] } });
  await s.drain();
  const { message } = s.fake.sent[0];
  assert.equal(message.subject, "Weekly summary");
  assert.ok(message.text.includes("The first words") && !message.text.includes("Never approved"));
});

test("approval is not offered without a postal address, https, or a newsletter transport", async () => {
  for (const given of [
    { settings: { fromAddress: "news@example.com" } },
    { settings: { ...SETTINGS, contactDetails: "" } },
    { siteUrl: "http://news.example.com" },
    { transport: createFakeTransport({ newsletters: false }) },
    { settings: { postalAddress: "1 Example Street", contactDetails: "hello@example.com" } },
  ]) {
    const s = await site(given);
    const response = await s.preview();
    assert.ok(!s.buttons(response).some((b) => b.action_id === "approve"), JSON.stringify(given));
    assert.ok(response.blocks.some((b) => b.title === "Cannot be sent to subscribers yet"));
  }
});

test("approving twice, even at once, makes one send and one email each", async () => {
  const s = await site();
  await s.subscribeMany(3);
  const value = await s.approveValue();
  const responses = await Promise.all([s.press("approve", value), s.press("approve", value)]);
  assert.deepEqual(responses.map((r) => r.toast.type).sort(), ["error", "success"]);
  await s.drain();
  assert.equal((await s.press("approve", value)).toast.type, "error");
  await s.run();
  assert.deepEqual(s.recipients(), readers(3));
});

test("batches carry on where they left off", async () => {
  const s = await site({ options: { sendBatchSize: 2 } });
  await s.subscribeMany(5);
  await s.approve();
  await s.run();
  assert.equal(s.fake.sent.length, 2);
  await s.run();
  assert.equal(s.fake.sent.length, 4);
  await s.run();
  assert.equal((await s.send()).data.status, "sent");
  await s.run();
  assert.deepEqual(s.recipients(), readers(5));
});

test("a run that runs out of time leaves the rest to the next", async () => {
  const s = await site({ sendBudgetMs: 0 });
  await s.subscribeMany(3);
  await s.approve();
  await s.run();
  assert.equal(s.fake.sent.length, 1);
  await s.drain();
  assert.deepEqual(s.recipients(), readers(3));
});

test("runs at the same time, and a lost cursor, send nobody twice", async () => {
  const s = await site();
  await s.subscribeMany(6);
  await s.approve();
  await Promise.all([s.run(), s.run(), s.press("send_batch", { id: (await s.send()).id })]);
  await s.drain();
  assert.deepEqual(s.recipients(), readers(6));

  // As if the run had died after sending but before saving where it got to, lease and all.
  const { id, data } = await s.send();
  await s.sends.put(id, { ...data, status: "sending", cursor: null, leaseUntil: 0 });
  await s.drain();
  assert.deepEqual(s.recipients(), readers(6));
});

test("an email whose outcome is not known is not sent again", async () => {
  const s = await site();
  const id = await s.subscribe("one@example.org");
  await s.subscribe("two@example.org");
  await s.approve();
  const campaign = (await s.send()).id;
  // Left by a run that stopped between claiming and finishing.
  await s.deliveries.put(`${campaign}/${id}`, { campaign, state: "sending", at: new Date().toISOString() });
  await s.drain();
  assert.deepEqual(s.recipients(), ["two@example.org"]);
  const page = await s.admin({ type: "page_load", page: "/roundup" });
  const fields = page.blocks.find((b) => b.type === "fields").fields;
  assert.equal(fields.find((f) => f.label === "Outcome not known").value, "1");
});

test("only those subscribed both at approval and at send time are sent it", async () => {
  const s = await site({ options: { sendBatchSize: 1 } });
  await s.subscribe("yes@example.org");
  const leaving = await s.subscribe("left@example.org");
  const gone = await s.subscribe("gone@example.org");
  await s.subscribe("other@example.org", { extra: WEEKLY });
  await s.subscribe("waiting@example.org", {}, { status: "pending" });
  await s.subscribe("late@example.org", { weekly: { confirmedAt: "2030-01-03T00:00:00.000Z" } });
  await s.approve();
  await s.run();
  // After approval and part way through: one leaves this newsletter, one unsubscribes from all.
  const record = await s.subscribers.get(leaving);
  await s.subscribers.put(leaving, { ...record, subscriptions: { extra: WEEKLY } });
  await s.subscribers.put(gone, { status: "unsubscribed", keyId: record.keyId });
  await s.drain();
  assert.deepEqual(s.recipients(), ["yes@example.org"]);
  assert.equal((await s.send()).data.status, "sent");
});

test("someone who unsubscribes while a batch is running is left out of it", async () => {
  let s;
  const transport = createFakeTransport({
    async send(message) {
      transport.sent.push({ message });
      if (transport.sent.length === 1) {
        const later = message.to === "one@example.org" ? "two@example.org" : "one@example.org";
        const [vault] = await openVaults();
        await s.subscribers.put(await vault.idFor(later), { status: "unsubscribed", keyId: vault.keyId });
      }
      return {};
    },
  });
  s = await site({ transport });
  await s.subscribe("one@example.org");
  await s.subscribe("two@example.org");
  await s.approve();
  await s.drain();
  assert.equal(transport.sent.length, 1);
  assert.deepEqual(await s.states(), ["sent"]);
});

test("a refusal that may pass, such as sending too fast, is tried again later", async () => {
  const s = await site();
  await s.subscribeMany(3);
  await s.approve();
  let refusals = 2;
  const real = s.fake.send;
  s.fake.send = async (message, context) => {
    if (refusals-- > 0) throw Object.assign(new Error("slow down"), { name: "TooFast", retryable: true });
    return real(message, context);
  };
  await s.run();
  assert.deepEqual(await s.states(), [], "no claim is left");
  assert.match((await s.send()).data.problem, /TooFast/);
  await s.drain();
  assert.deepEqual(s.recipients(), readers(3));
  assert.equal((await s.send()).data.problem, null);
});

test("a send that keeps being refused is paused, and can be resumed", async () => {
  const s = await site();
  await s.subscribeMany(2);
  await s.approve();
  const real = s.fake.send;
  s.fake.send = async () => {
    throw Object.assign(new Error("no"), { name: "Unauthorised", retryable: true });
  };
  for (let i = 0; i < 9; i++) await s.run();
  assert.equal((await s.send()).data.status, "sending");
  await s.run();
  assert.equal((await s.send()).data.status, "paused");
  await s.run();
  s.fake.send = real;
  assert.equal((await s.press("resume", { id: (await s.send()).id })).toast.type, "success");
  await s.drain();
  assert.deepEqual(s.recipients(), readers(2));
});

test("failures in a row pause the send, and failed recipients are not retried", async () => {
  const s = await site({ options: { sendBatchSize: 10 } });
  await s.subscribeMany(8);
  // Bigger than the number of failures that pauses a send.
  await s.approve();
  s.fake.failing = true;
  await s.run();
  assert.equal((await s.send()).data.status, "paused");
  assert.deepEqual(await s.states(), Array(5).fill("failed"));
  s.fake.failing = false;
  await s.press("resume", { id: (await s.send()).id });
  await s.drain();
  assert.equal(s.fake.sent.length, 3);
  assert.equal((await s.send()).data.status, "sent");
  assert.ok(!s.logs.join().includes("@example.org"), "no address is logged");
});

test("a cancelled send stops, and approving again does not repeat what went", async () => {
  const s = await site({ options: { sendBatchSize: 2 } });
  await s.subscribeMany(4);
  await s.approve();
  await s.run();
  const { id } = await s.send();
  assert.equal((await s.press("cancel", { id })).toast.type, "success");
  await s.run();
  assert.equal(s.fake.sent.length, 2);
  assert.equal((await s.press("resume", { id })).toast.type, "error");
  assert.equal((await s.approve()).toast.type, "success");
  await s.drain();
  assert.deepEqual(s.recipients(), readers(4));
});

test("cancelling while a batch runs stops it, and is not undone when it finishes", async () => {
  let s;
  const transport = createFakeTransport({
    async send(message) {
      transport.sent.push({ message });
      if (transport.sent.length === 1) await s.press("cancel", { id: (await s.send()).id });
      return {};
    },
  });
  s = await site({ transport, options: { sendBatchSize: 2 } });
  await s.subscribeMany(4);
  await s.approve();
  await s.run();
  await s.run();
  assert.equal((await s.send()).data.status, "cancelled");
  assert.equal(transport.sent.length, 1, "the rest of the batch is not sent");
  assert.deepEqual(await s.states(), ["sent"], "and is not left claimed");
});

test("changing the sender after approval pauses the send", async () => {
  const s = await site();
  await s.subscribeMany(2);
  await s.approve();
  await s.access.set("fromAddress", "someone-else@example.com");
  await s.run();
  assert.equal((await s.send()).data.status, "paused");
  assert.equal(s.fake.sent.length, 0);
});

test("without the scheduler the approval says so, and batches can be sent by hand", async () => {
  const s = await site({ cronMissing: true });
  await s.subscribeMany(2);
  const response = await s.approve();
  assert.match(response.toast.message, /could not be scheduled/);
  await s.press("send_batch", { id: (await s.send()).id });
  assert.deepEqual(s.recipients(), readers(2));
});

/** What a run leaves when it dies after claiming: its lease, never given back, and the claim. */
async function dieHolding(s, subscriber) {
  const { id, data } = await s.send();
  const at = new Date(s.clock.now).toISOString();
  await s.sends.put(id, { ...data, leaseUntil: s.clock.now + 2 * 60_000 });
  await s.deliveries.put(`${id}/${subscriber}`, { campaign: id, state: "sending", at });
}

test("a run that stops part way pauses the send, and resuming sends the rest but not that one", async () => {
  const s = await site();
  const id = await s.subscribe("one@example.org");
  await s.subscribe("two@example.org");
  await s.approve();
  await dieHolding(s, id);
  await s.run();
  assert.equal((await s.send()).data.status, "sending", "its lease has not ended");
  s.clock.now += 2 * 60_000;
  await s.run();
  const { data } = await s.send();
  assert.equal(data.status, "paused");
  assert.match(data.problem, /stopped part way, leaving 1 email/);
  assert.equal(s.fake.sent.length, 0);
  await s.press("resume", { id: (await s.send()).id });
  await s.drain();
  assert.deepEqual(s.recipients(), ["two@example.org"]);
  assert.equal((await s.send()).data.status, "sent");
});

test("a run that stops with nothing claimed does not pause the send", async () => {
  const s = await site();
  await s.subscribeMany(2);
  await s.approve();
  const { id, data } = await s.send();
  await s.sends.put(id, { ...data, leaseUntil: s.clock.now });
  await s.drain();
  assert.deepEqual(s.recipients(), readers(2));
  assert.equal((await s.send()).data.status, "sent");
});

test("a record that cannot be read is not marked failed, and the send does not finish without it", async () => {
  const s = await site({ options: { sendBatchSize: 1 } });
  await s.subscribeMany(2);
  const bad = await s.subscribe("bad@example.org");
  const good = await s.subscribers.get(bad);
  await s.subscribers.put(bad, { ...good, email: { ...good.email, data: "AAAA" } });
  await s.approve();
  await s.drain();
  assert.deepEqual(s.recipients(), readers(2), "the others still go");
  assert.deepEqual(await s.states(), ["sent", "sent"]);
  const { id, data } = await s.send();
  assert.equal(data.status, "paused");
  assert.match(data.problem, /could not be read/);
  await s.subscribers.put(bad, good);
  await s.press("resume", { id });
  await s.drain();
  assert.deepEqual(s.recipients(), ["bad@example.org", ...readers(2)]);
  assert.equal((await s.send()).data.status, "sent");
  assert.ok(!s.logs.join().includes("@example.org"), "no address is logged");
});

test("a pause part way through the list does not forget a record that could not be read", async () => {
  const s = await site({ options: { sendBatchSize: 1 } });
  await s.subscribeMany(3);
  await s.approve();
  // The first one listed, so that it is behind the cursor when the send pauses.
  const [first] = (await s.subscribers.query({ where: { status: "active" }, limit: 1 })).items;
  await s.subscribers.put(first.id, { ...first.data, email: { ...first.data.email, data: "AAAA" } });
  await s.run();
  const real = s.fake.send;
  s.fake.send = async () => {
    throw Object.assign(new Error("slow down"), { name: "TooFast", retryable: true });
  };
  for (let i = 0; i < 10; i++) await s.run();
  assert.equal((await s.send()).data.status, "paused");
  assert.ok((await s.send()).data.cursor, "paused part way through");
  s.fake.send = real;
  await s.press("resume", { id: (await s.send()).id });
  await s.drain();
  assert.equal(s.fake.sent.length, 2);
  assert.equal((await s.send()).data.status, "paused", "not sent while someone is missing");
  assert.match((await s.send()).data.problem, /could not be read/);
  await s.subscribers.put(first.id, first.data);
  await s.press("resume", { id: (await s.send()).id });
  await s.drain();
  assert.deepEqual(s.recipients(), readers(3));
  assert.equal((await s.send()).data.status, "sent");
});

test("an email that cannot be built pauses the send, with nobody claimed", async () => {
  const s = await site();
  await s.subscribeMany(2);
  await s.approve();
  const { id, data } = await s.send();
  await s.sends.put(id, { ...data, approved: { ...data.approved, content: null } });
  await s.run();
  assert.equal((await s.send()).data.status, "paused");
  assert.match((await s.send()).data.problem, /could not be built/);
  assert.deepEqual(await s.states(), []);
  await s.sends.put(id, data);
  await s.drain();
  assert.deepEqual(s.recipients(), readers(2));
});

test("cancelling and approving again during a batch misses nobody", async () => {
  for (const refused of [false, true]) {
    let s;
    let again;
    const transport = createFakeTransport({
      async send(message) {
        if (!again) {
          // While this email is with the service, the send is replaced and the new one runs.
          again = true;
          await s.press("cancel", { id: (await s.send()).id });
          assert.equal((await s.approve()).toast.type, "success");
          await s.run();
          assert.equal((await s.send()).data.status, "sending", "not past a claim that may be given back");
          if (refused) throw Object.assign(new Error("slow down"), { name: "TooFast", retryable: true });
        }
        transport.sent.push({ message });
        return {};
      },
    });
    s = await site({ transport });
    await s.subscribeMany(3);
    await s.approve();
    await s.run();
    await s.drain();
    assert.deepEqual(s.recipients(), readers(3), `first email refused: ${refused}`);
    assert.equal((await s.send()).data.status, "sent");
  }
});

test("the batch size is bounded", () => {
  for (const sendBatchSize of [0, 101, 1.5]) assert.throws(() => createNewsletterPlugin({ sendBatchSize }), /sendBatchSize/);
});

/* One person's data: download and erasure (cultpodcasts/freedomtimes#298). */

const ONE = "one@example.org";
const deliveryFor = async (s, id) => (await s.deliveries.query({ limit: 100 })).items.filter((d) => d.id.endsWith(`/${id}`));
/** Signs the person up again and confirms them, as they would themselves. */
async function subscribeAgain(s, email) {
  const provider = builtinSubscribers(s.subscribers, resolveOptions({ newsletters: [{ id: "weekly", name: "Weekly" }] }), {
    now: () => s.clock.now,
    vaults: await openVaults(),
  });
  const { token } = await provider.signup({ email, newsletters: ["weekly"], source: "form" });
  assert.equal(await provider.confirm(token), "confirmed");
}

test("the download holds the record and the round-ups sent, and nothing a link could be made from", async () => {
  const s = await site();
  const id = await s.subscribe(ONE, undefined, { tokenHash: "secret-hash", usedTokenHash: "used-hash", token: { iv: "a", data: "b" } });
  await s.subscribe("two@example.org");
  await s.approve();
  await s.drain();
  const shown = await s.person("download", ONE);
  const data = JSON.parse(shown.blocks.find(({ type }) => type === "code").code);
  assert.equal(data.address, ONE);
  assert.deepEqual(data.notEmailed, { unsubscribed: false, reported: null });
  assert.equal(data.list.length, 1);
  assert.equal(data.list[0].subscriptions.weekly.confirmedAt, WEEKLY.confirmedAt);
  assert.deepEqual(data.roundups.map(({ title, outcome }) => [title, outcome]), [["Weekly summary", "sent"]]);
  const text = JSON.stringify(data);
  for (const secret of ["secret-hash", "used-hash", "two@example.org", id]) assert.ok(!text.includes(secret), secret);
  assert.ok(s.logs.every((line) => !line.includes(ONE) && !line.includes(id)));
});

test("a long download is split into parts that join up", async () => {
  const s = await site();
  const many = Object.fromEntries(Array.from({ length: 300 }, (_, i) => [`n${i}`, WEEKLY]));
  await s.subscribe(ONE, many);
  const shown = await s.person("download", ONE);
  assert.ok(shown.blocks.filter(({ type }) => type === "code").length > 1);
  assert.equal(Object.keys((await s.download(ONE)).list[0].subscriptions).length, 300);
});

test("erasing removes them and deletes the records of finished sends, keeping only the keyed hash", async () => {
  const s = await site();
  const id = await s.subscribe(ONE);
  await s.subscribe("two@example.org");
  await s.approve();
  await s.drain();
  assert.equal((await s.person("erase", ONE)).toast.message, "Erased.");
  assert.deepEqual(await deliveryFor(s, id), []);
  const stored = await s.subscribers.get(id);
  assert.deepEqual(Object.keys(stored).sort(), ["keyId", "status"]);
  assert.equal((await s.deliveries.query({ limit: 100 })).items.length, 1, "only theirs");
  const data = await s.download(ONE);
  assert.deepEqual(data.roundups, []);
  assert.deepEqual(data.list, [{ status: "unsubscribed", keyId: stored.keyId }]);
  assert.equal((await s.person("erase", ONE)).toast.message, "There was nothing to erase.");
});

test("erasing never lets a round-up be sent to them twice", async () => {
  const s = await site({ options: { sendBatchSize: 1 } });
  const id = await s.subscribe(ONE);
  await s.subscribe("two@example.org");
  await s.approve();
  await s.run();
  await s.run();
  assert.equal(s.fake.sent.length, 2);
  // Paused with everyone sent to, then cancelled: it can be approved again.
  const { id: campaign, data } = await s.send();
  await s.sends.put(campaign, { ...data, status: "cancelled", cursor: null });
  assert.equal((await s.person("erase", ONE)).toast.message, "Erased.");
  const [kept] = await deliveryFor(s, id);
  assert.deepEqual(kept.data, { campaign, state: "sent", cut: true });
  s.clock.now += 60_000;
  await subscribeAgain(s, ONE);
  s.clock.now += 60_000;
  await s.approve();
  await s.drain();
  assert.equal((await s.send()).data.status, "sent");
  assert.deepEqual(s.recipients(), ["one@example.org", "two@example.org"]);
});

test("erasing during a send leaves the email on its way, and can be run again", async () => {
  let s;
  let during;
  const transport = createFakeTransport({
    async send(message) {
      during ??= await s.person("erase", ONE);
      transport.sent.push({ message });
      return {};
    },
  });
  s = await site({ transport });
  const id = await s.subscribe(ONE);
  await s.approve();
  await s.drain();
  assert.match(during.toast.message, /Partly erased/);
  assert.equal(transport.sent.length, 1);
  assert.equal((await s.send()).data.status, "sent");
  assert.equal((await s.person("erase", ONE)).toast.message, "Erased.");
  assert.deepEqual(await deliveryFor(s, id), []);
});

test("someone erased before a batch is not sent it", async () => {
  const s = await site();
  await s.subscribe(ONE);
  await s.subscribe("two@example.org");
  await s.approve();
  await s.person("erase", ONE);
  await s.drain();
  assert.deepEqual(s.recipients(), ["two@example.org"]);
});

test("a claim a dead run left is not cut down before the send has noticed it", async () => {
  const s = await site();
  const id = await s.subscribe(ONE);
  await s.approve();
  await dieHolding(s, id);
  s.clock.now += 2 * 60_000;
  assert.match((await s.person("erase", ONE)).toast.message, /Partly erased/);
  await s.run();
  assert.equal((await s.send()).data.status, "paused");
  assert.equal((await s.person("erase", ONE)).toast.message, "Erased.");
  const [kept] = await deliveryFor(s, id);
  assert.deepEqual(Object.keys(kept.data).sort(), ["campaign", "cut", "state"]);
});

test("erasing an address never held records nothing about it", async () => {
  const s = await site();
  assert.equal((await s.person("erase", "never@example.org")).toast.message, "There was nothing to erase.");
  assert.deepEqual((await s.subscribers.query({ limit: 10 })).items, []);
});

const reporting = () => createFakeTransport({ webhook: async ({ body }) => JSON.parse(body) });
const BOTH = { weekly: WEEKLY, extra: WEEKLY };

/** Sends the post to one newsletter and waits for it to finish. */
async function sendTo(s, newsletter) {
  const approve = s.buttons(await s.preview({ post: s.post.id, newsletter })).find((b) => b.action_id === "approve");
  await s.press("approve", approve.value);
  for (let i = 0; i < 20 && (await s.sends.get(`${newsletter}.${s.post.id}`)).status === "sending"; i++) await s.run();
}

/** A finished send's records put straight in, for one subscriber. */
async function finishedSends(s, subscriber, count) {
  const { data } = await s.send();
  for (let i = 0; i < count; i++) {
    const campaign = `weekly.old-${i}`;
    await s.sends.put(campaign, { ...data, status: "sent" });
    await s.deliveries.put(`${campaign}/${subscriber}`, { campaign, state: "sent", at: new Date(s.clock.now).toISOString() });
  }
}

test("unsubscribing from all by link deletes their records of finished sends, and no one else's", async () => {
  const s = await site();
  const id = await s.subscribe(ONE, BOTH);
  await s.subscribe("two@example.org");
  await sendTo(s, "weekly");
  await sendTo(s, "extra");
  assert.equal(await s.unsubscribe(id), 200);
  assert.deepEqual(await deliveryFor(s, id), []);
  assert.equal((await s.deliveries.query({ limit: 100 })).items.length, 1);
  assert.deepEqual(await s.queued(), []);
  assert.equal(await s.unsubscribe(id), 200, "again");
});

test("unsubscribing from one newsletter deletes only that one's records, until it is the last", async () => {
  const s = await site();
  const id = await s.subscribe(ONE, BOTH);
  await sendTo(s, "weekly");
  await sendTo(s, "extra");
  await s.unsubscribe(id, "weekly");
  assert.deepEqual((await deliveryFor(s, id)).map((d) => d.data.campaign), [`extra.${s.post.id}`]);
  assert.deepEqual(Object.keys((await s.subscribers.get(id)).subscriptions), ["extra"]);
  await s.unsubscribe(id, "extra");
  assert.deepEqual(await deliveryFor(s, id), []);
});

test("a service's unsubscribe report deletes the records; a bounce or complaint leaves them", async () => {
  for (const [type, left] of [["unsubscribe", 0], ["bounce", 1], ["complaint", 1]]) {
    const s = await site({ transport: reporting() });
    const id = await s.subscribe(ONE);
    await s.approve();
    await s.drain();
    assert.equal(await s.report(ONE, type), 200);
    assert.equal((await deliveryFor(s, id)).length, left, type);
  }
});

test("removing someone from the list deletes their records of finished sends", async () => {
  const s = await site();
  const id = await s.subscribe(ONE);
  await s.approve();
  await s.drain();
  assert.equal((await s.person("remove", ONE)).toast.message, "Removed from the list.");
  assert.deepEqual(await deliveryFor(s, id), []);
});

test("an unfinished send keeps the record without its time, nobody gets it twice, and it goes once finished", async () => {
  const s = await site({ options: { sendBatchSize: 1 } });
  const id = await s.subscribe(ONE);
  await s.subscribe("two@example.org");
  await s.approve();
  await s.run();
  const { id: campaign, data } = await s.send();
  await s.sends.put(campaign, { ...data, status: "cancelled", cursor: null });
  await s.unsubscribe(id);
  const [kept] = await deliveryFor(s, id);
  assert.deepEqual(kept.data, { campaign, state: "sent", cut: true });
  assert.deepEqual(await s.queued(), []);
  s.clock.now += 60_000;
  await subscribeAgain(s, ONE);
  s.clock.now += 60_000;
  await s.approve();
  await s.drain();
  assert.equal((await s.send()).data.status, "sent");
  assert.deepEqual(s.recipients(), ["one@example.org", "two@example.org"]);
  assert.deepEqual(await deliveryFor(s, id), []);
});

test("an email on its way while they unsubscribe is dealt with by a later run", async () => {
  let s;
  let during;
  const transport = createFakeTransport({
    async send(message) {
      during ??= await s.unsubscribe(id);
      transport.sent.push({ message });
      return {};
    },
  });
  s = await site({ transport });
  const id = await s.subscribe(ONE);
  await s.approve();
  await s.drain();
  assert.equal(during, 200);
  assert.equal((await s.send()).data.status, "sent");
  assert.equal((await deliveryFor(s, id)).length, 1, "recorded when the send finished");
  assert.equal((await s.queued()).length, 1);
  s.clock.now += 60_000;
  await s.run();
  assert.deepEqual(await deliveryFor(s, id), []);
  assert.deepEqual(await s.queued(), []);
});

test("an unsubscribe succeeds when its cleanup cannot run, which a later run does", async () => {
  const s = await site({ transport: reporting() });
  const id = await s.subscribe(ONE);
  const two = await s.subscribe("two@example.org");
  await s.approve();
  await s.drain();
  s.fault.deliveries = true;
  assert.equal(await s.unsubscribe(id), 200);
  assert.equal(await s.report("two@example.org", "unsubscribe"), 200);
  assert.equal((await s.subscribers.get(id)).status, "unsubscribed");
  assert.equal((await s.queued()).length, 2);
  await s.run();
  assert.equal((await s.queued()).length, 2, "kept after failing again");
  s.fault.deliveries = false;
  s.clock.now += 60 * 60_000;
  await s.run();
  assert.deepEqual(await deliveryFor(s, id), []);
  assert.deepEqual(await deliveryFor(s, two), []);
  assert.deepEqual(await s.queued(), []);
  assert.ok(s.logs.some((line) => line.includes("cleanup failed")));
  assert.ok(s.logs.every((line) => !line.includes(id) && !line.includes(ONE)));
});

test("a long history is cleared a few records at a time", async () => {
  const s = await site();
  const id = await s.subscribe(ONE);
  await s.approve();
  await s.drain();
  await finishedSends(s, id, 30);
  await s.unsubscribe(id);
  assert.equal((await deliveryFor(s, id)).length, 31 - 10);
  await s.run();
  assert.equal((await deliveryFor(s, id)).length, 31 - 10 - 10);
  s.clock.now += 60_000;
  await s.run();
  s.clock.now += 60_000;
  await s.run();
  assert.deepEqual(await deliveryFor(s, id), []);
  assert.deepEqual(await s.queued(), []);
});

test("a cleanup taken up after they subscribed again leaves what was sent since", async () => {
  const s = await site();
  const id = await s.subscribe(ONE);
  await s.approve();
  await s.drain();
  s.fault.deliveries = true;
  await s.unsubscribe(id);
  s.fault.deliveries = false;
  s.clock.now += 60_000;
  const campaign = "weekly.since";
  await s.sends.put(campaign, (await s.send()).data);
  await s.deliveries.put(`${campaign}/${id}`, { campaign, state: "sent", at: new Date(s.clock.now).toISOString() });
  await s.run();
  assert.deepEqual((await deliveryFor(s, id)).map((d) => d.data.campaign), [campaign]);
});

test("a send that finishes while a record is being cut down leaves no record", async () => {
  const s = await site({ options: { sendBatchSize: 1 } });
  const id = await s.subscribe(ONE);
  await s.subscribe("two@example.org");
  await s.approve();
  await s.run();
  await s.run();
  const [mine] = await deliveryFor(s, id);
  const campaign = mine.data.campaign;
  // As the run that finishes it does: the status first, then the records already cut down.
  s.fault.beforeCut = async () => {
    const data = await s.sends.get(campaign);
    await s.sends.put(campaign, { ...data, status: "sent" });
  };
  await s.sends.put(campaign, { ...(await s.sends.get(campaign)), status: "paused" });
  await s.unsubscribe(id);
  assert.deepEqual(await deliveryFor(s, id), []);
  assert.deepEqual(await s.queued(), []);
});

/** 190 finished sends after the real one, with this subscriber's records in the ones numbered. */
async function longHistory(s, subscriber, numbered) {
  const { data } = await s.send();
  for (let i = 0; i < 190; i++) {
    const approvedAt = new Date(s.clock.now + i + 1).toISOString();
    await s.sends.put(`weekly.old-${i}`, { ...data, status: "sent", approvedAt });
  }
  for (const i of numbered) {
    const campaign = `weekly.old-${i}`;
    await s.deliveries.put(`${campaign}/${subscriber}`, { campaign, state: "sent", at: new Date(s.clock.now).toISOString() });
  }
  s.clock.now += 1000;
}

test("unsubscribing deletes records beyond the first 100 sends at once, where no task runs", async () => {
  const s = await site({ cronMissing: true });
  const id = await s.subscribe(ONE);
  await s.approve();
  await s.drain();
  await longHistory(s, id, [135, 189]);
  await s.unsubscribe(id);
  assert.deepEqual(await deliveryFor(s, id), []);
  assert.deepEqual(await s.queued(), []);
});

test("a queued cleanup takes a long history a page of sends at a time", async () => {
  const s = await site();
  const id = await s.subscribe(ONE);
  await s.approve();
  await s.drain();
  await longHistory(s, id, [60, 135]);
  s.fault.deliveries = true;
  await s.unsubscribe(id);
  s.fault.deliveries = false;
  const left = async () => (await deliveryFor(s, id)).map((d) => d.data.campaign).filter((c) => c.startsWith("weekly.old-"));
  for (const expected of [["weekly.old-135", "weekly.old-60"], ["weekly.old-135"], []]) {
    s.fault.sendReads = 0;
    await s.run();
    // One to look for a send to work, and one page for the cleanup.
    assert.equal(s.fault.sendReads, 2);
    assert.deepEqual((await left()).sort(), expected);
    assert.equal((await s.queued()).length, 1, "more sends to look at");
  }
  await s.run();
  assert.deepEqual(await s.queued(), []);
});

test("queued cleanups wait while there is a send to work, even one that sends nothing", async () => {
  const s = await site();
  const id = await s.subscribe(ONE);
  await s.approve();
  await s.drain();
  s.fault.deliveries = true;
  await s.unsubscribe(id);
  s.fault.deliveries = false;
  s.clock.now += 60 * 60_000;
  const { data } = await s.send();
  // Its approved sender no longer matches, so the run pauses it and sends nothing.
  const approved = { ...data.approved, from: { email: "other@example.com", name: "" } };
  await s.sends.put("weekly.waiting", { ...data, approved, status: "sending", cursor: null, leaseUntil: 0 });
  await s.run();
  assert.equal((await s.sends.get("weekly.waiting")).status, "paused");
  assert.equal((await s.queued()).length, 1);
  await s.run();
  assert.deepEqual(await deliveryFor(s, id), []);
});

test("the download shows a queued cleanup, and erasing removes it", async () => {
  const s = await site();
  const id = await s.subscribe(ONE);
  await s.approve();
  await s.drain();
  s.fault.deliveries = true;
  await s.unsubscribe(id);
  s.fault.deliveries = false;
  const at = new Date(s.clock.now).toISOString();
  assert.deepEqual((await s.download(ONE)).deletionsWaiting, [{ newsletter: "all", unsubscribedAt: at }]);
  assert.equal((await s.person("erase", ONE)).toast.message, "Erased.");
  assert.deepEqual(await s.queued(), []);
  assert.deepEqual((await s.download(ONE)).deletionsWaiting, []);
});

const DAY = 24 * 60 * 60_000;
const records = async (s, campaign) => s.deliveries.count({ campaign });

test("an unsubscribe looks up no record of a send whose records are all deleted; erasing still does", async () => {
  const s = await site();
  const id = await s.subscribe(ONE);
  await s.approve();
  await s.drain();
  const { id: expired } = await s.send();
  s.clock.now += 30 * DAY;
  await s.run();
  assert.equal(await records(s, expired), 0);
  const { data } = await s.send();
  // Finished by an earlier build: no counts and no date, and its records are kept.
  const { counts, ...earlier } = data;
  await s.sends.put("weekly.earlier", earlier);
  // Due, or being deleted: the counts are saved but the date is still there.
  await s.sends.put("weekly.due", { ...data, recordsDue: s.clock.now + DAY });
  // The same for a cancelled one, which has its own date.
  await s.sends.put("weekly.closing", { ...data, status: "closed", cancelledDue: s.clock.now + DAY });
  for (const campaign of ["weekly.earlier", "weekly.due", "weekly.closing"]) {
    await s.deliveries.put(`${campaign}/${id}`, { campaign, state: "sent", at: new Date(s.clock.now).toISOString() });
  }
  const lookedUp = () => [...new Set(s.fault.lookedUp.map((key) => key.split("/")[0]))].sort();
  s.fault.lookedUp = [];
  await s.unsubscribe(id);
  assert.deepEqual(lookedUp(), ["weekly.closing", "weekly.due", "weekly.earlier"]);
  assert.deepEqual(await deliveryFor(s, id), []);
  assert.deepEqual(await s.queued(), []);
  // As a restored backup would: a record of the send whose records were deleted.
  await s.deliveries.put(`${expired}/${id}`, { campaign: expired, state: "sent", at: new Date(s.clock.now).toISOString() });
  s.fault.lookedUp = [];
  assert.equal((await s.person("erase", ONE)).toast.message, "Erased.");
  assert.ok(lookedUp().includes(expired));
  assert.deepEqual(await deliveryFor(s, id), []);
});

test("what an erase leaves queued looks in every send, even after a later unsubscribe", async () => {
  const s = await site();
  const id = await s.subscribe(ONE);
  await s.approve();
  await s.drain();
  const { id: expired } = await s.send();
  s.clock.now += 30 * DAY;
  await s.run();
  // A paused send with an email on its way, so that the erase has something to come back for.
  const { data } = await s.send();
  await s.sends.put("weekly.busy", { ...data, status: "paused" });
  await s.deliveries.put(`weekly.busy/${id}`, { campaign: "weekly.busy", state: "sending", at: new Date(s.clock.now).toISOString() });
  await s.person("erase", ONE);
  assert.equal((await s.queued()).length, 1);
  const restore = () =>
    s.deliveries.put(`${expired}/${id}`, { campaign: expired, state: "sent", at: new Date(s.clock.now).toISOString() });
  const restored = () => s.deliveries.get(`${expired}/${id}`);
  await restore();
  await s.unsubscribe(id);
  assert.equal(await restored(), null, "by the unsubscribe, which queues over the erase");
  assert.equal((await s.queued()).length, 1);
  await restore();
  s.clock.now += 3 * 60_000;
  await s.run();
  assert.equal(await restored(), null, "by the queued cleanup");
  assert.deepEqual(await s.queued(), []);
});
/** The Sent, Failed and Outcome not known shown for the latest send. */
const shownCounts = async (s) => {
  const { blocks } = await s.admin({ type: "page_load", page: "/roundup" });
  const { fields } = blocks.find(({ type }) => type === "fields");
  return fields.slice(-3).map(({ value }) => value);
};

test("records of a finished send are deleted after 30 days, a limited number a run, and its counts stay", async () => {
  const s = await site();
  await s.subscribe(ONE);
  await s.approve();
  await s.drain();
  const { id: campaign, data } = await s.send();
  assert.equal(data.finishedAt, new Date(s.clock.now).toISOString());
  for (let i = 0; i < 600; i++) await s.deliveries.put(`${campaign}/old-${i}`, { campaign, state: i < 2 ? "failed" : "sent" });
  s.clock.now += 30 * DAY - 1;
  await s.run();
  assert.equal(await records(s, campaign), 601);
  s.clock.now += 1;
  await s.run();
  assert.equal(await records(s, campaign), 101);
  assert.deepEqual(await shownCounts(s), ["599", "2", "0"]);
  await s.run();
  assert.equal(await records(s, campaign), 0);
  assert.deepEqual(await shownCounts(s), ["599", "2", "0"]);
  assert.equal((await s.send()).data.recordsDue, undefined);
  assert.equal((await s.send()).data.status, "sent");
  assert.equal(await s.approveValue(), undefined, "it cannot be approved again");
});

test("a send that is paused keeps its records however old, so nobody is sent it twice", async () => {
  for (const status of ["paused"]) {
    const s = await site({ options: { sendBatchSize: 1 } });
    const id = await s.subscribe(ONE);
    await s.subscribe("two@example.org");
    await s.approve();
    await s.run();
    const { id: campaign, data } = await s.send();
    await s.sends.put(campaign, { ...data, status });
    await s.unsubscribe(id);
    s.clock.now += 365 * DAY;
    await s.run();
    await s.run();
    const [kept] = await deliveryFor(s, id);
    assert.deepEqual(kept.data, { campaign, state: "sent", cut: true }, status);
  }
});

test("expiry waits for queued cleanups, and one that fails is put back without holding up the next", async () => {
  const s = await site();
  const id = await s.subscribe(ONE);
  await s.approve();
  await s.drain();
  const { id: campaign, data } = await s.send();
  await s.sends.put("weekly.next", { ...data, recordsDue: data.recordsDue + 1 });
  await s.deliveries.put(`weekly.next/${id}`, { campaign: "weekly.next", state: "sent" });
  s.clock.now += 31 * DAY;
  await s.cleanups.put(`${id}/extra`, { subscriber: id, newsletter: "extra", before: new Date(0).toISOString(), due: 0 });
  await s.run();
  assert.equal(await records(s, campaign), 1, "the cleanup went first");
  s.fault.expiry = campaign;
  await s.run();
  assert.equal((await s.sends.get(campaign)).recordsDue, s.clock.now + 60 * 60_000);
  assert.ok(s.logs.some((line) => line.includes("expired delivery records could not be deleted")));
  await s.run();
  assert.equal(await records(s, "weekly.next"), 0);
  s.fault.expiry = null;
  s.clock.now += 60 * 60_000;
  await s.run();
  assert.equal(await records(s, campaign), 0);
});

test("records are not deleted for a send that is not finished, even one marked as due", async () => {
  for (const status of ["sending", "paused", "cancelled"]) {
    const s = await site();
    await s.subscribe(ONE);
    await s.approve();
    await s.drain();
    const { id: campaign, data } = await s.send();
    // Leased, so that the one still "sending" is left to expiry and not worked.
    await s.sends.put(campaign, { ...data, status, recordsDue: s.clock.now, leaseUntil: s.clock.now + DAY });
    await s.run();
    assert.equal(await records(s, campaign), 1, status);
  }
});

test("a cancelled send is given a time for its records to be deleted, and a paused one never is", async () => {
  const unfinished = async (s, status, what) => {
    const { data } = await s.send();
    assert.equal(data.status, status, what);
    // cultpodcasts/freedomtimes#324: 30 days after cancelling.
    const due = status === "cancelled" ? s.clock.now + 30 * DAY : undefined;
    assert.equal(data.cancelledDue, due, what);
    // An earlier build's queue, which only a finished send may be in.
    assert.equal(data.recordsDue, undefined, what);
    assert.equal(data.cancelledAt, status === "cancelled" ? s.clock.now : undefined, what);
    assert.equal(data.finishedAt, undefined, what);
  };
  const started = async (options) => {
    const s = await site(options);
    await s.subscribe(ONE);
    await s.subscribe("two@example.org");
    await s.approve();
    return s;
  };

  let s = await started({ options: { sendBatchSize: 1 } });
  await s.run();
  const { id } = await s.send();
  await s.sends.put(id, { ...(await s.sends.get(id)), status: "paused" });
  await s.press("cancel", { id });
  await unfinished(s, "cancelled", "cancelled after it was paused");

  s = await started({ options: { sendBatchSize: 1 } });
  await s.run();
  await s.press("cancel", { id: (await s.send()).id });
  await unfinished(s, "cancelled", "cancelled while sending");

  s = await started();
  await s.access.set("fromName", "Someone else");
  await s.run();
  await unfinished(s, "paused", "the sender changed");

  s = await site();
  await s.subscribeMany(5);
  await s.approve();
  s.fake.failing = true;
  await s.run();
  await unfinished(s, "paused", "failures in a row");

  s = await site();
  await s.subscribe(ONE, undefined, { email: "not a sealed address" });
  await s.approve();
  await s.run();
  await unfinished(s, "paused", "a record that cannot be read, at the end of the list");

  s = await site();
  const reader = await s.subscribe(ONE);
  await s.approve();
  await dieHolding(s, reader);
  s.clock.now += 2 * 60_000;
  await s.run();
  await unfinished(s, "paused", "a run that stopped part way");
});

/* Cancelled sends (cultpodcasts/freedomtimes#324). */

/** One of two sent, then cancelled. */
async function cancelledPartWay(options) {
  const s = await site({ options: { sendBatchSize: 1 }, ...options });
  await s.subscribe(ONE);
  await s.subscribe("two@example.org");
  await s.approve();
  await s.run();
  await s.press("cancel", { id: (await s.send()).id });
  return s;
}

const refusedForAge = /cancelled more than 30 days ago/;

test("a cancelled send can be approved again for 30 days, and not from then on, task or no task", async () => {
  let s = await cancelledPartWay();
  s.clock.now += 30 * DAY - 1;
  await s.run();
  assert.equal((await s.send()).data.status, "cancelled");
  assert.equal((await s.approve()).toast.type, "success");
  await s.drain();
  assert.deepEqual(s.recipients(), ["one@example.org", "two@example.org"]);

  s = await cancelledPartWay();
  const value = await s.approveValue();
  s.clock.now += 30 * DAY;
  const preview = await s.preview();
  assert.equal(s.buttons(preview).some((b) => b.action_id === "approve"), false);
  assert.match(JSON.stringify(preview.blocks), refusedForAge);
  assert.match((await s.press("approve", value)).toast.message, refusedForAge);
  const page = JSON.stringify(await s.admin({ type: "page_load", page: "/roundup" }));
  assert.match(page, /Cancelled, cannot be sent again/);
  assert.equal((await s.send()).data.status, "cancelled");
});

test("30 days after cancelling, the send is closed before any record is deleted, over several runs", async () => {
  const s = await cancelledPartWay();
  const { id: campaign } = await s.send();
  for (let i = 0; i < 600; i++) await s.deliveries.put(`${campaign}/old-${i}`, { campaign, state: "sent" });
  const value = await s.approveValue();
  s.clock.now += 30 * DAY;
  await s.run();
  assert.equal((await s.send()).data.status, "closed");
  assert.equal(await records(s, campaign), 101);
  assert.match((await s.press("approve", value)).toast.message, refusedForAge);
  assert.deepEqual(await shownCounts(s), ["601", "0", "0"]);
  await s.run();
  assert.equal(await records(s, campaign), 0);
  assert.equal((await s.send()).data.cancelledDue, undefined);
  assert.deepEqual(await shownCounts(s), ["601", "0", "0"]);
  assert.match((await s.press("approve", value)).toast.message, refusedForAge);
  await s.run();
  assert.equal(s.fake.sent.length, 1);
});

test("an approval and the closing of a cancelled send at once: only one of them happens", async () => {
  // Closed between the approval reading the send and writing it.
  let s = await cancelledPartWay();
  let { id: campaign } = await s.send();
  let value = await s.approveValue();
  s.clock.now += 30 * DAY - 1;
  s.fault.beforeSendWrite = async (data) => {
    if (data.status !== "sending") return;
    s.fault.beforeSendWrite = null;
    s.clock.now += 1;
    await s.run();
  };
  assert.match((await s.press("approve", value)).toast.message, refusedForAge);
  assert.equal((await s.send()).data.status, "closed");
  assert.equal(await records(s, campaign), 0);

  // Approved, just in time, between the task reading the send and closing it.
  s = await cancelledPartWay();
  ({ id: campaign } = await s.send());
  value = await s.approveValue();
  s.clock.now += 30 * DAY;
  let approved;
  s.fault.beforeSendWrite = async (data) => {
    if (data.status !== "closed") return;
    s.fault.beforeSendWrite = null;
    s.clock.now -= 1;
    approved = await s.press("approve", value);
    s.clock.now += 1;
  };
  await s.run();
  assert.equal(approved.toast.type, "success");
  assert.equal((await s.send()).data.status, "sending");
  assert.equal(await records(s, campaign), 1, "nothing was deleted");
  await s.drain();
  assert.deepEqual(s.recipients(), ["one@example.org", "two@example.org"]);
});

test("a batch still with the service when its send is closed leaves no record behind", async () => {
  let s;
  const transport = createFakeTransport({
    async send(message) {
      transport.sent.push({ message });
      const { id } = await s.send();
      await s.press("cancel", { id });
      s.clock.now += 30 * DAY;
      await s.run();
      assert.equal(await records(s, id), 0);
      return {};
    },
  });
  s = await site({ transport });
  await s.subscribeMany(2);
  await s.approve();
  await s.run();
  assert.equal(transport.sent.length, 1);
  assert.equal((await s.send()).data.status, "closed");
  assert.deepEqual(await s.states(), []);
  assert.ok(!s.logs.some((line) => line.startsWith("error")), s.logs.join());
});

test("a send cancelled by an earlier build gets its 30 days when the task first sees it", async () => {
  const s = await cancelledPartWay();
  const { id: campaign, data } = await s.send();
  const { cancelledAt: _, cancelledDue: __, ...old } = data;
  await s.sends.put(campaign, old);
  s.clock.now += 365 * DAY;
  await s.run();
  assert.equal((await s.send()).data.cancelledAt, s.clock.now);
  assert.equal((await s.send()).data.cancelledDue, s.clock.now + 30 * DAY);
  s.clock.now += 30 * DAY - 1;
  await s.run();
  assert.equal(await records(s, campaign), 1);
  assert.ok(await s.approveValue(), "still offered");
  s.clock.now += 1;
  await s.run();
  assert.equal(await records(s, campaign), 0);
  assert.equal((await s.send()).data.status, "closed");
});

test("unsubscribing deletes, not cuts down, the record of a closed send", async () => {
  const s = await cancelledPartWay();
  const { id: campaign } = await s.send();
  const id = (await s.deliveries.query({ limit: 1 })).items[0].id.split("/")[1];
  const data = (await s.send()).data;
  // Closed, with its records not all deleted yet.
  await s.sends.put(campaign, { ...data, status: "closed" });
  await s.unsubscribe(id);
  assert.equal(await records(s, campaign), 0);
});

test("older cancelled sends are dated a few a run, until all are", async () => {
  const s = await cancelledPartWay();
  const { cancelledAt: _, cancelledDue: __, ...old } = (await s.send()).data;
  for (let i = 0; i < 11; i++) {
    await s.sends.put(`weekly.older-${i}`, { ...old, approvedAt: new Date(s.clock.now + i).toISOString() });
  }
  const dated = async () => (await s.sends.query({ limit: 100 })).items.filter(({ data }) => data.cancelledAt !== undefined);
  // The one cancelled by this build is dated already.
  for (const expected of [6, 11, 12]) {
    await s.run();
    assert.equal((await dated()).length, expected);
  }
});

test("a cancelled send does not hold up an earlier build's deleting of finished ones", async () => {
  const s = await cancelledPartWay();
  const { id: campaign, data } = await s.send();
  s.clock.now += 30 * DAY;
  await s.sends.put("weekly.done", { ...data, status: "sent", cancelledAt: undefined, cancelledDue: undefined, recordsDue: s.clock.now });
  // As an earlier build looks for what is due: the oldest only, and it stops there unless it is "sent".
  const next = async () =>
    (await s.sends.query({ where: { recordsDue: { lte: s.clock.now } }, orderBy: { recordsDue: "asc" }, limit: 1 })).items[0]?.id;
  assert.equal(await next(), "weekly.done", "while cancelled");
  await s.run();
  await s.run();
  assert.equal((await s.sends.get(campaign)).status, "closed");
  assert.equal((await s.sends.get(campaign)).recordsDue, undefined);
  assert.equal(await records(s, campaign), 0);
});

/* Records a restored subscriber database brings back (cultpodcasts/freedomtimes#359). */

/** As a restore does: a record of a send, put back. */
const bringBack = (s, campaign, name = "back") => s.deliveries.put(`${campaign}/${name}`, { campaign, state: "sent" });
const HOUR = 60 * 60_000;

test("records brought back to a send whose records were deleted are deleted again, as often as it happens", async () => {
  for (const finished of ["sent", "closed"]) {
    let s;
    if (finished === "closed") s = await cancelledPartWay();
    else {
      s = await site();
      await s.subscribe(ONE);
      await s.approve();
      await s.drain();
    }
    const { id: campaign } = await s.send();
    s.clock.now += 30 * DAY;
    await s.run();
    assert.equal((await s.send()).data.status, finished);
    assert.equal(await records(s, campaign), 0);
    const counts = (await s.send()).data.counts;
    for (let restore = 0; restore < 2; restore++) {
      await bringBack(s, campaign);
      s.clock.now += HOUR;
      await s.run();
      assert.equal(await records(s, campaign), 0, finished);
    }
    assert.deepEqual((await s.send()).data.counts, counts);
    assert.equal(s.fake.sent.length, 1);
  }
});

test("records brought back are deleted over several runs, through all the sends, then it rests an hour", async () => {
  const s = await site();
  await s.subscribe(ONE);
  await s.approve();
  await s.drain();
  const { id: campaign } = await s.send();
  s.clock.now += 30 * DAY;
  await s.run();
  const { data } = await s.send();
  // Two pages of sends, the one with records last.
  for (let i = 0; i < 59; i++) await s.sends.put(`weekly.gone-${i}`, { ...data, approvedAt: new Date(APPROVED_AT - 60 + i).toISOString() });
  for (let i = 0; i < 150; i++) await bringBack(s, campaign, `back-${i}`);
  s.clock.now += HOUR;
  await s.run();
  assert.equal(await records(s, campaign), 150, "not on the first page");
  await s.run();
  assert.equal(await records(s, campaign), 50);
  await s.run();
  assert.equal(await records(s, campaign), 0);
  await bringBack(s, campaign);
  await s.run();
  await s.run();
  assert.equal(await records(s, campaign), 1, "resting");
  s.clock.now += HOUR;
  await s.run();
  await s.run();
  assert.equal(await records(s, campaign), 0);
  assert.ok(!s.logs.some((line) => line.startsWith("error")), s.logs.join());
});

test("the records of a send that can still run, or of an earlier build's, are not swept", async () => {
  const s = await cancelledPartWay();
  const { id: campaign, data } = await s.send();
  const { cancelledAt, cancelledDue, ...rest } = data;
  const counts = { sent: 1, failed: 0, unknown: 0 };
  const kept = {
    [campaign]: data,
    // As a restore of the site's database can leave them: unfinished, whatever else they say.
    "weekly.paused": { ...rest, status: "paused", counts },
    "weekly.sending": { ...rest, status: "sending", counts, leaseUntil: s.clock.now + 2 * DAY },
    "weekly.cancelled": { ...data, counts, cancelledAt: s.clock.now + DAY, cancelledDue: undefined },
    // Finished by an earlier build: no counts and no date.
    "weekly.earlier": { ...rest, status: "sent" },
  };
  for (const [id, send] of Object.entries(kept)) {
    await s.sends.put(id, send);
    await bringBack(s, id);
  }
  const before = await s.deliveries.count();
  await s.run();
  s.clock.now += HOUR;
  await s.run();
  assert.equal(await s.deliveries.count(), before);
});

test("a pass that finds nothing only counts the records, and queries them only to delete some", async () => {
  const s = await site();
  await s.subscribe(ONE);
  await s.approve();
  await s.drain();
  const { id: campaign } = await s.send();
  s.clock.now += 30 * DAY;
  await s.run();
  /** What one pass of the sweep asks of the delivery records. */
  const pass = async () => {
    s.clock.now += HOUR;
    s.fault.asked = [];
    await s.run();
    return s.fault.asked;
  };
  // A query that finds none reads every record in EmDash's storage; a count goes by the campaign index.
  assert.deepEqual(await pass(), ["count"]);
  await bringBack(s, campaign);
  assert.deepEqual(await pass(), ["count", "query"]);
  assert.equal(await records(s, campaign), 0);
});
