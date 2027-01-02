// A fake email world around a running site, for the journey and privacy-rule tests.
//
// - The site is EmDash's own runtime, auth middleware and plugin API route over a real SQLite file,
//   with the plugin installed, and the plugin's own confirmation and unsubscribe page.
// - The email services are the real Amazon SES, Postmark and Resend transports, talking to stand-ins
//   in memory through EmDash's test hooks for outbound HTTP. Every message they accept is captured.
//   Any other host, and any use of the global fetch, is refused: nothing leaves this process.
// - Bounce, complaint and unsubscribe reports are made and signed here, with keys made for the run.
//
// Only what a site's build supplies (generated modules, import.meta.env) and the session store are
// stood in for. All addresses are at example domains.
import assert from "node:assert/strict";
import { createHmac, createSign, generateKeyPairSync } from "node:crypto";
import { mkdtemp, rm } from "node:fs/promises";
import { registerHooks } from "node:module";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { format } from "node:util";
import { after } from "node:test";
import { createNewsletterPlugin, PLUGIN_ID } from "@cultpodcasts/emdash-newsletter";
import { GET as newsletterPage } from "@cultpodcasts/emdash-newsletter/page";
import { newsletterSignupNotice } from "@cultpodcasts/emdash-newsletter/signup-notice";
import { postmarkTransport } from "@cultpodcasts/emdash-newsletter-postmark";
import { resendTransport } from "@cultpodcasts/emdash-newsletter-resend";
import { sesTransport } from "@cultpodcasts/emdash-newsletter-ses";
import { generatePrefixedToken } from "@emdash-cms/auth";
import { runMigrations } from "emdash/db";
import { createDialect } from "emdash/db/sqlite";
import { setDefaultDnsResolver, setDefaultHostTransport } from "emdash/internal/egress/testing";
import { createSettingsAccess, OptionsRepository } from "emdash/internal/plugins/host";
import { Kysely, sql } from "kysely";

export { PLUGIN_ID };
export const SITE = "https://news.example.com";
export const MINUTE = 60_000;
export const HOUR = 60 * MINUTE;
export const DAY = 24 * HOUR;
// Not a minute the purge is due, when the send task leaves its other work alone.
export const START = Date.parse("2030-01-01T00:01:00Z");
export const POSTAL_ADDRESS = "1 Example Street, Exampletown";
export const CONTACT = "hello@example.com";
export const ADMIN_EMAIL = "admin@example.com";
export const TEST_ADDRESS = "editor@example.org";
export const PROVIDERS = ["ses", "postmark", "resend"];

const newKey = () => `emdash_enc_v1_${Buffer.from(crypto.getRandomValues(new Uint8Array(32))).toString("base64url")}`;
process.env.EMDASH_ENCRYPTION_KEY = newKey();

// ---------------------------------------------------------------------------------------------
// The internet: only the email services, and only here.

const TOPIC = "arn:aws:sns:eu-west-1:123456789012:newsletter-reports";
const CERT_URL = "https://sns.eu-west-1.amazonaws.com/SimpleNotificationService-0123456789abcdef.pem";
const POSTMARK_PASSWORD = "made-up-webhook-password-123";
const RESEND_SECRET = Buffer.alloc(32, 7);

// A certificate-shaped wrapper round a key made for this run.
const tlv = (tag, ...parts) => {
  const body = Buffer.concat(parts);
  const size = body.length < 128 ? [body.length] : [0x82, body.length >> 8, body.length & 0xff];
  return Buffer.concat([Buffer.from([tag, ...size]), body]);
};
const { publicKey, privateKey } = generateKeyPairSync("rsa", { modulusLength: 2048 });
const empty = tlv(0x30);
const tbs = tlv(0x30, tlv(0xa0, tlv(0x02, Buffer.from([2]))), tlv(0x02, Buffer.from([1])), empty, empty, empty, empty,
  publicKey.export({ type: "spki", format: "der" }));
const CERTIFICATE = `-----BEGIN CERTIFICATE-----\n${tlv(0x30, tbs, empty).toString("base64")}\n-----END CERTIFICATE-----\n`;

/** Every email a service accepted, oldest first, across all sites of the test file. */
let inbox = [];

