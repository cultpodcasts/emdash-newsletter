// The Suppressions admin page through EmDash's PluginManager. EmDash's HTTP layer, which asks for a
// signed-in admin and the CSRF header, is not part of PluginManager.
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

async function site() {
  const fake = createFakeTransport();
  const logs = [];
  const db = new Kysely({ dialect: createDialect({ url: ":memory:" }) });
  await runMigrations(db);
  const plugin = createNewsletterPlugin({}, { transports: [fake] });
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
    const data = await invoke("admin", { page: "/suppressions", ...interaction });
    const checked = validateBlocks(data.blocks);
    assert.ok(checked.valid, JSON.stringify(checked.errors));
    return data;
  };
  return {
    plugin,
    logs,
    fake,
    store,
    admin,
    signup: () => invoke("signup", { email: EMAIL, newsletters: ["weekly"] }),
    lookup: (address = EMAIL) => admin({ type: "form_submit", action_id: "lookup", values: { address } }),
    lift: (address = EMAIL) => admin({ type: "block_action", action_id: "lift", value: { address } }),
    /** As a report or an unsubscribe would, under the current first key. */
    suppress: async (reason, address = EMAIL) =>
      builtinSubscribers(store, resolveOptions(), { now: Date.now, vaults: await openVaults() }).suppress(address, reason),
    count: async () => (await store.query({ limit: 100 })).items.length,
  };
}

const find = (response, type) => response.blocks.find((block) => block.type === type);
const why = (response) => find(response, "fields")?.fields[1].value;

test("the page is on the private admin route, which needs plugins:manage", async () => {
  const s = await site();
  assert.ok(s.plugin.admin.pages.some(({ path }) => path === "/suppressions"));
  assert.notEqual(s.plugin.routes.admin.public, true);
  assert.equal(s.plugin.routes.admin.permission, "plugins:manage");
  const page = await s.admin({ type: "page_load" });
  assert.equal(find(page, "form").submit.action_id, "lookup");
});

for (const [reason, label] of [
  ["bounce", /^Bounce/],
  ["complaint", /^Complaint/],
]) {
  test(`an admin sees why an address is suppressed (${reason}) and can lift it`, async () => {
    const s = await site();
    await s.suppress(reason);
    await s.signup();
    assert.equal(s.fake.sent.length, 0);
    // As typed: looked up as signup stores it.
    const looked = await s.lookup(`  ${EMAIL.toUpperCase()} `);
    assert.match(why(looked), label);
    assert.equal(await s.count(), 1, "looking up changes nothing");
    const button = find(looked, "actions").elements[0];
    assert.deepEqual(button.value, { address: EMAIL });
    assert.ok(button.confirm);

    const lifted = await s.lift();
    assert.equal(lifted.toast.type, "success");
    assert.equal(find(lifted, "actions"), undefined);
    assert.equal(await s.count(), 0);
    assert.equal(s.fake.sent.length, 0, "lifting sends nothing");
    assert.ok(s.logs.some((line) => line.includes("suppression lifted") && line.includes(reason)));
    assert.ok(!s.logs.join("\n").includes(EMAIL));
    // And may sign up again.
    await s.signup();
    assert.equal(s.fake.sent.length, 1);
  });
}

test("an unsubscribe is shown with no button, and lifting it is refused", async () => {
  const s = await site();
  await s.suppress("unsubscribe");
  const looked = await s.lookup();
  assert.match(why(looked), /^Unsubscribed/);
  assert.equal(find(looked, "actions"), undefined);
  // As a button kept from before, or a request made by hand, would.
  const refused = await s.lift();
  assert.equal(refused.toast.type, "error");
  assert.match(why(refused), /^Unsubscribed/);
  assert.equal(await s.count(), 1);
  assert.ok(!s.logs.some((line) => line.includes("suppression lifted")));
  // The person may undo it: a confirmation is sent, and they stay unsubscribed until they confirm.
  await s.signup();
  assert.equal(s.fake.sent.length, 1);
  assert.match(why(await s.lookup()), /^Unsubscribed/);
});

for (const reason of ["bounce", "complaint"]) {
  test(`a ${reason} under an unsubscribe is shown, and lifting it keeps the unsubscribe`, async () => {
    const s = await site();
    await s.suppress(reason);
    await s.suppress("unsubscribe");
    const looked = await s.lookup();
    assert.match(why(looked), new RegExp(`^${reason}.*Also unsubscribed$`, "i"));
    assert.ok(find(looked, "actions"));
    await s.signup();
    assert.equal(s.fake.sent.length, 0);

    const lifted = await s.lift();
    assert.equal(lifted.toast.type, "success");
    assert.match(why(lifted), /^Unsubscribed/);
    assert.equal(find(lifted, "actions"), undefined);
    assert.equal((await s.lift()).toast.type, "error");
    await s.signup();
    assert.equal(s.fake.sent.length, 1);
  });
}

test("lifting a complaint under one key keeps an unsubscribe under another", async () => {
  const s = await site();
  await s.suppress("unsubscribe");
  process.env.EMDASH_ENCRYPTION_KEY = `${key()},${KEY}`;
  try {
    const vaults = await openVaults();
    await s.store.compareAndSet(await vaults[0].idFor(EMAIL), null, {
      status: "unsubscribed",
      keyId: vaults[0].keyId,
      reason: "complaint",
    });
    assert.match(why(await s.lookup()), /^Complaint.*Also unsubscribed$/);
    await s.signup();
    assert.equal(s.fake.sent.length, 0, "a report under any key holds the signup back");
    assert.equal((await s.lift()).toast.type, "success");
    assert.match(why(await s.lookup()), /^Unsubscribed/);
    assert.equal(await s.count(), 1, "only the unsubscribe is left");
  } finally {
    process.env.EMDASH_ENCRYPTION_KEY = KEY;
  }
});

test("lifting what is not suppressed changes nothing, subscriber or not", async () => {
  const s = await site();
  await s.signup();
  const before = (await s.store.query({ limit: 100 })).items;
  for (const address of [EMAIL, "never@example.org"]) {
    assert.equal(find(await s.lookup(address), "banner").title, "Not suppressed");
    assert.equal((await s.lift(address)).toast.type, "error");
  }
  assert.deepEqual((await s.store.query({ limit: 100 })).items, before);
});

test("an invalid address is refused", async () => {
  const s = await site();
  for (const address of ["", "nonsense", undefined, 5]) {
    const response = await s.admin({ type: "form_submit", action_id: "lookup", values: { address } });
    assert.equal(find(response, "banner").description, "Enter a valid email address.");
  }
});

test("a suppression made under an older key is found and lifted", async () => {
  const s = await site();
  await s.suppress("bounce");
  process.env.EMDASH_ENCRYPTION_KEY = `${key()},${KEY}`;
  try {
    // Records under both keys, as instances that disagreed about the first one could leave.
    await s.suppress("complaint", "other@example.org");
    const vaults = await openVaults();
    await s.store.compareAndSet(await vaults[0].idFor(EMAIL), null, {
      status: "unsubscribed",
      keyId: vaults[0].keyId,
      reason: "complaint",
    });
    assert.match(why(await s.lookup()), /^Complaint/);
    assert.equal((await s.lift()).toast.type, "success");
    assert.equal(await s.count(), 1, "only the other address is left");
  } finally {
    process.env.EMDASH_ENCRYPTION_KEY = KEY;
  }
});
