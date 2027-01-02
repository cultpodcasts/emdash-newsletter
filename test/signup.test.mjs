// Runs the plugin's routes through EmDash's PluginManager. The database is an in-memory one that
// needs no server; the plugin itself only uses EmDash's storage API. The manager skips body parsing
// and CSRF (EmDash's HTTP layer), so routes are given already-parsed input.
import assert from "node:assert/strict";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { createNewsletterPlugin, newsletter, PLUGIN_ID, VERSION } from "@cultpodcasts/emdash-newsletter";
import { newsletterPages } from "@cultpodcasts/emdash-newsletter/astro";
import { newsletterSignupNotice } from "@cultpodcasts/emdash-newsletter/signup-notice";
import { GET } from "@cultpodcasts/emdash-newsletter/page";
import { createFakeTransport } from "@cultpodcasts/emdash-newsletter/testing";
import { sesTransport } from "@cultpodcasts/emdash-newsletter-ses";
import { PluginManager } from "emdash";
import { runMigrations } from "emdash/db";
import { createDialect } from "emdash/db/sqlite";
import { createSettingsAccess, OptionsRepository, PluginStorageRepository } from "emdash/internal/plugins/host";
import { Kysely } from "kysely";
// The plugin does not export its key handling; tests use it to read addresses back.
import { builtinSubscribers } from "../packages/core/dist/builtin-subscribers.js";
import { resolveOptions } from "../packages/core/dist/options.js";
import { openVaults } from "../packages/core/dist/vault.js";
import { THUMBNAIL_HOSTS } from "../packages/core/dist/embeds.js";

const SITE = "https://news.example.com";
const MINUTE = 60_000;
const HOUR = 60 * MINUTE;
const DAY = 24 * HOUR;
const TYPES = [
  { id: "weekly", name: "Weekly round-up" },
  { id: "extra", name: "Extra" },
  { id: "third", name: "Third" },
];

// Throwaway keys, made for this run.
const newKey = () => `emdash_enc_v1_${Buffer.from(crypto.getRandomValues(new Uint8Array(32))).toString("base64url")}`;
process.env.EMDASH_ENCRYPTION_KEY = newKey();

/** Puts the key back after a test that changes it. */
function restoreKeyAfter(t) {
  const previous = process.env.EMDASH_ENCRYPTION_KEY;
  t.after(() => {
    process.env.EMDASH_ENCRYPTION_KEY = previous;
  });
}

// What a site has to set before anyone can sign up.
const SENDER = { fromAddress: "news@example.com", postalAddress: "1 Example Street", contactDetails: "hello@example.com" };

async function site({
  options,
  settings = SENDER,
  transports,
  siteUrl = SITE,
  sendTimeoutMs,
  purgeBudgetMs,
  breakSettings = false,
  http,
} = {}) {
  const fake = createFakeTransport();
  const clock = { now: Date.parse("2030-01-01T00:00:00Z") };
  const logs = [];
  const scheduled = [];
  const db = new Kysely({ dialect: createDialect({ url: ":memory:" }) });
  await runMigrations(db);
  const plugin = createNewsletterPlugin(
    { newsletters: TYPES, ...options },
    { transports: transports ?? [fake], now: () => clock.now, sendTimeoutMs, purgeBudgetMs },
  );
  const record = (level) => (message, data) => logs.push(`${level} ${message} ${JSON.stringify(data)}`);
  const cron = {
    list: async () => scheduled,
    schedule: async (name, { schedule }) => scheduled.push({ name, schedule }),
  };
  // PluginManager has no site URL, site name or cron; the EmDash runtime does. Supply them here.
  for (const route of Object.values(plugin.routes)) {
    const handler = route.handler;
    route.handler = (ctx) =>
      handler({
        ...ctx,
        site: { ...ctx.site, name: "Example News", url: siteUrl },
        url: (path) => siteUrl + path,
        log: { debug: record("debug"), info: record("info"), warn: record("warn"), error: record("error") },
        cron,
        ...(http ? { http } : {}),
        ...(breakSettings ? { settings: { get: async () => Promise.reject(new Error("storage down")) } } : {}),
      });
  }
  const manager = new PluginManager({ db, trustedProxyHeaders: ["x-test-ip"] });
  manager.register(plugin);
  await manager.activate(PLUGIN_ID);
  const access = createSettingsAccess(new OptionsRepository(db), PLUGIN_ID, plugin.admin.settingsSchema);
  for (const [key, value] of Object.entries(settings)) await access.set(key, value);

  let visitor = 0;
  const invoke = (route, body, ip = `203.0.113.${++visitor}`) =>
    manager.invokeRoute(PLUGIN_ID, route, {
      request: new Request(`${SITE}/_emdash/api/plugins/${PLUGIN_ID}/${route}`, {
        method: "POST",
        headers: ip ? { "x-test-ip": ip } : {},
      }),
      body,
    });
  const subscribers = new PluginStorageRepository(db, PLUGIN_ID, "subscribers", plugin.storage.subscribers.indexes);
  const items = async () => (await subscribers.query({ limit: 100 })).items;
  const all = async () => (await items()).map((item) => item.data);
  const addresses = async () => {
    const vaults = await openVaults();
    return Promise.all(
      (await items()).map(({ id, data }) => vaults.find((v) => v.keyId === data.keyId).open(data.email, id)),
    );
  };
  const find = async (email) => (await all())[(await addresses()).indexOf(email)];
  const form = (fields) => ({ entries: fields.map(([name, value]) => ({ name, kind: "text", value })) });
  const signup = ({ newsletters = ["weekly"], ...body }, ip) => invoke("signup", { newsletters, ...body }, ip);
  /** The unsubscribe route, which reads only the method and the query. */
  const unsubscribeRoute = async (query, method = "POST") => {
    const result = await manager.invokeRoute(PLUGIN_ID, "unsubscribe", {
      request: new Request(`${siteUrl}/_emdash/api/plugins/${PLUGIN_ID}/unsubscribe?${query}`, { method }),
    });
    return { status: result.data.status, location: new Headers(result.data.headers).get("location") };
  };
  return {
    unsubscribeRoute,
    get: (route, query) =>
      manager.invokeRoute(PLUGIN_ID, route, {
        request: new Request(`${SITE}/_emdash/api/plugins/${PLUGIN_ID}/${route}${query}`),
      }),
    access,
    fake,
    clock,
    db,
    plugin,
    logs,
    scheduled,
    invoke,
    all,
    addresses,
    find,
    count: async () => (await subscribers.query({ limit: 100 })).items.length,
    subscribers,
    purge: () => manager.invokeCronHook(PLUGIN_ID, { name: "purge-unconfirmed", scheduledAt: new Date().toISOString() }),
    dump: async () => JSON.stringify(await db.selectFrom("_plugin_storage").selectAll().execute()),
    signup,
    signupForm: async (fields, ip) => location(await invoke("signup-form", form(fields), ip)),
    confirm: async (token) => location(await invoke("confirm", form([["token", token]]))),
    token: (index = -1) => fake.sent.at(index).message.text.match(/\?token=([A-Za-z0-9_-]+)/)[1],
  };
}

