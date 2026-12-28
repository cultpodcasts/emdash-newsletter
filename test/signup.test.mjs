// Runs the plugin's routes through EmDash's PluginManager. The database is an in-memory one that
// needs no server; the plugin itself only uses EmDash's storage API. The manager skips body parsing
// and CSRF (EmDash's HTTP layer), so routes are given already-parsed input.
import assert from "node:assert/strict";
import { test } from "node:test";
import { createNewsletterPlugin, newsletter, PLUGIN_ID, VERSION } from "@cultpodcasts/emdash-newsletter";
import { newsletterPages } from "@cultpodcasts/emdash-newsletter/astro";
import { GET } from "@cultpodcasts/emdash-newsletter/page";
import { createFakeProvider } from "@cultpodcasts/emdash-newsletter/testing";
import { PluginManager } from "emdash";
import { runMigrations } from "emdash/db";
import { createDialect } from "emdash/db/sqlite";
import { createSettingsAccess, OptionsRepository, PluginStorageRepository } from "emdash/internal/plugins/host";
import { Kysely } from "kysely";

const SITE = "https://news.example.com";
const MINUTE = 60_000;
const HOUR = 60 * MINUTE;
const DAY = 24 * HOUR;
const TYPES = [
  { id: "weekly", name: "Weekly round-up" },
  { id: "extra", name: "Extra" },
];

