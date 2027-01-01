// The Round-up admin page through EmDash's PluginManager, with a real posts collection in an
// in-memory database. The fake transport sends nothing. EmDash's HTTP layer, which asks for a
// signed-in admin and the CSRF header, is not part of PluginManager.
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
import { renderPortableText } from "../packages/core/dist/portable-text.js";

const SITE = "https://news.example.com";
const TESTER = "editor@example.org";
process.env.EMDASH_ENCRYPTION_KEY = `emdash_enc_v1_${Buffer.from(crypto.getRandomValues(new Uint8Array(32))).toString("base64url")}`;

const span = (text, marks = []) => ({ _type: "span", _key: crypto.randomUUID(), text, marks });
const para = (children, extra = {}) => ({ _type: "block", _key: crypto.randomUUID(), style: "normal", markDefs: [], children, ...extra });
const BODY = [
  para([span("This week")], { style: "h2" }),
  para([span("A "), span("bold <claim>", ["strong"]), span(" and a "), span("source", ["l1"])], {
    markDefs: [{ _type: "link", _key: "l1", href: "/sources" }],
  }),
  { _type: "image", _key: "i", asset: { _ref: "x" } },
];

const SETTINGS = { fromAddress: "news@example.com", testAddress: TESTER, postalAddress: "1 Example Street", contactDetails: "hello@example.com" };

async function site({ settings = SETTINGS, transport, siteUrl = SITE, body = BODY } = {}) {
  const fake = transport ?? createFakeTransport();
  const logs = [];
  const db = new Kysely({ dialect: createDialect({ url: ":memory:" }) });
  await runMigrations(db);
  const registry = new SchemaRegistry(db);
  await registry.createCollection({ slug: "posts", label: "Posts", urlPattern: "/posts/{slug}" });
  await registry.createField("posts", { slug: "title", label: "Title", type: "string" });
  await registry.createField("posts", { slug: "content", label: "Content", type: "portableText" });
  const content = new ContentRepository(db);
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

  const plugin = createNewsletterPlugin({}, { transports: [fake] });
  const record = (level) => (message, data) => logs.push(`${level} ${message} ${JSON.stringify(data)}`);
  const handler = plugin.routes.admin.handler;
  // PluginManager has no site URL or name, so content has no public URL; the EmDash runtime has both.
  plugin.routes.admin.handler = (ctx) =>
    handler({
      ...ctx,
      content: { ...ctx.content, getPublicUrl: async () => `${siteUrl}/posts/week-1` },
      site: { ...ctx.site, name: "Example News", url: siteUrl },
      url: (path) => siteUrl + path,
      log: { debug: record("debug"), info: record("info"), warn: record("warn"), error: record("error") },
    });
  const manager = new PluginManager({ db });
  manager.register(plugin);
  await manager.activate(PLUGIN_ID);
  const access = createSettingsAccess(new OptionsRepository(db), PLUGIN_ID, plugin.admin.settingsSchema);
  for (const [key, value] of Object.entries(settings)) await access.set(key, value);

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
  const choice = { post: published.id, newsletter: "weekly" };
  const subscribers = new PluginStorageRepository(db, PLUGIN_ID, "subscribers", plugin.storage.subscribers.indexes);
  return {
    fake,
    logs,
    plugin,
    admin,
    published,
    draft,
    subscribers,
    content,
    sends: new PluginStorageRepository(db, PLUGIN_ID, "sends", plugin.storage.sends.indexes),
    load: () => admin({ type: "page_load", page: "/roundup" }),
    preview: (values = choice) => admin({ type: "form_submit", action_id: "preview", values }),
    sendTest: (value = choice) => admin({ type: "block_action", action_id: "send_test", value }),
  };
}

const find = (response, type) => response.blocks.find((block) => block.type === type);

test("the admin page offers published posts only", async () => {
  const s = await site();
  assert.deepEqual(s.plugin.admin.pages, [
    { path: "/roundup", label: "Round-up" },
    { path: "/subscribers", label: "Subscribers" },
    { path: "/suppressions", label: "Suppressions" },
  ]);
  assert.ok(s.plugin.capabilities.includes("content:read"));
  const form = find(await s.load(), "form");
  assert.deepEqual(form.fields[0].options.map((o) => o.value), [s.published.id]);
});

