// What a token can get from the private admin route (cultpodcasts/freedomtimes#299), through EmDash's
// own auth middleware, plugin API route and runtime: real API and OAuth tokens in a real database.
// Only what a site's build supplies (generated modules, import.meta.env) and the session store are
// stood in for.
import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { registerHooks } from "node:module";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, test } from "node:test";
import { createNewsletterPlugin, PLUGIN_ID } from "@cultpodcasts/emdash-newsletter";
import { generatePrefixedToken } from "@emdash-cms/auth";
import { runMigrations } from "emdash/db";
import { createDialect } from "emdash/db/sqlite";
import { PluginStorageRepository } from "emdash/internal/plugins/host";
import { Kysely } from "kysely";
import { builtinSubscribers } from "../packages/core/dist/builtin-subscribers.js";
import { resolveOptions } from "../packages/core/dist/options.js";
import { openVaults } from "../packages/core/dist/vault.js";

const SITE = "https://news.example.com";
const EMAIL = "reader@example.org";
const SUPPRESSED = "bounced@example.org";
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
const { SchemaRegistry } = await import("emdash");
const { onRequest } = await import("emdash/internal/middleware/auth");
const route = await import("emdash/internal/routes/api/plugins/_pluginId_/_...path_");

const directory = await mkdtemp(join(tmpdir(), "newsletter-"));
const url = `file:${join(directory, "site.db")}`;
const db = new Kysely({ dialect: createDialect({ url }) });
await runMigrations(db);
await new SchemaRegistry(db).createCollection({ slug: "posts", label: "Posts" });
const plugin = createNewsletterPlugin();
const emdash = await EmDashRuntime.create({
  config: { database: { entrypoint: "emdash/db/sqlite", config: { url }, type: "sqlite" } },
  plugins: [plugin],
  createDialect,
  createStorage: null,
  sandboxEnabled: false,
  sandboxedPluginEntries: [],
  createSandboxRunner: null,
});
after(async () => {
  await db.destroy();
  await rm(directory, { recursive: true, force: true }).catch(() => {});
});

const now = new Date().toISOString();
const later = new Date(Date.now() + 3_600_000).toISOString();
await db
  .insertInto("users")
  .values({ id: "admin-1", email: "admin@example.com", name: "Admin", role: 50, email_verified: 1, created_at: now, updated_at: now })
  .execute();
const scopes = JSON.stringify(["admin"]);
const pat = generatePrefixedToken("ec_pat_");
await db
  .insertInto("_emdash_api_tokens")
  .values({ id: "pat-1", name: "agent", token_hash: pat.hash, prefix: pat.prefix, user_id: "admin-1", scopes, expires_at: null })
  .execute();
const oauth = generatePrefixedToken("ec_oat_");
await db
  .insertInto("_emdash_oauth_tokens")
  .values({ token_hash: oauth.hash, token_type: "access", user_id: "admin-1", scopes, expires_at: later })
  .execute();

const store = new PluginStorageRepository(db, PLUGIN_ID, "subscribers", plugin.storage.subscribers.indexes);
const provider = async () => builtinSubscribers(store, resolveOptions(), { now: Date.now, vaults: await openVaults() });
const subscribe = async (email) => {
  const subscribers = await provider();
  await subscribers.confirm((await subscribers.signup({ email, newsletters: ["weekly"], source: "form" })).token);
};
await subscribe(EMAIL);
await subscribe(SUPPRESSED);
await (await provider()).suppress(SUPPRESSED, "bounce");
const stored = async () => JSON.stringify((await store.query({ limit: 100 })).items);

/** A request as it arrives at the site; `signedIn` gives it a session, as a session cookie would. */
async function send(interaction, { headers = {}, signedIn = false } = {}) {
  const request = new Request(`${SITE}/_emdash/api/plugins/${PLUGIN_ID}/admin`, {
    method: "POST",
    headers: { "content-type": "application/json", ...headers },
    body: JSON.stringify(interaction),
  });
  const locals = { emdash };
  const session = { get: async () => (signedIn ? { id: "admin-1" } : undefined), set() {}, destroy() {} };
  const context = { url: new URL(request.url), request, locals, session, cookies: { get: () => undefined } };
  const response = await onRequest(context, () =>
    route.POST({ params: { pluginId: PLUGIN_ID, path: "admin" }, request, locals }),
  );
  const text = await response.text();
  return { status: response.status, text, data: JSON.parse(text).data };
}