function location(result) {
  assert.equal(result.data.status, 303);
  return new Headers(result.data.headers).get("location");
}

/** The privacy-policy route's answer. */
const privacy = async (s, query = "") => {
  const result = await s.get("privacy-policy", query);
  assert.ok(result.success, JSON.stringify(result.error));
  return result.data;
};

const CONFIRMED = "/newsletter?result=confirmed";
const INVALID = "/newsletter?result=invalid-link";
const ALREADY = "/newsletter?result=already-confirmed";
const EMAIL = "reader@example.org";

test("signup stores a pending subscriber and emails a link; confirming records consent", async () => {
  const s = await site();
  const result = await s.signup({ email: "  Reader@Example.org " });
  assert.deepEqual(result.data, { ok: true });
  assert.equal(s.fake.sent.length, 1);
  const { message } = s.fake.sent[0];
  assert.equal(message.to, EMAIL);
  assert.deepEqual(message.from, { email: "news@example.com" });
  assert.match(message.text, /Weekly round-up/);
  assert.match(message.text, /I want to receive the newsletters named in this email/);
  assert.ok(message.text.includes(`${SITE}/newsletter?token=`));
  assert.ok(message.html.includes(`href="${SITE}/newsletter?token=`));

  const token = s.token();
  const requestedAt = new Date(s.clock.now).toISOString();
  let subscriber = await s.find(EMAIL);
  assert.equal(subscriber.status, "pending");
  assert.deepEqual(subscriber.subscriptions, {});
  assert.deepEqual(subscriber.pending, { weekly: { requestedAt, textVersion: "1", source: "json" } });

  s.clock.now += MINUTE;
  assert.equal(await s.confirm(token), CONFIRMED);
  subscriber = await s.find(EMAIL);
  assert.equal(subscriber.status, "active");
  assert.deepEqual(subscriber.subscriptions, {
    weekly: {
      requestedAt,
      textVersion: "1",
      source: "json",
      confirmedAt: new Date(s.clock.now).toISOString(),
      policyVersion: (await privacy(s)).version,
    },
  });
  assert.deepEqual([subscriber.tokenHash, subscriber.token, subscriber.pending], [null, null, {}]);
  assert.equal(await s.confirm(token), ALREADY, "a token works once");
});

test("a made-up confirmation token causes no privacy text to be written", async () => {
  const s = await site();
  const written = async () =>
    (await s.db.selectFrom("_plugin_storage").select("id").where("collection", "=", "policies").execute()).length;
  for (const token of ["junk", "a".repeat(43)]) assert.equal(await s.confirm(token), INVALID);
  assert.equal(await written(), 0);
  await s.signup({ email: EMAIL });
  assert.equal(await s.confirm(s.token()), CONFIRMED);
  assert.equal(await written(), 2, "the version, and which one is current");
});

test("the database holds no address, plain address hash, IP address or token", async () => {
  const s = await site();
  await s.signup({ email: EMAIL }, "198.51.100.77");
  await s.signupForm([["email", "second@example.org"], ["newsletter", "weekly"]], "2001:db8::77");
  const token = s.token();
  const dump = await s.dump();
  const sha = async (value) => Buffer.from(await crypto.subtle.digest("SHA-256", new TextEncoder().encode(value)));
  for (const secret of ["reader", "second@", "example.org", "198.51.100", "2001:db8", token, '"ip:']) {
    assert.ok(!dump.includes(secret), secret);
  }
  for (const value of [EMAIL, "second@example.org", "198.51.100.77", "2001:db8::77"]) {
    assert.ok(!dump.includes((await sha(value)).toString("hex")), value);
  }
  assert.deepEqual((await s.addresses()).sort(), [EMAIL, "second@example.org"]);
  const counters = await s.db.selectFrom("_plugin_storage").select("id").where("collection", "=", "counters").execute();
  assert.deepEqual(counters.map((row) => row.id), ["all"]);
});

test("without a usable key nothing is stored or sent", async (t) => {
  restoreKeyAfter(t);
  for (const key of [undefined, "", "not-a-key"]) {
    if (key === undefined) delete process.env.EMDASH_ENCRYPTION_KEY;
    else process.env.EMDASH_ENCRYPTION_KEY = key;
    const s = await site();
    assert.equal((await s.signup({ email: EMAIL })).error.code, "UNAVAILABLE", String(key));
    assert.equal(s.fake.sent.length, 0);
    assert.equal(await s.dump(), "[]");
  }
});

test("adding a key keeps existing subscribers; new ones use the new key", async (t) => {
  restoreKeyAfter(t);
  const s = await site();
  await s.signup({ email: EMAIL });
  const oldKeyId = (await s.all())[0].keyId;
  process.env.EMDASH_ENCRYPTION_KEY = `${newKey()},${process.env.EMDASH_ENCRYPTION_KEY}`;
  s.clock.now += HOUR;
  await s.signup({ email: EMAIL });
  assert.equal(await s.count(), 1, "found under the old key");
  assert.equal(await s.confirm(s.token()), CONFIRMED);
  await s.signup({ email: "second@example.org" });
  assert.notEqual((await s.find("second@example.org")).keyId, oldKeyId);
  assert.equal((await s.find(EMAIL)).keyId, oldKeyId);
});

test("bad and expired tokens confirm nothing", async () => {
  const s = await site();
  await s.signup({ email: EMAIL });
  for (const token of ["", "nonsense", "A".repeat(43)]) assert.equal(await s.confirm(token), INVALID);
  s.clock.now += 48 * HOUR;
  assert.equal(await s.confirm(s.token()), INVALID);
  assert.equal((await s.all())[0].status, "pending");
});

test("simultaneous confirms succeed once", async () => {
  const s = await site();
  await s.signup({ email: EMAIL });
  const results = await Promise.all([s.confirm(s.token()), s.confirm(s.token())]);
  assert.deepEqual(results.sort(), [ALREADY, CONFIRMED]);
});

/** Stands in for the locals EmDash gives a page: the public plugin routes, called in-process. */
const localsFor = (s) => ({
  emdash: {
    handlePublicPluginApiRoute: async (id, method, path, request) =>
      id === PLUGIN_ID && method === "POST" && s.plugin.routes[path.slice(1)]?.public
        ? s.invoke(path.slice(1), await request.json())
        : { success: false },
  },
});
const open = async (s, token) => {
  const response = await GET({ url: new URL(`${SITE}/newsletter?token=${token}`), locals: localsFor(s) });
  return { status: response.status, html: await response.text() };
};