const headersOf = (list) => Object.fromEntries((list ?? []).map(({ Name, Value }) => [Name, Value]));

const SERVICES = [
  {
    host: /^email\.[a-z0-9-]+\.amazonaws\.com$/,
    accept(body) {
      const { Subject, Body, Headers: extra } = body.Content.Simple;
      return {
        provider: "ses",
        to: body.Destination.ToAddresses.join(","),
        from: body.FromEmailAddress,
        subject: Subject.Data,
        text: Body.Text.Data,
        html: Body.Html.Data,
        headers: headersOf(extra),
        tracking: body.ConfigurationOverrides?.Tracking,
        reply: { MessageId: "ses-1" },
      };
    },
  },
  {
    host: /^api\.postmarkapp\.com$/,
    accept(body) {
      return {
        provider: "postmark",
        to: body.To,
        from: body.From,
        subject: body.Subject,
        text: body.TextBody,
        html: body.HtmlBody,
        headers: headersOf(body.Headers),
        tracking: { TrackOpens: body.TrackOpens, TrackLinks: body.TrackLinks },
        stream: body.MessageStream,
        reply: { ErrorCode: 0, MessageID: "pm-1" },
      };
    },
  },
  {
    host: /^api\.resend\.com$/,
    accept(body) {
      return {
        provider: "resend",
        to: body.to,
        from: body.from,
        subject: body.subject,
        text: body.text,
        html: body.html,
        headers: body.headers ?? {},
        reply: { id: "re-1" },
      };
    },
  },
];

async function exchange({ url, body }) {
  if (url.href === CERT_URL) return new Response(CERTIFICATE);
  const service = url.protocol === "https:" && SERVICES.find(({ host }) => host.test(url.hostname));
  if (!service) throw new Error(`the fake email world has no ${url.hostname}`);
  const { reply, ...message } = service.accept(JSON.parse(await new Response(body).text()));
  inbox.push(message);
  return Response.json(reply);
}

// Any public address will do, so that EmDash's outbound checks pass: nothing is connected to it, as
// the transport below answers every request itself.
setDefaultDnsResolver(async () => ["93.184.216.34"]);
setDefaultHostTransport({
  async fetch(input) {
    return { response: await exchange(input), connectedAddress: input.allowedAddresses[0] ?? null };
  },
});
globalThis.fetch = async (url) => {
  throw new Error(`no network in these tests: ${new URL(url?.url ?? url).host}`);
};

// ---------------------------------------------------------------------------------------------
// Reports from the services, as each sends them.

/** An SNS notification carrying an SES report, signed as SNS documents it. */
function snsReport(report, { sign = true } = {}) {
  const message = {
    Type: "Notification",
    MessageId: "m-1",
    TopicArn: TOPIC,
    Message: JSON.stringify(report),
    Timestamp: "2030-01-01T00:00:00.000Z",
    SignatureVersion: "2",
    SigningCertURL: CERT_URL,
  };
  const signed = ["Message", "MessageId", "Timestamp", "TopicArn", "Type"].map((key) => `${key}\n${message[key]}\n`).join("");
  const Signature = sign ? createSign("sha256").update(signed).sign(privateKey, "base64") : "AAAA";
  return { body: JSON.stringify({ ...message, Signature }), headers: { "content-type": "text/plain; charset=UTF-8" } };
}

const sesReports = {
  bounce: (address) => ({
    notificationType: "Bounce",
    bounce: { bounceType: "Permanent", bouncedRecipients: [{ emailAddress: address }] },
  }),
  complaint: (address) => ({ eventType: "Complaint", complaint: { complainedRecipients: [{ emailAddress: address }] } }),
};

const postmarkReports = {
  bounce: (address) => ({ RecordType: "Bounce", Type: "HardBounce", Email: address }),
  complaint: (address) => ({ RecordType: "SpamComplaint", Email: address }),
  unsubscribe: (address) => ({
    RecordType: "SubscriptionChange",
    SuppressSending: true,
    SuppressionReason: "ManualSuppression",
    Recipient: address,
  }),
};

const resendReports = {
  bounce: (address) => ({ type: "email.bounced", data: { to: [address], bounce: { type: "Permanent" } } }),
  complaint: (address) => ({ type: "email.complained", data: { to: [address] } }),
};

