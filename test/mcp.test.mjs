// The round-up MCP tools (cultpodcasts/freedomtimes#229) through EmDash's own auth middleware, MCP
// endpoint and runtime, with real API tokens in a real database. Only what a site's build supplies
// (generated modules, import.meta.env) is stood in for. The fake transport sends nothing.
import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { registerHooks } from "node:module";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, test } from "node:test";
import { createNewsletterPlugin, PLUGIN_ID } from "@cultpodcasts/emdash-newsletter";
import { createFakeTransport } from "@cultpodcasts/emdash-newsletter/testing";
import { generatePrefixedToken } from "@emdash-cms/auth";
import { runMigrations } from "emdash/db";
import { createDialect } from "emdash/db/sqlite";
import { createSettingsAccess, OptionsRepository, PluginStorageRepository } from "emdash/internal/plugins/host";
import { Kysely } from "kysely";
import { builtinSubscribers } from "../packages/core/dist/builtin-subscribers.js";
import { resolveOptions } from "../packages/core/dist/options.js";
import { openVaults } from "../packages/core/dist/vault.js";

const SITE = "https://news.example.com";
const SUBSCRIBER = "reader@example.org";
const SUPPRESSED = "bounced@example.org";
const TESTER = "editor@example.org";
const ADMIN = "admin@example.com";
/** Never in any answer. */
const PRIVATE = [SUBSCRIBER, SUPPRESSED, TESTER, ADMIN, "admin-1"];
process.env.EMDASH_ENCRYPTION_KEY = `emdash_enc_v1_${Buffer.from(crypto.getRandomValues(new Uint8Array(32))).toString("base64url")}`;

const virtual = {
  "astro:middleware": "export const defineMiddleware = (handler) => handler;",
  "virtual:emdash/build": "export const devServer = false;",
  "virtual:emdash/config": "export default {};",
  "virtual:emdash/auth": "export const authenticate = undefined;",
};
registerHooks({
  resolve: (specifier, context, next) =>
    Object.hasOwn(virtual, specifier)
      ? { url: `data:text/javascript,${encodeURIComponent(virtual[specifier])}`, shortCircuit: true }
      : next(specifier, context),
  // Vite defines import.meta.env in a site's build.
  load(url, context, next) {
    const loaded = next(url, context);
    if (!url.includes("/node_modules/emdash/dist/")) return loaded;
    return { ...loaded, source: `import.meta.env ??= {};${loaded.source}` };
  },
});
const { EmDashRuntime } = await import("emdash/internal/plugin-test-runtime");
const { ContentRepository, MediaRepository, SchemaRegistry } = await import("emdash");
const { createStorage } = await import("emdash/storage/local");
const { onRequest } = await import("emdash/internal/middleware/auth");
const mcpRoute = await import("emdash/internal/routes/api/mcp");
const pluginRoute = await import("emdash/internal/routes/api/plugins/_pluginId_/_...path_");
const consentRoute = await import("emdash/internal/routes/api/admin/plugins/_id_/mcp");

const directory = await mkdtemp(join(tmpdir(), "newsletter-mcp-"));
const url = `file:${join(directory, "site.db")}`;
const db = new Kysely({ dialect: createDialect({ url }) });
await runMigrations(db);
const registry = new SchemaRegistry(db);
await registry.createCollection({ slug: "posts", label: "Posts", urlPattern: "/posts/{slug}" });
await registry.createField("posts", { slug: "title", label: "Title", type: "string" });
await registry.createField("posts", { slug: "content", label: "Content", type: "portableText" });
const content = new ContentRepository(db);
// A picture in EmDash's own media library and storage, for the preview and approval to read.
const storageConfig = { directory: join(directory, "media"), baseUrl: "/_emdash/api/media/file" };
const jpeg = new Uint8Array([0xff, 0xd8, 0xff, 0xe0, 0, 7, 0x4a, 0x46, 0x49, 0x46, 0, 0xff, 0xda, 0, 2, 1, 2, 3, 0xff, 0xd9]);
await createStorage(storageConfig).upload({ key: "01AAA.jpg", body: Buffer.from(jpeg), contentType: "image/jpeg" });
const picture = await new MediaRepository(db).create({ filename: "court.jpg", mimeType: "image/jpeg", storageKey: "01AAA.jpg", size: jpeg.length });
const body = [{ _type: "block", _key: "a", style: "normal", markDefs: [], children: [{ _type: "span", _key: "b", text: "This week's news", marks: [] }] }, { _type: "image", _key: "i", asset: { _ref: picture.id, url: "/_emdash/api/media/file/01AAA.jpg" } }];
const post = (slug, title, status) =>
  content.create({
    type: "posts",
    slug,
    status,
    data: { title, content: body },
    ...(status === "published" ? { publishedAt: "2030-01-01T00:00:00.000Z" } : {}),
  });
const published = await post("week-1", "Weekly summary", "published");
const draft = await post("week-2", "Not out yet", "draft");
await new OptionsRepository(db).set("site:url", SITE);