test("preview shows the email and sends nothing", async () => {
  const s = await site();
  const response = await s.preview();
  const { code } = find(response, "code");
  assert.ok(code.includes("A bold <claim> and a source (https://news.example.com/sources)"));
  // A link too long for the line moves to the next one, whole.
  assert.ok(code.includes("Unsubscribe from Weekly round-up:\nhttps://news.example.com/newsletter?unsubscribe=u1.test.weekly."));
  assert.match(find(response, "banner").description, /image/);
  assert.equal(s.fake.sent.length, 0);
});

// PluginManager skips EmDash's HTTP policy, so the declaration it reads is checked here.
test("the admin route is private and needs plugins:manage", async () => {
  const { admin } = (await site()).plugin.routes;
  assert.notEqual(admin.public, true);
  assert.equal(admin.permission, "plugins:manage");
});

test("the preview wraps long lines, and the email sent does not", async () => {
  const words = Array.from({ length: 60 }, (_, i) => `word${i}`).join(" ");
  const s = await site({
    body: [para([span(words)]), para([span(words)], { listItem: "bullet", level: 1 }), para([span(words)], { style: "blockquote" })],
  });
  const lines = find(await s.preview(), "code").code.split("\n");
  for (const line of lines) assert.ok(line.length <= 72 || !line.trim().includes(" ") || line.includes("https://"), line);
  assert.ok(lines.some((line) => line.startsWith("- word0 ")));
  assert.ok(lines.some((line) => line.startsWith("  word")), "list continuation is indented");
  assert.ok(lines.filter((line) => line.startsWith("> word")).length > 1, "every quoted line is marked");
  await s.sendTest();
  assert.ok(s.fake.sent[0].message.text.includes(`\n\n- ${words}\n\n> ${words}\n\n`));
});

test("a post with only images, embeds and dividers is not emailed", async () => {
  const s = await site({ body: [{ _type: "image" }, { _type: "break" }, para([span("  ")]), { _type: "video" }] });
  assert.match(find(await s.preview(), "banner").description, /no text/);
  assert.equal(find(await s.sendTest(), "banner").variant, "error");
  assert.equal(s.fake.sent.length, 0);
});

test("a test goes to the test address only, with both versions, unsubscribe links and one-click headers", async () => {
  const s = await site();
  // Nothing in the request can choose a recipient.
  const response = await s.sendTest({ post: s.published.id, newsletter: "weekly", to: "reader@example.org" });
  assert.equal(response.toast.type, "success");
  assert.equal(s.fake.sent.length, 1);
  const { message } = s.fake.sent[0];
  assert.equal(message.to, TESTER);
  assert.equal(message.newsletter, true);
  assert.equal(message.subject, "[Test] Weekly summary");
  assert.match(message.headers["List-Unsubscribe"], /^<https:\/\/news\.example\.com\/_emdash\/api\/plugins\/.*u1\.test\.weekly\./);
  assert.equal(message.headers["List-Unsubscribe-Post"], "List-Unsubscribe=One-Click");
  for (const part of [message.text, message.html]) {
    assert.ok(part.includes("?unsubscribe=u1.test.weekly."), "this newsletter");
    assert.ok(part.includes("?unsubscribe=u1.test._all."), "all newsletters");
    assert.ok(part.includes("Sent by Example News, 1 Example Street. Contact: hello@example.com"), part);
    assert.ok(part.includes("https://news.example.com/posts/week-1"));
  }
  assert.ok(message.html.includes("<strong>bold &lt;claim&gt;</strong>"));
  assert.ok(message.html.includes("prefers-color-scheme:dark"));
  assert.ok(message.html.includes('name="viewport"'));
  assert.ok(!message.html.includes("<img"));
  assert.equal((await s.subscribers.query({})).items.length, 0);
});

test("a draft, an unknown post or an unknown newsletter is never emailed", async () => {
  const s = await site();
  for (const value of [
    { post: s.draft.id, newsletter: "weekly" },
    { post: "nothing", newsletter: "weekly" },
    { post: s.published.id, newsletter: "other" },
    null,
  ]) {
    const response = await s.sendTest(value);
    assert.equal(find(response, "banner").variant, "error");
  }
  assert.equal(s.fake.sent.length, 0);
});

test("a test is refused without a test address, or through a transport that does not do newsletters", async () => {
  const none = await site({ settings: { fromAddress: "news@example.com" } });
  assert.match((await none.sendTest()).toast.message, /test address/);
  assert.equal(none.fake.sent.length, 0);

  const transport = createFakeTransport({ newsletters: false });
  const signupOnly = await site({ transport });
  assert.match((await signupOnly.sendTest()).toast.message, /not set up for newsletters/);
  assert.equal(transport.sent.length, 0);

  const unset = await site({ settings: { testAddress: TESTER } });
  assert.match((await unset.sendTest()).toast.message, /from address/);
});