test("opening a used link says so, and only until the link would have expired", async () => {
  const s = await site();
  await s.signup({ email: EMAIL });
  const token = s.token();
  assert.match((await open(s, token)).html, /<button type="submit">Confirm</, "not used yet");
  s.clock.now += MINUTE;
  await s.confirm(token);
  const hash = Buffer.from(await crypto.subtle.digest("SHA-256", new TextEncoder().encode(token))).toString("hex");
  const issued = s.clock.now - MINUTE;
  let subscriber = await s.find(EMAIL);
  assert.deepEqual([subscriber.usedTokenHash, subscriber.usedTokenExpiresAt], [hash, issued + 48 * HOUR]);
  assert.ok(!(await s.dump()).includes(token), "only the hash is kept");

  s.clock.now = issued + 48 * HOUR - 1;
  const used = await open(s, token);
  assert.equal(used.status, 200);
  assert.match(used.html, /<h1>Already confirmed<\/h1>/);
  assert.doesNotMatch(used.html, /<form|token/);
  assert.equal(await s.confirm(token), ALREADY);

  s.clock.now += 1;
  assert.equal(await s.confirm(token), INVALID, "expired, even before the purge");
  assert.doesNotMatch((await open(s, token)).html, /Already confirmed/);
  await s.purge();
  subscriber = await s.find(EMAIL);
  assert.equal(subscriber.status, "active");
  assert.deepEqual([subscriber.usedTokenHash, subscriber.usedTokenExpiresAt], [null, null]);
  assert.deepEqual(Object.keys(subscriber.subscriptions), ["weekly"]);
  assert.ok(!(await s.dump()).includes(hash));
});

test("a used link stays recognised while another newsletter is waiting, and goes with the record", async () => {
  const s = await site();
  await s.signup({ email: EMAIL });
  const first = s.token();
  await s.confirm(first);
  s.clock.now += HOUR;
  await s.signup({ email: EMAIL, newsletters: ["extra"] });
  assert.equal(await s.confirm(first), ALREADY);
  // The purge drops the used hash on time and leaves the newer request alone.
  s.clock.now += 47 * HOUR;
  await s.purge();
  let subscriber = await s.find(EMAIL);
  assert.equal(subscriber.usedTokenHash, null);
  assert.ok(subscriber.pending.extra);
  const second = s.token();
  await s.confirm(second);
  assert.equal(await s.confirm(second), ALREADY);
  // There is no unsubscribe or erasure yet; deleting the record is what they will do.
  const [{ id }] = (await s.subscribers.query({ limit: 1 })).items;
  await s.subscribers.delete(id);
  assert.equal(await s.confirm(second), INVALID);
});

test("replaced and unknown links are not called used", async () => {
  const s = await site();
  await s.signup({ email: EMAIL });
  s.clock.now += MINUTE;
  await s.signup({ email: EMAIL, newsletters: ["extra"] });
  await s.confirm(s.token(1));
  for (const token of [s.token(0), "A".repeat(43)]) {
    assert.equal(await s.confirm(token), INVALID);
    assert.match((await open(s, token)).html, /<button type="submit">Confirm</);
    assert.deepEqual((await s.invoke("token-status", { token })).data, { used: false });
  }
  for (const body of [{}, { token: 1 }, null]) {
    assert.deepEqual((await s.invoke("token-status", body)).data, { used: false });
  }
});

test("the page still offers Confirm when the check cannot be made, and logs why without the token", async (t) => {
  const warn = t.mock.method(console, "warn", () => {});
  const url = new URL(`${SITE}/newsletter?token=${"a".repeat(43)}`);
  for (const handlePublicPluginApiRoute of [
    async () => ({ success: false, error: { code: "STORAGE_INDEXES_NOT_READY", message: "not ready" } }),
    async () => Promise.reject(new TypeError(`failed for ${url}`)),
    undefined,
  ]) {
    const response = await GET({ url, locals: { emdash: { handlePublicPluginApiRoute } } });
    assert.match(await response.text(), /<button type="submit">Confirm</);
  }
  // A missing handler is not a failure, so only the first two warn.
  assert.deepEqual(
    warn.mock.calls.map((call) => call.arguments),
    ["STORAGE_INDEXES_NOT_READY", "TypeError"].map((why) => [`newsletter: used-link check failed: ${why}`]),
  );
});

test("the answer does not reveal whether an address is known", async () => {
  const s = await site();
  const fresh = await s.signup({ email: EMAIL });
  s.clock.now += HOUR;
  const pending = await s.signup({ email: EMAIL });
  await s.confirm(s.token());
  s.clock.now += HOUR;
  const subscribed = await s.signup({ email: EMAIL });
  const tooSoon = await s.signup({ email: EMAIL });
  assert.deepEqual([pending, subscribed, tooSoon], [fresh, fresh, fresh]);
  assert.equal(s.fake.sent.length, 3);
  assert.match(s.fake.sent[2].message.text, /already subscribed/);
  assert.doesNotMatch(s.fake.sent[2].message.text, /token=/);
});

test("one address gets one email per cooldown and three a day, each resend with the same link", async () => {
  const s = await site();
  const again = () => s.signup({ email: EMAIL });
  await again();
  await again();
  assert.equal(s.fake.sent.length, 1);
  s.clock.now += 10 * MINUTE;
  await again();
  assert.equal(s.fake.sent.length, 2);
  assert.equal(s.token(1), s.token(0));
  s.clock.now += 10 * MINUTE;
  await again();
  s.clock.now += 10 * MINUTE;
  await again();
  assert.equal(s.fake.sent.length, 3);
  s.clock.now += DAY;
  await again();
  assert.equal(s.fake.sent.length, 4);
});

test("simultaneous signups for one address send one email", async () => {
  const s = await site();
  await Promise.all([1, 2, 3].map(() => s.signup({ email: EMAIL })));
  assert.equal(s.fake.sent.length, 1);
  assert.equal(await s.count(), 1);
});

test("another newsletter asked for within the cooldown is not lost", async () => {
  const s = await site();
  await s.signup({ email: EMAIL });
  s.clock.now += MINUTE;
  await s.signup({ email: EMAIL, newsletters: ["extra"] });
  assert.equal(s.fake.sent.length, 2);
  assert.match(s.fake.sent[1].message.text, /Weekly round-up, Extra/, "the new link covers both, and says so");
  assert.equal(await s.confirm(s.token(0)), INVALID, "the earlier email did not list both");
  await s.signup({ email: EMAIL, newsletters: ["extra"] });
  await s.signup({ email: EMAIL, newsletters: ["weekly"] });
  assert.equal(s.fake.sent.length, 2, "nothing new, so the cooldown holds");
  assert.equal(await s.confirm(s.token(1)), CONFIRMED);
  assert.deepEqual(Object.keys((await s.find(EMAIL)).subscriptions).sort(), ["extra", "weekly"]);
});