/** Every way to ask either page about people. */
const ASKS = ["/subscribers", "/suppressions"].flatMap((page) => [
  { page, type: "page_load" },
  { page, type: "block_action", action_id: "page", value: {} },
  { page, type: "block_action", action_id: "back" },
  ...[EMAIL, SUPPRESSED].flatMap((address) => [
    { page, type: "form_submit", action_id: "lookup", values: { address } },
    ...["view", "download", "erase", "remove", "lift"].map((action_id) => ({ page, type: "block_action", action_id, value: { address } })),
  ]),
]);

const CSRF = { "x-emdash-request": "1" };
const bearer = (token, scheme = "Bearer") => ({ authorization: `${scheme} ${token}` });
const stats = ({ data }) => data.blocks.find((block) => block.type === "stats")?.items.map(({ value }) => value);

/** No address in the answer, not even the one asked about, and nothing on the list changed. */
async function refused(caller, status) {
  const before = await stored();
  for (const ask of ASKS) {
    const response = await send(ask, caller);
    const label = `${ask.page} ${ask.action_id ?? ask.type}`;
    assert.equal(response.status, status, `${label}: ${response.text}`);
    for (const secret of [EMAIL, SUPPRESSED, "bounce", "Weekly"]) assert.ok(!response.text.includes(secret), label);
    if (status !== 200) continue;
    // Counts, and nothing to act with.
    assert.deepEqual(
      response.data.blocks.map(({ type }) => type),
      ask.page === "/subscribers" ? ["header", "stats", "banner"] : ["header", "banner"],
      label,
    );
    if (ask.page === "/subscribers") assert.deepEqual(stats(response), [1, 0, 1], label);
  }
  assert.equal(await stored(), before);
}

test("an API token and an OAuth token get counts and no address, with or without the CSRF header", async () => {
  for (const { raw } of [pat, oauth]) {
    await refused({ headers: bearer(raw) }, 200);
    await refused({ headers: { ...bearer(raw), ...CSRF } }, 200);
    // A token beside someone's session is still a token to EmDash.
    await refused({ headers: { ...bearer(raw), ...CSRF }, signedIn: true }, 200);
  }
});

test("any other Authorization header is refused even beside a session, which EmDash then uses", async () => {
  // EmDash reads only "Bearer " exactly, so these fall through to the session.
  for (const scheme of ["bearer", "BEARER", "BeArEr", "Token", "Basic"]) {
    await refused({ headers: { ...bearer(pat.raw, scheme), ...CSRF }, signedIn: true }, 200);
    // Without a session there is no caller at all.
    await refused({ headers: { ...bearer(pat.raw, scheme), ...CSRF } }, 401);
  }
  await refused({ headers: { authorization: "", ...CSRF }, signedIn: true }, 200);
});

test("a token that is not valid, and a caller with nothing, get nowhere", async () => {
  await refused({ headers: bearer("ec_pat_unknown") }, 401);
  await refused({ headers: CSRF }, 401);
  await refused({ signedIn: true }, 403);
});

test("a signed-in admin still sees addresses and can remove one", async () => {
  const signedIn = { headers: CSRF, signedIn: true };
  const list = await send({ page: "/subscribers", type: "page_load" }, signedIn);
  assert.ok(list.text.includes(EMAIL));
  const looked = await send({ page: "/suppressions", type: "form_submit", action_id: "lookup", values: { address: SUPPRESSED } }, signedIn);
  assert.ok(looked.text.includes("Bounce"));
  const removed = await send({ page: "/subscribers", type: "block_action", action_id: "remove", value: { address: EMAIL } }, signedIn);
  assert.equal(removed.data.toast.type, "success");
});

// The same route's Round-up page has counts only, so a token keeps it, approval included
// (cultpodcasts/freedomtimes#228).
test("a token still gets the Round-up page, with no address on it", async () => {
  const page = await send({ page: "/roundup", type: "page_load" }, { headers: bearer(pat.raw) });
  assert.equal(page.status, 200);
  assert.deepEqual(page.data.blocks.map(({ type }) => type), ["header", "empty"]);
  assert.ok(!page.text.includes("@example.org"));
});