async function site({ options, settings = { fromAddress: "news@example.com" }, providers, siteUrl = SITE } = {}) {
  const fake = createFakeProvider();
  const clock = { now: Date.parse("2030-01-01T00:00:00Z") };
  const db = new Kysely({ dialect: createDialect({ url: ":memory:" }) });
  await runMigrations(db);
  const plugin = createNewsletterPlugin(
    { newsletters: TYPES, ...options },
    { providers: providers ?? [fake], now: () => clock.now },
  );
  // PluginManager has no site URL or name; the EmDash runtime does. Supply them here.
  for (const route of Object.values(plugin.routes)) {
    const handler = route.handler;
    route.handler = (ctx) =>
      handler({ ...ctx, site: { ...ctx.site, name: "Example News", url: siteUrl }, url: (path) => siteUrl + path });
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
  const all = async () => (await subscribers.query({ limit: 100 })).items.map((item) => item.data);
  const form = (fields) => ({ entries: fields.map(([name, value]) => ({ name, kind: "text", value })) });
  return {
    fake,
    clock,
    db,
    plugin,
    invoke,
    all,
    signup: (body, ip) => invoke("signup", body, ip),
    signupForm: async (fields, ip) => location(await invoke("signup-form", form(fields), ip)),
    confirm: async (token) => location(await invoke("confirm", form([["token", token]]))),
    token: (index = -1) => fake.sent.at(index).message.text.match(/\?token=([A-Za-z0-9_-]+)/)[1],
  };
}

function location(result) {
  assert.equal(result.data.status, 303);
  return new Headers(result.data.headers).get("location");
}

test("signup stores a pending subscriber and emails a link; confirming subscribes", async () => {
  const s = await site();
  const result = await s.signup({ email: "  Reader@Example.org " });
  assert.deepEqual(result.data, { ok: true });
  assert.equal(s.fake.sent.length, 1);
  const { message } = s.fake.sent[0];
  assert.equal(message.to, "reader@example.org");
  assert.deepEqual(message.from, { email: "news@example.com" });
  assert.match(message.text, /Weekly round-up/);
  assert.ok(message.text.includes(`${SITE}/newsletter?token=`));
  assert.ok(message.html.includes(`href="${SITE}/newsletter?token=`));

  const token = s.token();
  let [subscriber] = await s.all();
  assert.equal(subscriber.status, "pending");
  assert.deepEqual(subscriber.subscriptions, {});
  assert.ok(!JSON.stringify(subscriber).includes(token), "the token is stored hashed");

  assert.equal(await s.confirm(token), "/newsletter?result=confirmed");
  [subscriber] = await s.all();
  assert.equal(subscriber.status, "active");
  assert.deepEqual(Object.keys(subscriber.subscriptions), ["weekly"]);
  assert.equal(subscriber.tokenHash, null);
  assert.equal(await s.confirm(token), "/newsletter?result=invalid-link", "a token works once");
});

test("bad and expired tokens confirm nothing", async () => {
  const s = await site();
  await s.signup({ email: "reader@example.org" });
  for (const token of ["", "nonsense", "A".repeat(43)]) {
    assert.equal(await s.confirm(token), "/newsletter?result=invalid-link");
  }
  s.clock.now += 48 * HOUR;
  assert.equal(await s.confirm(s.token()), "/newsletter?result=invalid-link");
  assert.equal((await s.all())[0].status, "pending");
});

test("the answer does not reveal whether an address is known", async () => {
  const s = await site();
  const fresh = await s.signup({ email: "reader@example.org" });
  s.clock.now += HOUR;
  const pending = await s.signup({ email: "reader@example.org" });
  await s.confirm(s.token());
  s.clock.now += HOUR;
  const subscribed = await s.signup({ email: "reader@example.org" });
  const tooSoon = await s.signup({ email: "reader@example.org" });
  assert.deepEqual([pending, subscribed, tooSoon], [fresh, fresh, fresh]);
  assert.equal(s.fake.sent.length, 3);
  assert.match(s.fake.sent[2].message.text, /already subscribed/);
  assert.doesNotMatch(s.fake.sent[2].message.text, /token=/);
});

test("one address gets one email per cooldown and three a day; a new link replaces the old", async () => {
  const s = await site();
  const again = () => s.signup({ email: "reader@example.org" });
  await again();
  await again();
  assert.equal(s.fake.sent.length, 1);
  s.clock.now += 10 * MINUTE;
  await again();
  assert.equal(s.fake.sent.length, 2);
  assert.equal(await s.confirm(s.token(0)), "/newsletter?result=invalid-link");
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
  await Promise.all([1, 2, 3].map(() => s.signup({ email: "reader@example.org" })));
  assert.equal(s.fake.sent.length, 1);
  assert.equal((await s.all()).length, 1);
});

test("subscriptions are per newsletter", async () => {
  const s = await site();
  await s.signup({ email: "reader@example.org" });
  s.clock.now += HOUR;
  await s.signup({ email: "reader@example.org", newsletters: ["extra"] });
  assert.match(s.fake.sent[1].message.text, /Weekly round-up, Extra/, "the new link covers both, and says so");
  await s.confirm(s.token());
  assert.deepEqual(Object.keys((await s.all())[0].subscriptions).sort(), ["extra", "weekly"]);

  await s.signup({ email: "second@example.org", newsletters: ["extra"] });
  await s.confirm(s.token());
  const second = (await s.all()).find((r) => r.email === "second@example.org");
  assert.deepEqual(Object.keys(second.subscriptions), ["extra"]);
});

test("invalid addresses and unknown newsletters are refused", async () => {
  const s = await site();
  for (const email of [undefined, "", "reader", "reader@localhost", "a@b.example\r\nBcc: x@y.example", "a b@example.org"]) {
    assert.equal((await s.signup({ email })).error.code, "INVALID_EMAIL", String(email));
  }
  assert.equal((await s.signup({ email: "reader@example.org", newsletters: ["nope"] })).error.code, "INVALID_NEWSLETTER");
  assert.equal((await s.signup({ email: "reader@example.org", newsletters: "weekly" })).error.code, "INVALID_NEWSLETTER");
  assert.equal(s.fake.sent.length, 0);
  assert.deepEqual(await s.all(), []);
});

test("a filled honeypot field looks like success and does nothing", async () => {
  const s = await site();
  assert.deepEqual((await s.signup({ email: "reader@example.org", website: "spam" })).data, { ok: true });
  assert.equal(s.fake.sent.length, 0);
  assert.deepEqual(await s.all(), []);
});

test("signups are limited per client and overall, and limits reset after an hour", async () => {
  const s = await site({ options: { signupsPerIpPerHour: 2, signupsPerHour: 3 } });
  let n = 0;
  const from = async (ip) => (await s.signup({ email: `reader${++n}@example.org` }, ip)).error?.code ?? "ok";
  assert.equal(await from("2001:db8:1:2::1"), "ok");
  assert.equal(await from("2001:db8:1:2::2"), "ok");
  assert.equal(await from("2001:0db8:0001:0002:ffff::3"), "RATE_LIMITED", "one /64 is one client");
  assert.equal(await from("198.51.100.1"), "ok", "a refused client does not use up the overall limit");
  assert.equal(await from("198.51.100.2"), "RATE_LIMITED");
  assert.equal(await from(null), "RATE_LIMITED", "no IP still meets the overall limit");
  s.clock.now += HOUR;
  assert.equal(await from("2001:db8:1:2::1"), "ok");
});

test("unconfirmed addresses are deleted after their link expires", async () => {
  const s = await site();
  await s.signup({ email: "never@example.org" });
  await s.signup({ email: "kept@example.org" });
  await s.confirm(s.token());
  s.clock.now += 49 * HOUR;
  await s.signup({ email: "later@example.org" });
  assert.deepEqual((await s.all()).map((r) => r.email).sort(), ["kept@example.org", "later@example.org"]);
});

test("nothing is stored or sent while signup is not configured", async () => {
  const two = [createFakeProvider(), createFakeProvider({ id: "other" })];
  for (const setup of [
    { settings: {} },
    { providers: [] },
    { siteUrl: "" },
    { providers: two },
    { settings: { fromAddress: "news@example.com", provider: "gone" } },
  ]) {
    const s = await site(setup);
    assert.equal((await s.signup({ email: "reader@example.org" })).error.code, "UNAVAILABLE", JSON.stringify(setup));
    assert.deepEqual(await s.all(), []);
  }
});

test("the admin chooses the provider, which gets its own settings with secrets decrypted", async (t) => {
  // A throwaway key, made for this run.
  const previous = process.env.EMDASH_ENCRYPTION_KEY;
  process.env.EMDASH_ENCRYPTION_KEY = `emdash_enc_v1_${Buffer.from(crypto.getRandomValues(new Uint8Array(32))).toString("base64url")}`;
  t.after(() => {
    if (previous === undefined) delete process.env.EMDASH_ENCRYPTION_KEY;
    else process.env.EMDASH_ENCRYPTION_KEY = previous;
  });
  const first = createFakeProvider();
  const second = createFakeProvider({
    id: "second",
    name: "Second",
    allowedHosts: ["api.example.com"],
    settings: { key: { type: "secret", label: "Key" } },
  });
  const s = await site({
    providers: [first, second],
    settings: { fromAddress: "news@example.com", fromName: "News", provider: "second", second_key: "made-up-value" },
  });
  assert.deepEqual(s.plugin.capabilities, ["network:request"]);
  assert.deepEqual(s.plugin.allowedHosts, ["api.example.com"]);
  assert.equal(s.plugin.admin.settingsSchema.second_key.type, "secret");
  assert.deepEqual(s.plugin.admin.settingsSchema.provider.options.map((o) => o.value), ["fake", "second"]);
  await s.signup({ email: "reader@example.org" });
  assert.equal(first.sent.length, 0);
  assert.deepEqual(second.sent[0].settings, { key: "made-up-value" });
  assert.deepEqual(second.sent[0].message.from, { email: "news@example.com", name: "News" });
});

test("a failed send says so, and can be retried at once", async () => {
  const s = await site();
  s.fake.failing = true;
  const failed = await s.signup({ email: "reader@example.org" });
  assert.equal(failed.error.code, "SEND_FAILED");
  assert.equal(failed.status, 502);
  assert.deepEqual(await s.all(), [], "nothing is kept for an address that was never emailed");
  s.fake.failing = false;
  assert.deepEqual((await s.signup({ email: "reader@example.org" })).data, { ok: true });
  assert.equal(s.fake.sent.length, 1);

  // A failed resend leaves the link from the earlier email working.
  s.clock.now += HOUR;
  s.fake.failing = true;
  await s.signup({ email: "reader@example.org" });
  assert.equal(await s.confirm(s.token()), "/newsletter?result=confirmed");
});

test("plain HTML forms are redirected to the site's page", async () => {
  const s = await site({ options: { pagePath: "/news/letter" } });
  const to = (result) => `/news/letter?result=${result}`;
  assert.equal(await s.signupForm([["email", "reader@example.org"], ["newsletter", "weekly"], ["newsletter", "extra"]]), to("check-email"));
  assert.match(s.fake.sent[0].message.text, /Weekly round-up, Extra/);
  assert.ok(s.fake.sent[0].message.text.includes(`${SITE}/news/letter?token=`));
  assert.equal(await s.signupForm([["email", "nope"]]), to("invalid-signup"));
});

test("only the public signup and confirm routes exist, all POST only", async () => {
  const { plugin } = await site();
  assert.deepEqual(Object.keys(plugin.routes).sort(), ["confirm", "signup", "signup-form"]);
  for (const route of Object.values(plugin.routes)) {
    assert.equal(route.public, true);
    assert.deepEqual(route.methods, ["POST"]);
  }
});

test("the confirmation page asks for a button press and never reflects its input", async () => {
  const page = (query) => GET({ url: new URL(`${SITE}/newsletter${query}`) });
  const token = "a".repeat(43);
  const response = page(`?token=${token}`);
  const html = await response.text();
  assert.ok(html.includes(`method="post" action="/_emdash/api/plugins/${PLUGIN_ID}/confirm"`));
  assert.ok(html.includes(`value="${token}"`));
  assert.equal(response.headers.get("cache-control"), "no-store");
  assert.equal(response.headers.get("referrer-policy"), "same-origin");
  assert.equal(page("?result=confirmed").status, 200);
  for (const query of ["?token=<script>", "?result=<script>", "?result=toString", ""]) {
    const bad = page(query);
    assert.equal(bad.status, 404, query);
    assert.doesNotMatch(await bad.text(), /script|toString/);
  }
});

test("the descriptor, plugin and Astro integration agree", () => {
  const descriptor = newsletter({ entrypoint: "/src/newsletter.ts", resendMinutes: 5 });
  assert.equal(descriptor.entrypoint, "/src/newsletter.ts");
  assert.deepEqual(descriptor.options, { resendMinutes: 5 });
  assert.equal(newsletter().entrypoint, "@cultpodcasts/emdash-newsletter");
  assert.equal(createNewsletterPlugin().version, descriptor.version);
  assert.throws(() => newsletter({ newsletters: [] }), /at least one/);
  assert.throws(() => newsletter({ pagePath: "//evil.example" }), /pagePath/);
  assert.throws(() => createNewsletterPlugin({}, { providers: [createFakeProvider(), createFakeProvider()] }), /unique/);
  const routes = [];
  newsletterPages().hooks["astro:config:setup"]({ injectRoute: (route) => routes.push(route) });
  assert.deepEqual(routes, [{ pattern: "/newsletter", entrypoint: "@cultpodcasts/emdash-newsletter/page", prerender: false }]);
});

test("the plugin version matches the package", async () => {
  const { default: manifest } = await import("../packages/core/package.json", { with: { type: "json" } });
  assert.equal(VERSION, manifest.version);
});