test("within the cooldown, whether an email goes out does not depend on the subscription", async () => {
  const s = await site();
  await s.signup({ email: EMAIL, newsletters: ["extra"] });
  await s.confirm(s.token());
  s.clock.now += HOUR;
  await s.signup({ email: EMAIL });
  await s.signup({ email: EMAIL, newsletters: ["extra"] });
  assert.equal(s.fake.sent.length, 3, "sent although already subscribed, as it would be if not");
});

test("subscriptions are per newsletter, and one has to be chosen", async () => {
  const s = await site();
  await s.signup({ email: EMAIL, newsletters: ["extra"] });
  await s.confirm(s.token());
  assert.deepEqual(Object.keys((await s.find(EMAIL)).subscriptions), ["extra"]);
  for (const newsletters of [[], null, "weekly", ["nope"]]) {
    const refused = await s.invoke("signup", { email: "second@example.org", newsletters });
    assert.equal(refused.error.code, "INVALID_NEWSLETTER", JSON.stringify(newsletters));
  }
  assert.equal(s.fake.sent.length, 1);
});

test("consent wording, its version and the privacy link come from options", async () => {
  const s = await site({ options: { consent: { version: "2030-01", text: "Yes, please." }, privacyUrl: "/privacy" } });
  await s.signup({ email: EMAIL });
  assert.match(s.fake.sent[0].message.text, /Yes, please\./);
  assert.ok(s.fake.sent[0].message.html.includes(`href="${SITE}/privacy"`));
  await s.confirm(s.token());
  assert.equal((await s.find(EMAIL)).subscriptions.weekly.textVersion, "2030-01");
});

test("invalid addresses are refused", async () => {
  const s = await site();
  for (const email of [undefined, "", "reader", "reader@localhost", "a@b.example\r\nBcc: x@y.example", "a b@example.org"]) {
    assert.equal((await s.signup({ email })).error.code, "INVALID_EMAIL", String(email));
  }
  assert.equal(s.fake.sent.length, 0);
  assert.equal(await s.count(), 0);
});

test("a filled honeypot field looks like success and does nothing", async () => {
  const s = await site();
  assert.deepEqual((await s.signup({ email: EMAIL, website: "spam" })).data, { ok: true });
  assert.equal(s.fake.sent.length, 0);
  assert.equal(await s.count(), 0);
});

test("signups are limited overall, and the limit resets after an hour", async () => {
  const s = await site({ options: { signupsPerHour: 2 } });
  let n = 0;
  const next = async () => (await s.signup({ email: `reader${++n}@example.org` })).error?.code ?? "ok";
  assert.deepEqual([await next(), await next(), await next()], ["ok", "ok", "RATE_LIMITED"]);
  s.clock.now += HOUR;
  assert.equal(await next(), "ok");
});

test("unconfirmed signups go on schedule, without any further signup or configuration", async () => {
  const s = await site();
  await s.signup({ email: "never@example.org" });
  await s.signup({ email: "kept@example.org" });
  await s.confirm(s.token());
  assert.deepEqual(s.scheduled, [{ name: "purge-unconfirmed", schedule: "*/15 * * * *" }]);
  s.clock.now += 49 * HOUR;
  await s.purge();
  assert.deepEqual(await s.addresses(), ["kept@example.org"]);
});

test("resending cannot keep an unconfirmed address beyond 7 days", async () => {
  const s = await site({ options: { confirmHours: 168 } });
  const start = s.clock.now;
  for (let day = 0; day < 7; day++) {
    s.clock.now = start + day * DAY;
    await s.signup({ email: EMAIL });
  }
  assert.equal(s.fake.sent.length, 7);
  assert.equal((await s.all())[0].tokenExpiresAt, start + 7 * DAY - HOUR);
  s.clock.now = start + 7 * DAY - HOUR;
  await s.purge();
  assert.equal(await s.count(), 0);
});

test("a purge run stops at its time budget, and later runs finish the work", async () => {
  const s = await site({ purgeBudgetMs: 0 });
  for (let n = 0; n < 3; n++) await s.signup({ email: `reader${n}@example.org` });
  s.clock.now += 7 * DAY;
  await s.purge();
  assert.ok((await s.count()) > 0, "stopped early");
  await s.purge();
  await s.purge();
  assert.equal(await s.count(), 0);
});

test("the purge hook is given longer than its budget", () => {
  const { cron } = createNewsletterPlugin().hooks;
  assert.equal(cron.timeout, 40_000);
});

test("near the 7-day limit the email says how long the link really lasts", async () => {
  const s = await site({ options: { confirmHours: 168 } });
  const start = s.clock.now;
  await s.signup({ email: EMAIL });
  s.clock.now = start + 7 * DAY - HOUR - 20 * MINUTE;
  await s.signup({ email: EMAIL });
  assert.match(s.fake.sent.at(-1).message.text, /works for 20 minutes\./);
});

test("an expired request for an extra newsletter is dropped from a subscriber", async () => {
  const s = await site();
  await s.signup({ email: EMAIL });
  await s.confirm(s.token());
  s.clock.now += HOUR;
  await s.signup({ email: EMAIL, newsletters: ["extra"] });
  s.clock.now += 49 * HOUR;
  await s.purge();
  const subscriber = await s.find(EMAIL);
  assert.equal(subscriber.status, "active");
  assert.deepEqual(
    [subscriber.pending, subscriber.pendingSince, subscriber.tokenHash, subscriber.token],
    [{}, null, null, null],
  );
});

test("a scheduled purge changes at most ten records, and later runs get through the rest", async () => {
  const s = await site({ options: { signupsPerHour: 1000 } });
  for (let n = 0; n < 230; n++) await s.signup({ email: `reader${n}@example.org` });
  s.clock.now += 7 * DAY;
  await s.purge();
  assert.equal((await s.subscribers.count()), 220);
  for (let run = 0; run < 22; run++) await s.purge();
  assert.equal(await s.count(), 0);
});

test("nothing is stored or sent while signup is not configured", async () => {
  const two = [createFakeTransport(), createFakeTransport({ id: "other" })];
  for (const setup of [
    { settings: {} },
    { transports: [] },
    { siteUrl: "" },
    { transports: two },
    { settings: { fromAddress: "news@example.com", transport: "gone" } },
  ]) {
    const s = await site(setup);
    assert.equal((await s.signup({ email: EMAIL })).error.code, "UNAVAILABLE", JSON.stringify(setup));
    assert.equal(await s.count(), 0);
  }
});