test("a failed test send names the kind of error and logs no address", async () => {
  const s = await site();
  s.fake.failing = true;
  const response = await s.sendTest();
  assert.equal(response.toast.type, "error");
  assert.ok(s.logs.some((line) => line.includes("newsletter test send failed")));
  assert.ok(!s.logs.join().includes(TESTER));
});

test("Portable Text becomes nested lists, quotes and code, and unsafe links are dropped", () => {
  const item = (text, listItem, level) => para([span(text)], { listItem, level });
  const { html, text, omitted } = renderPortableText(
    [
      item("one", "bullet", 1),
      item("inner", "number", 2),
      item("two", "bullet", 1),
      item("first", "number", 1),
      para([span("said", ["bad"])], { style: "blockquote", markDefs: [{ _type: "link", _key: "bad", href: "javascript:alert(1)" }] }),
      { _type: "code", code: "<script>" },
      { _type: "video" },
      { _type: "video" },
    ],
    { url: (path) => SITE + path, articleUrl: "" },
  );
  assert.equal(
    html,
    "<ul><li>one<ol><li>inner</li></ol></li><li>two</li></ul><ol><li>first</li></ol>" +
      "<blockquote>said</blockquote><pre>&lt;script&gt;</pre><p><em>Part of this article is only on the website.</em></p>",
  );
  assert.equal(text, "- one\n  1. inner\n- two\n\n1. first\n\n> said\n\n<script>\n\n[Part of this article is only on the website.]");
  assert.deepEqual(omitted, ["video"]);
});

const FILE = "/_emdash/api/media/file";
const picture = (url, extra = {}) => ({ _type: "image", _key: crypto.randomUUID(), asset: { _ref: "01ABC", url }, ...extra });
const render = (blocks) => renderPortableText(blocks, { url: (path) => SITE + path, articleUrl: `${SITE}/posts/week-1` });

test("the post's images are in both versions of the email, with alt text, caption and link", async () => {
  const s = await site({
    body: [
      para([span("Words")]),
      picture(`${FILE}/01AAA.jpg`, { alt: 'A "court" <room>', caption: "Outside & in", width: 1600, height: 900 }),
      picture(`${FILE}/01BBB.png`, { link: "/sources" }),
    ],
  });
  const banners = (await s.preview()).blocks.filter((block) => block.type === "banner");
  assert.equal(banners.find(({ title }) => title === "Left out of the email"), undefined);
  assert.match(banners.find(({ title }) => title === "Images").description, /^2 images are loaded.*Without alt text: 1\./);
  await s.sendTest();
  const { html, text } = s.fake.sent[0].message;
  assert.ok(
    html.includes(
      `<img src="${SITE}${FILE}/01AAA.jpg" alt="A &quot;court&quot; &lt;room&gt;" width="568" style="display:block;max-width:100%;height:auto;border:0">` +
        `<p class="caption">Outside &amp; in</p>`,
    ),
    html,
  );
  assert.ok(html.includes(`<a href="${SITE}/sources"><img src="${SITE}${FILE}/01BBB.png" alt="" style=`), html);
  assert.ok(text.includes(`[Image: A "court" <room>]\nOutside & in\n\n[Image] (${SITE}/sources)`), text);
});

