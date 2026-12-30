// The Subscribers admin page through EmDash's PluginManager. EmDash's HTTP layer, which asks for a
// signed-in admin (or an API token with the admin scope) and the CSRF header, is not part of
// PluginManager.
import assert from "node:assert/strict";
import { test } from "node:test";
import { createNewsletterPlugin, PLUGIN_ID } from "@cultpodcasts/emdash-newsletter";
import { createFakeTransport } from "@cultpodcasts/emdash-newsletter/testing";
import { validateBlocks } from "@emdash-cms/blocks/server";
import { PluginManager } from "emdash";
import { runMigrations } from "emdash/db";
import { createDialect } from "emdash/db/sqlite";
import { createSettingsAccess, OptionsRepository, PluginStorageRepository } from "emdash/internal/plugins/host";
import { Kysely } from "kysely";
import { builtinSubscribers } from "../packages/core/dist/builtin-subscribers.js";
import { resolveOptions } from "../packages/core/dist/options.js";
import { openVaults } from "../packages/core/dist/vault.js";

const SITE = "https://news.example.com";
const EMAIL = "reader@example.org";
const key = () => `emdash_enc_v1_${Buffer.from(crypto.getRandomValues(new Uint8Array(32))).toString("base64url")}`;
const KEY = key();
process.env.EMDASH_ENCRYPTION_KEY = KEY;
const ADMIN = { id: "admin-1", email: "admin@example.com", name: "Admin", role: 50, createdAt: new Date().toISOString() };

const options = {
  newsletters: [
    { id: "weekly", name: "Weekly round-up" },
    { id: "extra", name: "Extra" },
  ],
};