test("an async settings check is awaited: a rejection stops the signup, success lets it through", async () => {
  let valid = false;
  const fake = createFakeTransport({
    async checkSettings() {
      if (!valid) throw Object.assign(new Error("bad key made-up-value"), { name: "ExampleSettingsInvalid" });
    },
  });
  const s = await site({ transports: [fake], options: { signupsPerHour: 1 } });
  assert.equal((await s.signup({ email: EMAIL })).error.code, "UNAVAILABLE");
  assert.equal(await s.dump(), "[]");
  assert.equal(fake.sent.length, 0);
  assert.ok(s.logs.some((line) => line.includes("check the email transport's settings") && line.includes("ExampleSettingsInvalid")));
  assert.ok(!s.logs.join().includes("made-up-value"));

  valid = true;
  assert.deepEqual((await s.signup({ email: EMAIL })).data, { ok: true });
  assert.equal(fake.sent.length, 1);
});

test("the admin chooses the transport, which gets its own settings with secrets decrypted", async () => {
  const first = createFakeTransport();
  const second = createFakeTransport({
    id: "second",
    name: "Second",
    allowedHosts: ["api.example.com"],
    settings: { key: { type: "secret", label: "Key" } },
  });
  const s = await site({
    transports: [first, second],
    settings: { ...SENDER, fromName: "News", transport: "second", second_key: "made-up-value" },
  });
  assert.deepEqual(s.plugin.capabilities, ["content:read", "media:write", "media:bytes:read", "network:request", "media:read"]);
  assert.deepEqual(s.plugin.allowedHosts, ["api.example.com", ...THUMBNAIL_HOSTS]);
  assert.equal(s.plugin.admin.settingsSchema.second_key.type, "secret");
  assert.deepEqual(s.plugin.admin.settingsSchema.transport.options.map((o) => o.value), ["fake", "second"]);
  await s.signup({ email: EMAIL });
  assert.equal(first.sent.length, 0);
  assert.deepEqual(second.sent[0].settings, { key: "made-up-value" });
  assert.deepEqual(second.sent[0].message.from, { email: "news@example.com", name: "News" });
});

test("failed sends count towards the limits, keep the link, and can be retried after a minute", async () => {
  let failing = true;
  const messages = [];
  const transport = createFakeTransport({
    async send(message) {
      messages.push(message);
      if (failing) throw new Error("rejected");
      return {};
    },
  });
  const s = await site({ transports: [transport] });
  const failed = await s.signup({ email: EMAIL });
  assert.equal(failed.error.code, "SEND_FAILED");
  assert.equal(failed.status, 502);
  assert.equal((await s.signup({ email: EMAIL })).error.code, "SEND_FAILED", "not a false \"check your email\"");
  assert.equal(messages.length, 1, "not again within the minute");
  s.clock.now += MINUTE;
  await s.signup({ email: EMAIL });
  s.clock.now += MINUTE;
  await s.signup({ email: EMAIL });
  s.clock.now += MINUTE;
  failing = false;
  assert.equal((await s.signup({ email: EMAIL })).error.code, "SEND_FAILED", "the cap is used up and nothing arrived");
  assert.equal(
    await s.signupForm([["email", EMAIL], ["newsletter", "weekly"]]),
    "/newsletter?result=unavailable",
  );
  assert.equal(messages.length, 3, "three a day, failed or not");
  const tokens = messages.map((m) => m.text.match(/token=([\w-]+)/)[1]);
  assert.equal(new Set(tokens).size, 1);
  assert.equal(await s.confirm(tokens[0]), CONFIRMED, "the message may have arrived, so its link works");
});

test("a transport that does not answer is given up on", async () => {
  let signal;
  const transport = createFakeTransport({
    send: (_message, context) => {
      signal = context.signal;
      return new Promise(() => {});
    },
  });
  const s = await site({ transports: [transport], sendTimeoutMs: 20 });
  assert.equal((await s.signup({ email: EMAIL })).error.code, "SEND_FAILED");
  assert.ok(signal.aborted);
  assert.equal((await s.all())[0].sendFailed, true);
});

test("logs carry no address or link from a transport error", async () => {
  const transport = createFakeTransport({
    async send(message) {
      throw new Error(`bounced ${message.to.toUpperCase()} ${encodeURIComponent(message.to)} ${message.text}`);
    },
  });
  const s = await site({ transports: [transport] });
  await s.signup({ email: EMAIL });
  assert.ok(s.logs.some((line) => line.includes("newsletter email failed")));
  assert.doesNotMatch(s.logs.join("\n"), /reader|token=/i);
});

test("plain HTML forms are redirected to the site's page", async () => {
  const s = await site({ options: { pagePath: "/news/letter" } });
  const to = (result) => `/news/letter?result=${result}`;
  assert.equal(await s.signupForm([["email", EMAIL], ["newsletter", "weekly"], ["newsletter", "extra"]]), to("check-email"));
  assert.match(s.fake.sent[0].message.text, /Weekly round-up, Extra/);
  assert.ok(s.fake.sent[0].message.text.includes(`${SITE}/news/letter?token=`));
  assert.equal((await s.all())[0].pending.weekly.source, "form");
  assert.equal(await s.signupForm([["email", "nope"]]), to("invalid-signup"));
  assert.equal(await s.signupForm([["email", EMAIL]]), to("invalid-signup"), "no newsletter ticked");
});

test("an unexpected error still sends a form user to the page", async () => {
  const s = await site({ breakSettings: true });
  assert.equal(await s.signupForm([["email", EMAIL], ["newsletter", "weekly"]]), "/newsletter?result=unavailable");
});

test("the only public routes are for signup, confirming, unsubscribing, email reports, the signup notice and the privacy text", async () => {
  const { plugin } = await site();
  assert.deepEqual(Object.keys(plugin.routes).sort(), ["admin", "confirm", "email-events", "mcp-prepare", "mcp-preview", "mcp-test-send", "privacy-policy", "signup", "signup-form", "signup-notice", "token-status", "unsubscribe", "unsubscribe-info"]);
  const { admin, "mcp-prepare": prepare, "mcp-preview": preview, "mcp-test-send": testSend, ...open } = plugin.routes;
  // The admin pages' route and those behind the MCP tools: plugins:manage, never public.
  for (const route of [admin, prepare, preview, testSend]) {
    assert.notEqual(route.public, true);
    assert.equal(route.permission, "plugins:manage");
    assert.deepEqual(route.methods, ["POST"]);
  }
  for (const [name, route] of Object.entries(open)) {
    assert.equal(route.public, true);
    // Opening an unsubscribe address only redirects to the page; the privacy text is only read.
    const methods = { unsubscribe: ["GET", "POST"], "privacy-policy": ["GET"], "signup-notice": ["GET"] };
    assert.deepEqual(route.methods, methods[name] ?? ["POST"]);
  }
});