test("an image is linked only as a plain https file of the website", () => {
  const src = (block) => /<img src="([^"]*)"/.exec(render([block]).html)?.[1];
  assert.equal(src(picture(`${FILE}/a.jpg#t=1`)), `${SITE}${FILE}/a.jpg`);
  assert.equal(src(picture(`${SITE}${FILE}/a.jpg`)), `${SITE}${FILE}/a.jpg`);
  assert.equal(src(picture('/pictures/a b".jpg')), `${SITE}/pictures/a%20b%22.jpg`);
  // Without a stored address, from the file name, never from a bare media id.
  assert.equal(src({ _type: "image", asset: { _ref: "01ABC", meta: { storageKey: "01KEY.webp" } } }), `${SITE}${FILE}/01KEY.webp`);
  assert.equal(src({ _type: "image", asset: { _ref: "01KEY.webp" } }), `${SITE}${FILE}/01KEY.webp`);
  assert.equal(src({ _type: "image", asset: { id: "01ABC", src: `${FILE}/a.jpg` } }), `${SITE}${FILE}/a.jpg`);
  assert.equal(src(picture(`${FILE}/A.JPEG?`)), `${SITE}${FILE}/A.JPEG`);
  assert.equal(src(picture(`${FILE}/a%2Ejpg`)), `${SITE}${FILE}/a%2Ejpg`);
  for (const url of [
    "javascript:alert(1)",
    "data:image/png;base64,AAAA",
    "http://news.example.com/a.jpg",
    "https://other.example.net/a.jpg",
    "https://news.example.com.evil.net/a.jpg",
    "https://user@news.example.com/a.jpg",
    "//other.example.net/a.jpg",
    "/\\other.example.net/a.jpg",
    "/\t/other.example.net/a.jpg",
    "a.jpg",
    `${FILE}/a.jpg?reader=1`,
    `${FILE}/a.svg`,
    `${FILE}/a%2Esvg`,
    `${FILE}/a.%73vg`,
    `${FILE}/a.svg/`,
    `${FILE}/a.jpg/`,
    `${FILE}/a%E0.jpg`,
    `${FILE}/.jpg`,
    "/",
    "/posts/week-1",
    "/pictures/a.jpg/../../sign-out",
    "",
  ]) {
    const { html, text, omitted, images } = render([picture(url)]);
    assert.ok(!html.includes("<img"), url);
    assert.deepEqual([omitted, images.count], [["image"], 0], url);
    assert.ok(text.includes("Part of this article is only on the website."), url);
  }
  // An unsafe link is dropped, and the image kept.
  assert.ok(render([picture(`${FILE}/a.jpg`, { link: { href: "javascript:alert(1)" } })]).html.startsWith('<div class="image"><img '));
});

test("an image is no wider than the email or stretched to it, and a gallery's images are each included", () => {
  const width = (extra) => / width="(\d+)"/.exec(render([picture(`${FILE}/a.jpg`, extra)]).html)[1];
  // None stored, none said: a small picture is not stretched.
  const unsized = render([picture(`${FILE}/a.jpg`)]).html;
  assert.ok(!unsized.includes("width=\"") && unsized.includes("max-width:100%"), unsized);
  assert.equal(width({ width: 2000 }), "568");
  assert.equal(width({ width: 320 }), "320");
  assert.equal(width({ width: 2000, displayWidth: 200 }), "200");
  assert.ok(!render([picture(`${FILE}/a.jpg`, { width: '1"><script>' })]).html.includes("<script>"));
  const gallery = { _type: "gallery", images: [picture(`${FILE}/a.jpg`), picture("https://other.example.net/b.jpg")] };
  const { images, omitted } = render([gallery]);
  assert.deepEqual([images, omitted], [{ count: 1, withoutAlt: 1 }, ["gallery"]]);
});

test("approval holds the previewed images: a changed one refuses it, and an approved copy keeps them", async () => {
  const body = [para([span("Words")]), picture(`${FILE}/01AAA.jpg`)];
  const s = await site({ body });
  const change = () =>
    s.content.update("posts", s.published.id, {
      data: { title: "Weekly summary", content: [body[0], picture(`${FILE}/01BBB.jpg`)] },
    });
  const approval = async () =>
    find(await s.preview(), "actions").elements.find(({ action_id }) => action_id === "approve").value;
  const approve = (value) => s.admin({ type: "block_action", action_id: "approve", value });

  const stale = await approval();
  await change();
  assert.match((await approve(stale)).toast.message, /changed since that preview/);
  await approve(await approval());
  await s.content.update("posts", s.published.id, { data: { title: "Weekly summary", content: [body[0]] } });
  const [{ data }] = (await s.sends.query({})).items;
  assert.ok(data.approved.content.html.includes(`${SITE}${FILE}/01BBB.jpg`));
});

test("an image's alt text is the block's, or else the file's", () => {
  const alt = (block) => / alt="([^"]*)"/.exec(render([block]).html)[1];
  const asset = { _ref: "01ABC", url: `${FILE}/a.jpg`, alt: "From the file" };
  assert.equal(alt({ _type: "image", asset }), "From the file");
  assert.equal(alt({ _type: "image", asset, alt: "From the post" }), "From the post");
  assert.deepEqual(render([{ _type: "image", asset }]).images, { count: 1, withoutAlt: 0 });
});