const fake = createFakeTransport();
const plugin = createNewsletterPlugin({}, { transports: [fake] });
const emdash = await EmDashRuntime.create({
  config: {
    database: { entrypoint: "emdash/db/sqlite", config: { url }, type: "sqlite" },
    storage: { entrypoint: "emdash/storage/local", config: storageConfig },
  },
  plugins: [plugin],
  createDialect,
  createStorage,
  sandboxEnabled: false,
  sandboxedPluginEntries: [],
  createSandboxRunner: null,
});
after(async () => {
  await db.destroy();
  await rm(directory, { recursive: true, force: true }).catch(() => {});
});

const settings = createSettingsAccess(new OptionsRepository(db), PLUGIN_ID, plugin.admin.settingsSchema);
for (const [key, value] of Object.entries({ fromAddress: "news@example.com", testAddress: TESTER, postalAddress: "1 Example Street", contactDetails: "hello@example.com" })) {
  await settings.set(key, value);
}

const storage = (name) => new PluginStorageRepository(db, PLUGIN_ID, name, plugin.storage[name].indexes);
const provider = async () => builtinSubscribers(storage("subscribers"), resolveOptions(), { now: Date.now, vaults: await openVaults() });
for (const email of [SUBSCRIBER, SUPPRESSED]) {
  const subscribers = await provider();
  await subscribers.confirm((await subscribers.signup({ email, newsletters: ["weekly"], source: "form" })).token);
}
await (await provider()).suppress(SUPPRESSED, "bounce");

const now = new Date().toISOString();
const user = { id: "admin-1", email: ADMIN, name: "Admin", role: 50 };
await db
  .insertInto("users")
  .values({ ...user, email_verified: 1, created_at: now, updated_at: now })
  .execute();
async function token(id, scopes) {
  const { raw, hash, prefix } = generatePrefixedToken("ec_pat_");
  await db
    .insertInto("_emdash_api_tokens")
    .values({ id, name: id, token_hash: hash, prefix, user_id: user.id, scopes: JSON.stringify(scopes), expires_at: null })
    .execute();
  return raw;
}
const toolsToken = await token("tools", [`mcp:tools:${PLUGIN_ID}`]);
const adminToken = await token("admin", ["admin", "mcp:tools"]);
const otherToken = await token("other", ["content:read", "mcp:tools:another-plugin"]);

/** A request as it arrives at the site. */
async function call(route, path, { raw, body: payload, method = "POST", params = {} }) {
  const request = new Request(`${SITE}${path}`, {
    method,
    headers: {
      "content-type": "application/json",
      accept: "application/json, text/event-stream",
      ...(raw ? { authorization: `Bearer ${raw}` } : {}),
    },
    body: JSON.stringify(payload),
  });
  const locals = { emdash };
  const session = { get: async () => undefined, set() {}, destroy() {} };
  const context = { url: new URL(request.url), request, locals, session, cookies: { get: () => undefined } };
  const response = await onRequest(context, () => route[method]({ params, request, locals }));
  return { status: response.status, text: await response.text() };
}

/** One JSON-RPC message to the MCP endpoint. */
async function rpc(raw, method, params = {}) {
  const response = await call(mcpRoute, "/_emdash/api/mcp", { raw, body: { jsonrpc: "2.0", id: 1, method, params } });
  assert.equal(response.status, 200, response.text);
  for (const secret of PRIVATE) assert.ok(!response.text.includes(secret), `${method} ${params.name}: ${secret}`);
  return JSON.parse(response.text.replace(/^[^{]*/, "")).result;
}
const listed = async (raw) =>
  (await rpc(raw, "tools/list")).tools.map(({ name }) => name).filter((name) => name.includes("__"));
const tool = async (raw, name, args = {}) => {
  const result = await rpc(raw, "tools/call", { name: `${PLUGIN_ID}__${name}`, arguments: args });
  const text = result.content[0].text;
  return { error: !!result.isError, text, data: result.isError ? null : JSON.parse(text) };
};
const choice = { post: published.id, newsletter: "weekly" };
const sends = async () => (await storage("sends").query({ limit: 10 })).items;

/** The admin switching the plugin's MCP tools on. */
async function enable() {
  const request = new Request(`${SITE}/_emdash/api/admin/plugins/${PLUGIN_ID}/mcp`, {
    method: "PUT",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ enabled: true }),
  });
  const response = await consentRoute.PUT({ params: { id: PLUGIN_ID }, request, locals: { emdash, user } });
  assert.equal(response.status, 200, await response.text());
}

const NAMES = ["roundup_prepare", "roundup_preview", "roundup_test_send"].map((name) => `${PLUGIN_ID}__${name}`);

test("no tool is offered until an admin switches them on, then three, none of which sends to subscribers", async () => {
  assert.deepEqual(await listed(toolsToken), []);
  await enable();
  assert.deepEqual((await listed(toolsToken)).sort(), NAMES);
  assert.deepEqual((await listed(adminToken)).sort(), NAMES);
});