test("the confirmation page asks for a button press and never reflects its input", async () => {
  const page = (query) => GET({ url: new URL(`${SITE}/newsletter${query}`) });
  const token = "a".repeat(43);
  const response = await page(`?token=${token}`);
  const html = await response.text();
  assert.ok(html.includes(`method="post" action="/_emdash/api/plugins/${PLUGIN_ID}/confirm"`));
  assert.ok(html.includes(`value="${token}"`));
  assert.equal(response.headers.get("cache-control"), "no-store");
  assert.equal(response.headers.get("referrer-policy"), "same-origin");
  assert.match(response.headers.get("content-security-policy"), /frame-ancestors 'none'/);
  assert.equal((await page("?result=confirmed")).status, 200);
  assert.equal((await page("?result=already-confirmed")).status, 200);
  for (const query of ["?token=<script>", "?result=<script>", "?result=toString", ""]) {
    const bad = await page(query);
    assert.equal(bad.status, 404, query);
    assert.doesNotMatch(await bad.text(), /script|toString/);
  }
});

test("the descriptor, plugin and Astro integration agree", () => {
  const descriptor = newsletter({ entrypoint: "/src/newsletter.ts", resendMinutes: 5 });
  assert.equal(descriptor.entrypoint, "/src/newsletter.ts");
  assert.equal(newsletter({ entrypoint: "C:\\site\\src\\newsletter.ts" }).entrypoint, "C:/site/src/newsletter.ts");
  assert.deepEqual(descriptor.options, { resendMinutes: 5 });
  assert.equal(newsletter().entrypoint, "@cultpodcasts/emdash-newsletter");
  assert.equal(createNewsletterPlugin().version, descriptor.version);
  assert.doesNotThrow(() => newsletter({ pagePath: undefined, newsletters: undefined }));
  assert.throws(() => newsletter({ newsletters: [] }), /at least one/);
  assert.throws(() => newsletter({ pagePath: "//evil.example" }), /pagePath/);
  assert.throws(() => newsletter({ privacyUrl: "javascript:alert(1)" }), /privacyUrl/);
  assert.throws(() => newsletter({ confirmHours: 169 }), /168/);
  assert.throws(() => createNewsletterPlugin({}, { transports: [createFakeTransport(), createFakeTransport()] }), /unique/);
});

test("newsletterPages injects a route Astro can resolve", () => {
  const routes = [];
  newsletterPages().hooks["astro:config:setup"]({ injectRoute: (route) => routes.push(route) });
  // Not the package specifier: "astro build" keeps that as the id of an installed package and
  // then throws "Invalid URL" on new URL("file://" + id).
  const page = fileURLToPath(import.meta.resolve("@cultpodcasts/emdash-newsletter/page"));
  assert.deepEqual(routes, [{ pattern: "/newsletter", entrypoint: page, prerender: false }]);
});

test("the plugin version matches the package", async () => {
  const { default: manifest } = await import("../packages/core/package.json", { with: { type: "json" } });
  assert.equal(VERSION, manifest.version);
});

test("sends through Amazon SES with the settings saved in the admin, the key encrypted", async () => {
  const calls = [];
  let status = 200;
  const s = await site({
    transports: [sesTransport()],
    settings: {
      ...SENDER,
      ses_region: "eu-west-2",
      ses_accessKeyId: "AKIAEXAMPLE",
      ses_secretAccessKey: "not-a-real-secret-key",
    },
    // Stands in for EmDash's HTTP access, which would look the host up.
    http: {
      fetch: async (url, init) => {
        calls.push({ url, init });
        return status === 200
          ? Response.json({ MessageId: "abc" })
          : Response.json(
              { message: `Email address is not verified. The following identities failed the check: ${EMAIL}` },
              { status, headers: { "x-amzn-errortype": "MessageRejected" } },
            );
      },
    },
  });
  assert.deepEqual(s.plugin.allowedHosts, [...sesTransport().allowedHosts, ...THUMBNAIL_HOSTS]);
  const stored = await s.db.selectFrom("options").selectAll().execute();
  assert.ok(JSON.stringify(stored).includes("AKIAEXAMPLE"), "the settings are in this table");
  assert.ok(!JSON.stringify(stored).includes("not-a-real-secret-key"));

  await s.signup({ email: EMAIL });
  assert.equal(calls[0].url, "https://email.eu-west-2.amazonaws.com/v2/email/outbound-emails");
  assert.match(calls[0].init.headers.authorization, /Credential=AKIAEXAMPLE\/\d{8}\/eu-west-2\/ses\/aws4_request/);
  assert.deepEqual(JSON.parse(calls[0].init.body).Destination, { ToAddresses: [EMAIL] });

  status = 400;
  s.clock.now += DAY;
  assert.equal((await s.signup({ email: EMAIL })).error.code, "SEND_FAILED");
  assert.ok(s.logs.some((line) => line.includes("SesRecipientNotVerified")));
  assert.ok(!s.logs.join().includes(EMAIL));
});

test("SES settings that are missing or malformed store and count nothing; fixing them is enough", async () => {
  const calls = [];
  const s = await site({
    transports: [sesTransport()],
    options: { emailsPerAddressPerDay: 1, signupsPerHour: 1 },
    settings: { ...SENDER, ses_region: "eu-west-2", ses_accessKeyId: "AKIAEXAMPLE" },
    http: {
      fetch: async (url) => {
        calls.push(url);
        return Response.json({ MessageId: "abc" });
      },
    },
  });
  for (let n = 0; n < 4; n++) assert.equal((await s.signup({ email: EMAIL })).error.code, "UNAVAILABLE");
  assert.equal(await s.signupForm([["email", EMAIL], ["newsletter", "weekly"]]), "/newsletter?result=unavailable");
  assert.equal(await s.dump(), "[]");
  assert.equal(calls.length, 0);
  assert.ok(s.logs.some((line) => line.includes("SesSettingsInvalid (secret access key)")));

  const access = createSettingsAccess(new OptionsRepository(s.db), PLUGIN_ID, s.plugin.admin.settingsSchema);
  await access.set("ses_secretAccessKey", "not-a-real-secret-key");
  assert.deepEqual((await s.signup({ email: EMAIL })).data, { ok: true });
  assert.equal(calls.length, 1);
});

/** Confirms a subscription and has the "already subscribed" email sent, which carries the links. */
async function subscriberWithLinks(s, newsletters = ["weekly"]) {
  await s.signup({ email: EMAIL, newsletters: ["weekly", "extra"] });
  await s.confirm(s.token());
  s.clock.now += HOUR;
  await s.signup({ email: EMAIL, newsletters });
  const { message } = s.fake.sent.at(-1);
  const tokens = [...message.text.matchAll(/\?unsubscribe=([A-Za-z0-9_.-]+)/g)].map((match) => match[1]);
  return { message, tokens };
}

const unsubscribePage = async (s, token) => {
  const response = await GET({ url: new URL(`${SITE}/newsletter?unsubscribe=${token}`), locals: localsFor(s) });
  return { status: response.status, html: await response.text() };
};