/** `forged` signs with nothing the site knows. */
function providerReport(provider, type, address, now, { forged = false } = {}) {
  if (provider === "ses") return snsReport(sesReports[type](address), { sign: !forged });
  if (provider === "postmark") {
    const password = forged ? "not-the-password-at-all-000" : POSTMARK_PASSWORD;
    return {
      body: JSON.stringify(postmarkReports[type](address)),
      headers: {
        "content-type": "application/json",
        authorization: `Basic ${Buffer.from(`postmark:${password}`).toString("base64")}`,
      },
    };
  }
  const body = JSON.stringify(resendReports[type](address));
  const time = String(Math.floor(now / 1000));
  const signature = createHmac("sha256", forged ? Buffer.alloc(32, 1) : RESEND_SECRET)
    .update(`msg_1.${time}.${body}`)
    .digest("base64");
  return {
    body,
    headers: { "content-type": "application/json", "svix-id": "msg_1", "svix-timestamp": time, "svix-signature": `v1,${signature}` },
  };
}

// ---------------------------------------------------------------------------------------------
// The site.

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
const { ContentRepository, SchemaRegistry } = await import("emdash");
const { onRequest } = await import("emdash/internal/middleware/auth");
const pluginRoute = await import("emdash/internal/routes/api/plugins/_pluginId_/_...path_");
const mcpRoute = await import("emdash/internal/routes/api/mcp");
const consentRoute = await import("emdash/internal/routes/api/admin/plugins/_id_/mcp");

/** Everything the site logged. */
let logged = [];
for (const level of ["debug", "info", "log", "warn", "error"]) {
  console[level] = (...args) => logged.push(format(...args));
}