test("prepare and preview answer with content and counts, never an address", async () => {
  for (const raw of [toolsToken, adminToken]) {
    const prepared = (await tool(raw, "roundup_prepare")).data;
    assert.deepEqual(prepared.posts, [{ id: published.id, title: "Weekly summary", publishedAt: "2030-01-01T00:00:00.000Z" }]);
    assert.deepEqual(prepared.newsletters, [{ id: "weekly", name: "Weekly round-up" }]);
    assert.equal(prepared.testAddressSet, true);

    const preview = (await tool(raw, "roundup_preview", choice)).data;
    assert.equal(preview.subject, "Weekly summary");
    assert.ok(preview.text.includes("This week's news"));
    assert.deepEqual([preview.images, preview.leftOut], [{ count: 1, withoutAlt: 1 }, []]);
    assert.equal(preview.confirmedSubscribersAllNewsletters, 1);
    assert.equal(preview.sendStatus, null);
    assert.deepEqual(preview.cannotSendBecause, []);
  }
  assert.equal(fake.sent.length, 0);
});

test("a test send goes to the test address only and approves nothing", async () => {
  const sent = await tool(toolsToken, "roundup_test_send", { ...choice, to: SUBSCRIBER });
  assert.deepEqual(sent.data, { sent: true, to: "the Test address setting" });
  assert.deepEqual(fake.sent.map(({ message }) => [message.to, message.subject]), [[TESTER, "[Test] Weekly summary"]]);
  assert.deepEqual(await sends(), []);
});

test("a refusal says why, and nothing is sent", async () => {
  const before = fake.sent.length;
  for (const name of ["roundup_preview", "roundup_test_send"]) {
    const refused = await tool(toolsToken, name, { post: draft.id, newsletter: "weekly" });
    assert.ok(refused.error);
    assert.match(refused.text, /Choose a published post/);
  }
  fake.failing = true;
  const failed = await tool(toolsToken, "roundup_test_send", choice);
  fake.failing = false;
  assert.ok(failed.error);
  assert.match(failed.text, /could not be sent \(Error\)/);
  assert.equal(fake.sent.length, before);
});

test("the test tool stops at ten sends an hour, counting failed ones", async () => {
  // One test sent and one failed above; refusals before the email was ready do not count.
  const before = fake.sent.length;
  for (let i = 0; i < 8; i++) assert.ok(!(await tool(toolsToken, "roundup_test_send", choice)).error, `send ${i}`);
  for (const raw of [toolsToken, adminToken]) {
    const refused = await tool(raw, "roundup_test_send", choice);
    assert.ok(refused.error);
    assert.match(refused.text, /at most 10 tests an hour/);
  }
  assert.equal(fake.sent.length, before + 8);
  // The other tools are not held back.
  assert.ok(!(await tool(toolsToken, "roundup_preview", choice)).error);
});

test("a token without this plugin's MCP scope cannot use the tools", async () => {
  for (const name of ["roundup_prepare", "roundup_test_send"]) {
    const refused = await tool(otherToken, name, name === "roundup_prepare" ? {} : choice);
    assert.ok(refused.error);
    assert.match(refused.text, /scope/);
  }
});

test("a token with only the MCP scope cannot reach the admin route, so cannot approve a send", async () => {
  const before = fake.sent.length;
  for (const path of ["admin", "mcp-test-send"]) {
    const response = await call(pluginRoute, `/_emdash/api/plugins/${PLUGIN_ID}/${path}`, {
      raw: toolsToken,
      params: { pluginId: PLUGIN_ID, path },
      body: path === "admin" ? { page: "/roundup", type: "block_action", action_id: "approve", value: choice } : choice,
    });
    assert.equal(response.status, 403, response.text);
    assert.match(response.text, /INSUFFICIENT_SCOPE/);
  }
  assert.deepEqual(await sends(), []);
  assert.equal(fake.sent.length, before);
});

test("after an approval the preview says so, with no word of who approved", async () => {
  // An admin-scoped token may approve (cultpodcasts/freedomtimes#228), over the admin route.
  const approve = async (value) => {
    const response = await call(pluginRoute, `/_emdash/api/plugins/${PLUGIN_ID}/admin`, {
      raw: adminToken,
      params: { pluginId: PLUGIN_ID, path: "admin" },
      body: { page: "/roundup", type: "block_action", action_id: "approve", value },
    });
    return JSON.parse(response.text).data;
  };
  const shown = await call(pluginRoute, `/_emdash/api/plugins/${PLUGIN_ID}/admin`, {
    raw: adminToken,
    params: { pluginId: PLUGIN_ID, path: "admin" },
    body: { page: "/roundup", type: "form_submit", action_id: "preview", values: choice },
  });
  const button = JSON.parse(shown.text)
    .data.blocks.flatMap((block) => block.elements ?? [])
    .find((element) => element.action_id === "approve");
  assert.equal((await approve(button.value)).toast.type, "success");
  const preview = (await tool(toolsToken, "roundup_preview", choice)).data;
  assert.equal(preview.sendStatus, "sending");
});