test("email to a subscriber carries unsubscribe links and one-click headers", async () => {
  const s = await site();
  const { message, tokens } = await subscriberWithLinks(s);
  assert.equal(tokens.length, 2, "one newsletter and all");
  assert.match(message.text, /Unsubscribe from Weekly round-up: https:/);
  assert.match(message.text, /Unsubscribe from all newsletters: https:/);
  assert.ok(message.html.includes(`href="${SITE}/newsletter?unsubscribe=${tokens[0]}"`));
  assert.deepEqual(message.headers, {
    "List-Unsubscribe": `<${SITE}/_emdash/api/plugins/${PLUGIN_ID}/unsubscribe?token=${tokens[0]}>`,
    "List-Unsubscribe-Post": "List-Unsubscribe=One-Click",
  });
  assert.ok(!tokens.join().includes("reader"));
  assert.equal(s.fake.sent[0].message.headers, undefined, "nothing to unsubscribe from before confirming");

  s.clock.now += HOUR;
  await s.signup({ email: EMAIL, newsletters: ["weekly", "extra"] });
  const both = s.fake.sent.at(-1).message;
  assert.equal(both.headers, undefined, "one button cannot say which");
  assert.equal(both.text.match(/\?unsubscribe=/g).length, 3);
});

test("a site without https sends no one-click headers", async () => {
  const s = await site({ siteUrl: "http://localhost:4321" });
  const { message, tokens } = await subscriberWithLinks(s);
  assert.equal(tokens.length, 2);
  assert.equal(message.headers, undefined);
});

test("the unsubscribe page changes nothing until a button is pressed", async () => {
  const s = await site();
  const { tokens } = await subscriberWithLinks(s);
  const before = await s.dump();
  const page = await unsubscribePage(s, tokens[0]);
  assert.equal(page.status, 200);
  assert.ok(page.html.includes(`unsubscribe?token=${tokens[0]}&amp;from=page"><button type="submit">Unsubscribe from Weekly round-up<`));
  // Only what the chosen link names (cultpodcasts/freedomtimes#325).
  assert.equal(page.html.match(/<button/g).length, 1);
  assert.ok(!page.html.includes("all newsletters") && !page.html.includes("all=1"));
  const all = await unsubscribePage(s, tokens[1]);
  assert.equal(all.html.match(/<button/g).length, 1);
  assert.ok(all.html.includes(`unsubscribe?token=${tokens[1]}&amp;from=page"><button type="submit">Unsubscribe from all newsletters<`));
  // A mail scanner opening the List-Unsubscribe address is sent to the same page.
  assert.deepEqual(await s.unsubscribeRoute(`token=${tokens[0]}`, "GET"), {
    status: 303,
    location: `/newsletter?unsubscribe=${tokens[0]}`,
  });
  assert.equal(await s.dump(), before);
});

test("the buttons unsubscribe from one newsletter, then all", async () => {
  const s = await site();
  const { tokens } = await subscriberWithLinks(s);
  assert.deepEqual(await s.unsubscribeRoute(`token=${tokens[0]}&from=page`), {
    status: 303,
    location: "/newsletter?result=unsubscribed&newsletter=weekly",
  });
  assert.deepEqual(Object.keys((await s.find(EMAIL)).subscriptions), ["extra"]);

  const [{ id }] = (await s.subscribers.query({ limit: 1 })).items;
  assert.deepEqual(await s.unsubscribeRoute(`token=${tokens[0]}&from=page&all=1`), {
    status: 303,
    location: "/newsletter?result=unsubscribed-all",
  });
  const kept = (await s.subscribers.query({ limit: 10 })).items;
  assert.equal(kept.length, 1);
  assert.equal(kept[0].id, id, "the keyed hash of the address");
  assert.deepEqual(Object.keys(kept[0].data).sort(), ["keyId", "status"]);

  const sent = s.fake.sent.length;
  s.clock.now += DAY;
  assert.deepEqual((await s.signup({ email: EMAIL })).data, { ok: true }, "answered like any other signup");
  assert.equal(s.fake.sent.length, sent + 1, "a confirmation link, as for a new address");
  assert.equal((await s.all())[0].status, "unsubscribed", "until it is confirmed");
  assert.equal(await s.confirm(s.token()), "/newsletter?result=confirmed");
  assert.equal((await s.all())[0].status, "active");
});

test("one-click unsubscribes without a redirect, and needs no transport or sender", async () => {
  const s = await site();
  const { tokens } = await subscriberWithLinks(s);
  // Everything a signup needs: none of it may stop someone leaving.
  for (const key of ["fromAddress", "postalAddress", "contactDetails"]) await s.access.set(key, "");
  for (let n = 0; n < 2; n++) {
    assert.deepEqual(await s.unsubscribeRoute(`token=${tokens[0]}`), { status: 200, location: null });
  }
  assert.deepEqual(Object.keys((await s.find(EMAIL)).subscriptions), ["extra"]);
});

test("an altered or unsigned link does nothing", async () => {
  const s = await site();
  const { tokens } = await subscriberWithLinks(s);
  const [version, id, scope, signature] = tokens[0].split(".");
  const before = await s.dump();
  for (const token of [
    "",
    "nonsense",
    `${version}.${id}.${scope}.${"A".repeat(43)}`,
    `${version}.${id}.extra.${signature}`,
    `${version}.${id}._all.${signature}`,
    `${version}.${"0".repeat(64)}.${scope}.${signature}`,
  ]) {
    assert.equal((await s.unsubscribeRoute(`token=${token}`)).status, 400, token);
    assert.equal((await s.unsubscribeRoute(`token=${token}&from=page&all=1`)).location, "/newsletter?result=invalid-unsubscribe");
    const page = await unsubscribePage(s, token);
    assert.equal(page.status, 404, token);
    assert.doesNotMatch(page.html, /<form/);
  }
  assert.equal(await s.dump(), before);
});

test("links survive an added key, and without the key nothing is claimed to be done", async (t) => {
  restoreKeyAfter(t);
  const s = await site();
  const { tokens } = await subscriberWithLinks(s);
  const oldKey = process.env.EMDASH_ENCRYPTION_KEY;
  delete process.env.EMDASH_ENCRYPTION_KEY;
  assert.equal((await s.unsubscribeRoute(`token=${tokens[0]}`)).status, 503);
  assert.equal((await s.unsubscribeRoute(`token=${tokens[0]}&from=page`)).location, "/newsletter?result=unsubscribe-failed");
  process.env.EMDASH_ENCRYPTION_KEY = `${newKey()},${oldKey}`;
  assert.equal((await s.unsubscribeRoute(`token=${tokens[1]}`)).status, 200);
  assert.equal((await s.all())[0].status, "unsubscribed");
});