// Everything that holds a file open is closed before the folders are removed: Windows will not remove
// an open file. A folder that cannot be removed fails the run.
const closers = [];
const directories = [];
export const closeAfter = (close) => closers.push(close);
export async function temporaryDirectory(prefix) {
  const made = await mkdtemp(join(tmpdir(), prefix));
  directories.push(made);
  return made;
}
after(async () => {
  for (const close of closers) await close();
  for (const made of directories) await rm(made, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
});

const directory = await temporaryDirectory("newsletter-e2e-");
let sites = 0;

const PROVIDER_SETTINGS = {
  ses: { ses_region: "eu-west-1", ses_accessKeyId: "AKIAEXAMPLE", ses_secretAccessKey: "made-up", ses_topicArn: TOPIC },
  postmark: { postmark_serverToken: "made-up-token", postmark_webhookSecret: POSTMARK_PASSWORD },
  resend: { resend_apiKey: "re_made_up", resend_webhookSecret: `whsec_${RESEND_SECRET.toString("base64")}` },
};

const block = (text) => ({
  _type: "block",
  _key: crypto.randomUUID(),
  style: "normal",
  markDefs: [],
  children: [{ _type: "span", _key: crypto.randomUUID(), text, marks: [] }],
});

const unescape = (html) => html.replaceAll("&amp;", "&").replaceAll("&quot;", '"').replaceAll("&#39;", "'");

/** The link in an email that carries the named query parameter. */
export function linkIn(message, parameter, label) {
  const lines = message.text.split(/\s*\n\s*/);
  const line = lines.find((l) => l.includes(`?${parameter}=`) && (!label || l.includes(label)));
  assert.ok(line, `no ${parameter} link ${label ?? ""} in "${message.subject}"`);
  return line.slice(line.indexOf(SITE)).split(/\s/)[0];
}

/**
 * A running site. `provider` is the transport chosen in the settings; reports from the other two
 * are accepted as well. `store` is an external subscriber database.
 */
export async function startSite({ provider = "ses", options = {}, settings = {}, store } = {}) {
  inbox = [];
  logged = [];
  const clock = { now: START };
  const url = `file:${join(directory, `site-${++sites}.db`).replaceAll("\\", "/")}`;
  const db = new Kysely({ dialect: createDialect({ url }) });
  closeAfter(() => db.destroy());
  await runMigrations(db);
  const registry = new SchemaRegistry(db);
  await registry.createCollection({ slug: "posts", label: "Posts", urlPattern: "/posts/{slug}" });
  await registry.createField("posts", { slug: "title", label: "Title", type: "string" });
  await registry.createField("posts", { slug: "content", label: "Content", type: "portableText" });
  const content = new ContentRepository(db);
  const siteOptions = new OptionsRepository(db);
  await siteOptions.set("site:url", SITE);
  await siteOptions.set("site:title", "Example News");

  const plugin = createNewsletterPlugin(
    {
      newsletters: [
        { id: "weekly", name: "Weekly round-up" },
        { id: "extra", name: "Extra" },
      ],
      privacyUrl: "/privacy",
      ...options,
    },
    {
      transports: [sesTransport(), postmarkTransport(), resendTransport()],
      now: () => clock.now,
      ...(store ? { subscriberStore: store } : {}),
    },
  );
  const emdash = await EmDashRuntime.create({
    // EmDash keeps one database for each entrypoint name in a process, so each site is given its own.
    config: { database: { entrypoint: `emdash/db/sqlite#${sites}`, config: { url }, type: "sqlite" } },
    plugins: [plugin],
    createDialect,
    createStorage: null,
    sandboxEnabled: false,
    sandboxedPluginEntries: [],
    createSandboxRunner: null,
  });
  // The runtime has its own connection to the same file.
  closeAfter(async () => {
    await emdash.shutdown();
    await emdash.db.destroy();
  });
  const access = createSettingsAccess(siteOptions, PLUGIN_ID, plugin.admin.settingsSchema);
  const chosen = {
    transport: provider,
    fromAddress: "news@example.com",
    fromName: "Example News",
    testAddress: TEST_ADDRESS,
    postalAddress: POSTAL_ADDRESS,
    contactDetails: CONTACT,
    ...Object.assign({}, ...Object.values(PROVIDER_SETTINGS)),
    ...settings,
  };
  for (const [key, value] of Object.entries(chosen)) if (value !== undefined) await access.set(key, value);

  const user = { id: "admin-1", email: ADMIN_EMAIL, name: "Admin", role: 50 };
  const now = new Date().toISOString();
  // Signed in, but not an admin.
  const editor = { id: "editor-1", email: "editor@example.com", name: "Editor", role: 40 };
  for (const person of [user, editor]) {
    await db.insertInto("users").values({ ...person, email_verified: 1, created_at: now, updated_at: now }).execute();
  }

  /** An API token of the admin's, as made in the admin. */
  async function token(scopes) {
    const { raw, hash, prefix } = generatePrefixedToken("ec_pat_");
    const id = crypto.randomUUID();
    await db
      .insertInto("_emdash_api_tokens")
      .values({ id, name: id, token_hash: hash, prefix, user_id: user.id, scopes: JSON.stringify(scopes), expires_at: null })
      .execute();
    return raw;
  }

  /** A request as it arrives at the site, through EmDash's auth middleware to the given route. */
  async function arrive(route, path, { method = "POST", headers = {}, body, signedIn = false, params = {} }) {
    const id = signedIn === "editor" ? editor.id : user.id;
    const request = new Request(new URL(path, SITE), { method, headers, ...(body === undefined ? {} : { body }) });
    const locals = { emdash };
    const session = { get: async () => (signedIn ? { id } : undefined), set() {}, destroy() {} };
    const context = { url: new URL(request.url), request, locals, session, cookies: { get: () => undefined } };
    return onRequest(context, () => route[method]({ params, request, locals, url: context.url }));
  }

  /** A request to one of the plugin's routes. `path` is the route name and any query. */
  const request = (path, options = {}) =>
    arrive(pluginRoute, `/_emdash/api/plugins/${PLUGIN_ID}/${path}`, {
      ...options,
      params: { pluginId: PLUGIN_ID, path: path.split("?")[0] },
    });

  /** A browser posting a form on the site. */
  const browserPost = (path, fields) =>
    request(path, {
      headers: { "content-type": "application/x-www-form-urlencoded", origin: SITE },
      body: new URLSearchParams(fields).toString(),
    });

  const redirectOf = (response) => {
    assert.equal(response.status, 303);
    return response.headers.get("location");
  };

  /** The signup form on a page of the site. A newsletter is sent only if its box was ticked. */
  const signupForm = async (email, newsletters = ["weekly"], extra = []) =>
    redirectOf(
      await browserPost("signup-form", [["email", email], ...newsletters.map((id) => ["newsletter", id]), ...extra]),
    );

  /** What EmDash gives a page of the site: the public plugin routes, called in-process. */
  const locals = {
    emdash: {
      handlePublicPluginApiRoute: async (pluginId, method, path, asked) =>
        emdash.getPluginRouteMeta(pluginId, path)?.public === true
          ? emdash.handlePluginApiRoute(pluginId, method, path, asked)
          : { success: false, error: { code: "NOT_FOUND", message: "Plugin route not found" } },
    },
  };
  /** What a page showing the signup form is given. */
  const signupNotice = () => newsletterSignupNotice(locals, new URL(SITE));

  /** Opening a link of the site's newsletter page, as a browser does. */
  const open = async (link) => {
    const response = await newsletterPage({ url: new URL(link), locals });
    const html = await response.text();
    const buttons = [...html.matchAll(/<form method="post" action="([^"]+)">(.*?)<\/form>/g)].map(([, action, inner]) => ({
      label: inner.match(/<button[^>]*>(.*?)<\/button>/)[1],
      async press() {
        const path = unescape(action).split(`/_emdash/api/plugins/${PLUGIN_ID}/`)[1];
        const fields = [...inner.matchAll(/name="([^"]+)" value="([^"]*)"/g)].map(([, name, value]) => [name, value]);
        return redirectOf(await browserPost(path, fields));
      },
    }));
    return { status: response.status, html, buttons };
  };

  /** Presses the button on the page at `link` whose label contains `label`. */
  const press = async (link, label) => {
    const page = await open(link);
    const button = page.buttons.find((b) => b.label.includes(label));
    assert.ok(button, `no "${label}" button on the page: ${page.html}`);
    return button.press();
  };

  const emails = (to) => inbox.filter((message) => !to || message.to === to);
  const lastTo = (to) => {
    const message = emails(to).at(-1);
    assert.ok(message, `nothing was sent to ${to}`);
    return message;
  };

  /** Signs up and confirms from the email that arrives. */
  async function subscribe(email, newsletters = ["weekly"]) {
    assert.equal(await signupForm(email, newsletters), "/newsletter?result=check-email");
    assert.equal(await press(linkIn(lastTo(email), "token"), "Confirm"), "/newsletter?result=confirmed");
  }

  /** A signed-in admin using one of the plugin's admin pages. */
  async function admin(page, action_id, value, { type = "block_action" } = {}) {
    const response = await request("admin", {
      signedIn: true,
      headers: { "content-type": "application/json", "x-emdash-request": "1" },
      body: JSON.stringify({ page, type, action_id, ...(type === "form_submit" ? { values: value } : { value }) }),
    });
    const text = await response.text();
    assert.equal(response.status, 200, text);
    return JSON.parse(text).data;
  }
  const codeOf = ({ blocks }) => blocks.filter(({ type }) => type === "code").map(({ code }) => code).join("");
  const buttonsOf = ({ blocks }) => blocks.flatMap((b) => (b.type === "actions" ? b.elements : []));
  /** "Show their data" on the Subscribers page. */
  const exportData = async (address) => JSON.parse(codeOf(await admin("/subscribers", "download", { address })));

  /** Runs one of the plugin's scheduled tasks, which it must have scheduled itself. */
  async function run(name) {
    const tasks = (await sql`select task_name from _emdash_cron_tasks where plugin_id = ${PLUGIN_ID}`.execute(db)).rows;
    assert.ok(tasks.some((task) => task.task_name === name), `the plugin has not scheduled ${name}`);
    const result = await emdash.hooks.invokeCronHook(PLUGIN_ID, { name, scheduledAt: new Date(clock.now).toISOString() });
    assert.ok(result.success, String(result.error));
  }
  const purge = () => run("purge-unconfirmed");
  const sendBatch = () => run("send-roundup");

  let posts = 0;
  /** Publishes a post, then previews and approves it in the admin. Returns the send's id. */
  async function approveRoundup({ newsletter = "weekly", title = "This week" } = {}) {
    const post = await content.create({
      type: "posts",
      slug: `week-${++posts}`,
      status: "published",
      data: { title, content: [block("The news of the week")] },
      publishedAt: new Date(clock.now).toISOString(),
    });
    const preview = await admin("/roundup", "preview", { post: post.id, newsletter }, { type: "form_submit" });
    const approve = buttonsOf(preview).find((b) => b.action_id === "approve");
    assert.ok(approve, `approval is not offered: ${JSON.stringify(preview.blocks)}`);
    const done = await admin("/roundup", "approve", approve.value);
    assert.equal(done.toast.type, "success", done.toast.message);
    return { post: post.id, id: `${newsletter}.${post.id}` };
  }
  /** Approves a round-up and runs the scheduled task until it has gone. Returns what it delivered. */
  async function sendRoundup(choice) {
    const before = inbox.length;
    const send = await approveRoundup(choice);
    for (let i = 0; i < 10 && (await sendStatus(send.id)) === "sending"; i++) await sendBatch();
    assert.equal(await sendStatus(send.id), "sent");
    return inbox.slice(before);
  }

  /** The plugin's documents in the site's database. */
  const documents = async (collection) =>
    (
      await sql`select id, data from _plugin_storage where plugin_id = ${PLUGIN_ID} and collection = ${collection}`.execute(db)
    ).rows.map(({ id, data }) => ({ id, data: JSON.parse(data) }));
  const sendStatus = async (id) => (await documents("sends")).find((send) => send.id === id)?.data.status;

  /** Every row of every table of the site's database, as one string. */
  async function dump() {
    const tables = (await sql`select name from sqlite_master where type = 'table'`.execute(db)).rows;
    const rows = [];
    for (const { name } of tables) {
      if (name.startsWith("sqlite_") || name.startsWith("_emdash_fts")) continue;
      rows.push(name, JSON.stringify((await sql`select * from ${sql.table(name)}`.execute(db)).rows));
    }
    return rows.join("\n");
  }

  /** Delivers a service's report to the public route. Returns the status it is answered with. */
  async function report(from, type, address, options) {
    const { body, headers } = providerReport(from, type, address, clock.now, options);
    return (await request(`email-events?transport=${from}`, { headers, body })).status;
  }

  /** A mail program's one-click unsubscribe (RFC 8058): no page, no cookie, no Origin. */
  async function oneClick(message) {
    assert.equal(message.headers["List-Unsubscribe-Post"], "List-Unsubscribe=One-Click");
    const target = new URL(message.headers["List-Unsubscribe"].match(/^<(https:[^>]+)>$/)[1]);
    assert.equal(target.origin, SITE);
    const path = (target.pathname + target.search).split(`/_emdash/api/plugins/${PLUGIN_ID}/`)[1];
    const response = await request(path, {
      headers: { "content-type": "application/x-www-form-urlencoded" },
      body: "List-Unsubscribe=One-Click",
    });
    return response.status;
  }

  /** The MCP endpoint, with a token. */
  async function mcp(raw, method, params = {}) {
    const response = await arrive(mcpRoute, "/_emdash/api/mcp", {
      headers: {
        "content-type": "application/json",
        accept: "application/json, text/event-stream",
        authorization: `Bearer ${raw}`,
      },
      body: JSON.stringify({ jsonrpc: "2.0", id: 1, method, params }),
    });
    return { status: response.status, text: await response.text() };
  }
  /** The admin switching the plugin's MCP tools on. */
  async function enableMcpTools() {
    const request = new Request(`${SITE}/_emdash/api/admin/plugins/${PLUGIN_ID}/mcp`, {
      method: "PUT",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ enabled: true }),
    });
    const response = await consentRoute.PUT({ params: { id: PLUGIN_ID }, request, locals: { emdash, user } });
    assert.equal(response.status, 200, await response.text());
  }

  return {
    emdash,
    clock,
    db,
    access,
    content,
    request,
    browserPost,
    signupForm,
    signupNotice,
    open,
    press,
    emails,
    lastTo,
    subscribe,
    admin,
    codeOf,
    buttonsOf,
    exportData,
    purge,
    sendBatch,
    approveRoundup,
    sendRoundup,
    sendStatus,
    documents,
    dump,
    report,
    oneClick,
    token,
    mcp,
    enableMcpTools,
    logs: () => logged.join("\n"),
  };
}