async function site() {
  const fake = createFakeTransport();
  const logs = [];
  const db = new Kysely({ dialect: createDialect({ url: ":memory:" }) });
  await runMigrations(db);
  const plugin = createNewsletterPlugin(options, { transports: [fake] });
  const record = (level) => (message, data) => logs.push(`${level} ${message} ${JSON.stringify(data)}`);
  for (const route of Object.values(plugin.routes)) {
    const handler = route.handler;
    route.handler = (ctx) =>
      handler({
        ...ctx,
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
  await access.set("fromAddress", "news@example.com");
  await access.set("postalAddress", "1 Example Street");
  await access.set("contactDetails", "hello@example.com");

  const store = new PluginStorageRepository(db, PLUGIN_ID, "subscribers", plugin.storage.subscribers.indexes);
  const invoke = async (route, body) => {
    const result = await manager.invokeRoute(PLUGIN_ID, route, {
      request: new Request(`${SITE}/_emdash/api/plugins/${PLUGIN_ID}/${route}`, {
        method: "POST",
        headers: { "x-emdash-request": "1" },
      }),
      user: ADMIN,
      body,
    });
    assert.ok(result.success, JSON.stringify(result.error));
    return result.data;
  };
  const admin = async (interaction) => {
    const data = await invoke("admin", { page: "/subscribers", ...interaction });
    const checked = validateBlocks(data.blocks);
    assert.ok(checked.valid, JSON.stringify(checked.errors));
    return data;
  };
  const provider = async () =>
    builtinSubscribers(store, resolveOptions(options), { now: Date.now, vaults: await openVaults() });
  const signup = async (email = EMAIL, newsletters = ["weekly"]) =>
    (await provider()).signup({ email, newsletters, source: "form" });
  return {
    plugin,
    logs,
    store,
    admin,
    provider,
    signup,
    subscribe: async (email = EMAIL, newsletters = ["weekly"]) =>
      (await provider()).confirm((await signup(email, newsletters)).token),
    load: () => admin({ type: "page_load" }),
    lookup: (address = EMAIL) => admin({ type: "form_submit", action_id: "lookup", values: { address } }),
    press: (action_id, value) => admin({ type: "block_action", action_id, value }),
    records: async () => (await store.query({ limit: 100 })).items,
  };
}

const find = (response, type) => response.blocks.find((block) => block.type === type);
const rows = (response) => find(response, "table").rows;
const stats = (response) => find(response, "stats").items.map(({ value }) => value);
const removeButton = (response) => find(response, "actions")?.elements.find(({ action_id }) => action_id === "remove");

test("the page is on the private admin route, which needs plugins:manage", async () => {
  const s = await site();
  assert.ok(s.plugin.admin.pages.some(({ path }) => path === "/subscribers"));
  assert.notEqual(s.plugin.routes.admin.public, true);
  assert.equal(s.plugin.routes.admin.permission, "plugins:manage");
  const page = await s.load();
  assert.deepEqual(rows(page), []);
  assert.deepEqual(stats(page), [0, 0, 0]);
});

test("the list has the confirmed and unconfirmed, and never an address that is not to be emailed", async () => {
  const s = await site();
  await s.subscribe("confirmed@example.org");
  await s.signup("waiting@example.org", ["extra"]);
  for (const reason of ["unsubscribe", "bounce", "complaint"]) {
    await s.subscribe(`${reason}@example.org`);
    await (await s.provider()).suppress(`${reason}@example.org`, reason);
  }
  // Signing up again after unsubscribing keeps the address, but they are still unsubscribed.
  await s.signup("unsubscribe@example.org");

  const page = await s.load();
  assert.deepEqual(stats(page), [1, 1, 3]);
  assert.deepEqual(
    rows(page)
      .map(({ address, status, newsletters }) => [address, status, newsletters])
      .toSorted(),
    [
      ["confirmed@example.org", "Confirmed", "Weekly round-up"],
      ["waiting@example.org", "Not confirmed", "Extra (not confirmed)"],
    ],
  );
  assert.ok(!JSON.stringify(page).includes("unsubscribe@"));
  assert.equal(s.logs.filter((line) => line.includes("@example.org")).length, 0);
});

test("a long list is paged, with a way back to the start", async () => {
  const s = await site();
  for (let i = 0; i < 27; i++) await s.signup(`reader${i}@example.org`);
  const first = await s.load();
  assert.equal(rows(first).length, 25);
  const table = find(first, "table");
  const second = await s.press(table.page_action_id, { cursor: table.next_cursor });
  assert.equal(rows(second).length, 2);
  assert.equal(find(second, "table").next_cursor, undefined);
  assert.equal(new Set([...rows(first), ...rows(second)].map(({ address }) => address)).size, 27);
  assert.equal(find(second, "actions").elements[0].action_id, "back");
  assert.equal(rows(await s.press("back")).length, 25);
});

test("one address is shown with its consent, by row or by looking it up as typed", async () => {
  const s = await site();
  await s.subscribe();
  const [{ view }] = rows(await s.load());
  for (const page of [await s.press(view.action_id, view.value), await s.lookup(`  ${EMAIL.toUpperCase()} `)]) {
    const fields = find(page, "fields").fields;
    assert.equal(fields[0].value, EMAIL);
    assert.equal(fields[2].label, "Weekly round-up");
    assert.match(fields[2].value, /^Confirmed \d{4}-\d\d-\d\d, asked for .* by the signup form, consent wording 1$/);
    assert.ok(removeButton(page).confirm);
  }
});

test("removing is as unsubscribing from everything: a hash is left, and no admin can undo it", async () => {
  const s = await site();
  await s.subscribe();
  const removed = await s.press("remove", { address: EMAIL });
  assert.equal(removed.toast.type, "success");
  assert.deepEqual(rows(removed), []);
  const [record] = await s.records();
  assert.deepEqual(Object.keys(record.data).toSorted(), ["keyId", "status"]);
  assert.equal(await (await s.provider()).lift(EMAIL), null);
  assert.deepEqual(await (await s.provider()).suppression(EMAIL), { unsubscribed: true, reported: null });
  assert.ok(s.logs.some((line) => line.includes("subscriber removed")));
  assert.ok(!s.logs.join("\n").includes(EMAIL));

  const looked = await s.lookup();
  assert.equal(find(looked, "banner").title, "Not on the list");
  assert.equal(removeButton(looked), undefined);
  assert.match(find(looked, "context").text, /cannot subscribe it again/);
});

test("a signup waiting after an unsubscribe is shown when looked up, and can be removed", async () => {
  const s = await site();
  await (await s.provider()).suppress(EMAIL, "unsubscribe");
  const { token } = await s.signup();
  const looked = await s.lookup();
  assert.match(find(looked, "fields").fields[2].value, /^Not confirmed/);
  assert.match(find(looked, "context").text, /unsubscribed/);
  assert.equal((await s.press("remove", removeButton(looked).value)).toast.type, "success");
  assert.equal((await s.records())[0].data.email, undefined);
  assert.equal(await (await s.provider()).confirm(token), "invalid-link");
});

test("removing an address that is not held records nothing about it", async () => {
  const s = await site();
  const response = await s.press("remove", { address: "never@example.org" });
  assert.equal(response.toast.type, "error");
  assert.deepEqual(await s.records(), []);
});

test("the page has no way to add or confirm anyone", async () => {
  const s = await site();
  await s.signup();
  const before = await s.records();
  for (const action of ["add", "confirm", "subscribe", "import", "export"]) {
    await s.press(action, { address: EMAIL });
  }
  assert.deepEqual(await s.records(), before);
});

test("an invalid address is refused", async () => {
  const s = await site();
  for (const address of ["", "nonsense", undefined, 5]) {
    const response = await s.admin({ type: "form_submit", action_id: "lookup", values: { address } });
    assert.equal(find(response, "banner").description, "Enter a valid email address.");
  }
});

test("an address under an older key is listed and removed; without that key it cannot be read", async () => {
  const s = await site();
  await s.subscribe();
  const other = key();
  try {
    process.env.EMDASH_ENCRYPTION_KEY = `${other},${KEY}`;
    assert.equal(rows(await s.load())[0].address, EMAIL);
    process.env.EMDASH_ENCRYPTION_KEY = other;
    const page = await s.load();
    assert.deepEqual(
      rows(page).map(({ address, view }) => [address, view]),
      [["Cannot be read", null]],
    );
    assert.equal(find(page, "banner").title, "Some addresses cannot be read");
    process.env.EMDASH_ENCRYPTION_KEY = `${other},${KEY}`;
    assert.equal((await s.press("remove", { address: EMAIL })).toast.type, "success");
    assert.equal((await s.records()).length, 1);
  } finally {
    process.env.EMDASH_ENCRYPTION_KEY = KEY;
  }
});

test("without a key the page says so", async () => {
  const s = await site();
  try {
    delete process.env.EMDASH_ENCRYPTION_KEY;
    assert.match(find(await s.load(), "banner").description, /EMDASH_ENCRYPTION_KEY/);
  } finally {
    process.env.EMDASH_ENCRYPTION_KEY = KEY;
  }
});