test("the form answers a new, an unsubscribed and a bounced address alike", async () => {
  const s = await site();
  const vaults = await openVaults();
  const held = builtinSubscribers(s.subscribers, resolveOptions(), { now: () => s.clock.now, vaults });
  await held.suppress("left@example.org", "unsubscribe");
  await held.suppress("bounced@example.org", "bounce");
  const answers = [];
  for (const email of ["new@example.org", "left@example.org", "bounced@example.org"]) {
    const { success, data } = await s.signup({ email });
    answers.push({ success, data });
  }
  assert.deepEqual(answers, Array(3).fill(answers[0]));
  assert.deepEqual(s.fake.sent.map(({ message }) => message.to), ["new@example.org", "left@example.org"]);
  assert.equal(await s.confirm(s.token()), "/newsletter?result=confirmed");
});

test("a recipient the email service suppresses is answered as if the email had gone", async () => {
  const fake = createFakeTransport({
    async send() {
      throw Object.assign(new Error("suppressed"), { name: "PostmarkInactiveRecipient", suppressedRecipient: true });
    },
  });
  const s = await site({ transports: [fake] });
  for (let n = 0; n < 2; n++) assert.equal((await s.signup({ email: "reader@example.org" })).success, true);
  assert.equal((await s.all())[0].unsent, undefined, "recorded as sent, so it is not tried again as if lost");
  assert.ok(s.logs.some((line) => line.startsWith("warn") && line.includes("suppresses the recipient")));
  assert.ok(!s.logs.join("\n").includes("reader@example.org"));
});

// Who is asking for consent (CASL, SOR/2012-36 sections 2 and 4; cultpodcasts/freedomtimes#321).
const SENT_BY = "Sent by Example News, 1 Example Street. Contact: hello@example.com";
const CAN_WITHDRAW = /You can withdraw your consent at any time/;

test("CASL: the signup form is given the sender's name, address, contact and the right to withdraw", async () => {
  const s = await site({ settings: SENDER });
  const locals = {
    emdash: {
      handlePublicPluginApiRoute: async (id, method, path) =>
        id === PLUGIN_ID && method === "GET" && path === "/signup-notice" ? s.get("signup-notice", "") : { success: false },
    },
  };
  const notice = await newsletterSignupNotice(locals, new URL(SITE));
  assert.deepEqual(notice.sender, { name: "Example News", postalAddress: "1 Example Street", contact: "hello@example.com" });
  assert.equal(notice.text[0], SENT_BY);
  assert.match(notice.text[1], CAN_WITHDRAW);

  await s.access.set("fromName", "Example Media Ltd");
  await s.access.set("contactDetails", " https://news.example.com/contact ");
  const [line] = (await newsletterSignupNotice(locals, new URL(SITE))).text;
  assert.equal(line, "Sent by Example Media Ltd, 1 Example Street. Contact: https://news.example.com/contact");
  assert.equal(await newsletterSignupNotice(undefined, new URL(SITE)), null);
});

test("CASL: the confirmation and already-subscribed emails carry the same details, in text and HTML", async () => {
  const s = await site({ settings: { ...SENDER, postalAddress: "1 <Example> Street" } });
  await s.signup({ email: EMAIL });
  await s.confirm(s.token());
  s.clock.now += HOUR;
  await s.signup({ email: EMAIL });
  assert.equal(s.fake.sent.length, 2);
  for (const { message } of s.fake.sent) {
    assert.ok(message.text.includes("Sent by Example News, 1 <Example> Street. Contact: hello@example.com"), message.text);
    assert.match(message.text, CAN_WITHDRAW);
    assert.ok(message.html.includes("1 &lt;Example&gt; Street. Contact: hello@example.com"), message.html);
    assert.match(message.html, CAN_WITHDRAW);
  }
});

test("CASL: without a postal address or a contact, there is no notice and nobody is signed up", async () => {
  for (const [key, value, missing] of [
    ["postalAddress", "", "postal address"],
    ["postalAddress", "   ", "postal address"],
    ["contactDetails", "", "contact email or web address"],
    ["contactDetails", "ask at the desk", "contact email or web address"],
    ["contactDetails", "javascript:alert(1)", "contact email or web address"],
  ]) {
    const s = await site({ settings: { ...SENDER, [key]: value } });
    assert.equal((await s.get("signup-notice", "")).error.code, "UNAVAILABLE", value);
    assert.equal((await s.signup({ email: EMAIL })).error.code, "UNAVAILABLE", value);
    assert.equal(await s.signupForm([["email", EMAIL], ["newsletter", "weekly"]]), "/newsletter?result=unavailable");
    assert.equal(s.fake.sent.length, 0);
    assert.equal(await s.dump(), "[]");
    assert.ok(s.logs.some((line) => line.includes(`missing: ${missing}`)), s.logs.join("\n"));
  }
});

test("CASL switched off: signup needs no address or contact, and nothing CASL-only is said", async () => {
  const s = await site({ settings: { fromAddress: "news@example.com", casl: false } });
  assert.deepEqual((await s.get("signup-notice", "")).data, {
    sender: { name: "Example News", postalAddress: "", contact: "" },
    text: [],
  });
  await s.signup({ email: EMAIL });
  await s.confirm(s.token());
  s.clock.now += HOUR;
  await s.signup({ email: EMAIL });
  assert.equal(s.fake.sent.length, 2);
  for (const { message } of s.fake.sent) {
    for (const part of [message.text, message.html]) assert.doesNotMatch(part, /Sent by|withdraw your consent/);
  }
  // Set but not asked for: still left out.
  await s.access.set("postalAddress", "1 Example Street");
  await s.access.set("contactDetails", "hello@example.com");
  assert.deepEqual((await s.get("signup-notice", "")).data.text, []);
  assert.deepEqual((await s.get("signup-notice", "")).data.sender, { name: "Example News", postalAddress: "", contact: "" });
});

test("CASL is on until it is switched off, and its setting says what off means", async () => {
  const s = await site({ settings: { fromAddress: "news@example.com" } });
  const field = s.plugin.admin.settingsSchema.casl;
  assert.deepEqual([field.type, field.default], ["boolean", true]);
  assert.match(field.description, /does not meet CASL for Canadian recipients/);
  assert.equal((await s.signup({ email: EMAIL })).error.code, "UNAVAILABLE");
  await s.access.set("casl", true);
  assert.equal((await s.signup({ email: EMAIL })).error.code, "UNAVAILABLE");
  await s.access.set("casl", false);
  assert.deepEqual((await s.signup({ email: EMAIL })).data, { ok: true });
});

test("CAN-SPAM is on until it is switched off, its setting says what off means, and signup is not changed by it", async () => {
  const s = await site({ settings: { ...SENDER, canSpam: false, postalAddress: "" } });
  const field = s.plugin.admin.settingsSchema.canSpam;
  assert.deepEqual([field.type, field.default], ["boolean", true]);
  assert.match(field.description, /does not meet CAN-SPAM for US recipients/);
  // CASL, still on, needs the address.
  assert.equal((await s.signup({ email: EMAIL })).error.code, "UNAVAILABLE");
});
