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
import { builtinSubscribers } from "../packages/core/dist/builtin-subscribers.js";
import { resolveOptions } from "../packages/core/dist/options.js";
import { renderPortableText } from "../packages/core/dist/portable-text.js";
import { openVaults } from "../packages/core/dist/vault.js";
import { THUMBNAIL_HOSTS } from "../packages/core/dist/embeds.js";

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

async function site({ settings = SETTINGS, transport, siteUrl = SITE, body = BODY, web, library, resizePicture, now, sendWrite } = {}) {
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

  const plugin = createNewsletterPlugin({}, { transports: [fake], ...(resizePicture ? { resizePicture } : {}), ...(now ? { now } : {}) });
  const record = (level) => (message, data) => logs.push(`${level} ${message} ${JSON.stringify(data)}`);
  const handler = plugin.routes.admin.handler;
  // PluginManager has no site URL or name, so content has no public URL; the EmDash runtime has both.
  plugin.routes.admin.handler = (ctx) =>
    handler({
      ...ctx,
      content: { ...ctx.content, getPublicUrl: async () => `${siteUrl}/posts/week-1` },
      site: { ...ctx.site, name: "Example News", url: siteUrl },
      url: (path) => siteUrl + path,
      // In place of EmDash's, which would go to the internet and need a storage backend.
      ...(web ? { http: { fetch: web } } : {}),
      media: library ?? usual(),
      // Runs in place of the write of a send, and gives what it answered.
      ...(sendWrite ? { storage: { ...ctx.storage, sends: withWrite(ctx.storage.sends, sendWrite) } } : {}),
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
    pictures: new PluginStorageRepository(db, PLUGIN_ID, "pictures", plugin.storage.pictures.indexes),
    load: () => admin({ type: "page_load", page: "/roundup" }),
    buttons: (response) => response.blocks.filter(({ type }) => type === "actions").flatMap(({ elements }) => elements),
    preview: (values = choice) => admin({ type: "form_submit", action_id: "preview", values }),
    sendTest: (value = choice) => admin({ type: "block_action", action_id: "send_test", value }),
  };
}

const withWrite = (collection, compareAndSet) =>
  new Proxy(collection, {
    get: (target, key) => (key === "compareAndSet" ? compareAndSet : target[key]?.bind(target)),
  });

/** A library holding the file that {@link picture} names. */
function usual() {
  const away = outside();
  away.put("01ABC");
  return away.library;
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
const bytesOf = (value) => [...value].map((c) => c.charCodeAt(0));
/** A JPEG segment: its marker, then its length and what it holds. */
const segment = (marker, text) => [0xff, marker, (text.length + 2) >> 8, (text.length + 2) & 255, ...bytesOf(text)];
/** An Exif segment saying the picture is turned a quarter, with more that it should not give away. */
const EXIF = "Exif\0\0MM\0*\0\0\0\x08\0\x01\x01\x12\0\x03\0\0\0\x01\0\x06\0\0\0\0\0\0GPS-51.5";
/** A JPEG with metadata, and something after its end. `data` stands for the picture. */
const jpeg = (data = "pixels") =>
  new Uint8Array([
    0xff, 0xd8,
    ...segment(0xe0, "JFIF\0\x01\x02"),
    ...segment(0xe1, EXIF),
    ...segment(0xfe, "taken by Ada"),
    ...segment(0xda, "\x01\x01\0\0?\0"),
    ...bytesOf(data),
    0xff, 0xd9,
    ...bytesOf("motion photo"),
  ]);
const JPEG = jpeg();
const held = (attachment) => Buffer.from(attachment.content, "base64").toString("latin1");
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
  assert.match(banners.find(({ title }) => title === "Images").description, /^2 images are attached to each email.*Without alt text: 1\./);
  await s.sendTest();
  const { html, text, attachments } = s.fake.sent[0].message;
  const cid = `cid:${attachments[0].contentId}`;
  assert.ok(
    html.includes(
      `<img src="${cid}" alt="A &quot;court&quot; &lt;room&gt;" width="568" style="display:block;max-width:100%;height:auto;border:0">` +
        `<p class="caption">Outside &amp; in</p>`,
    ),
    html,
  );
  assert.ok(html.includes(`<a href="${SITE}/sources"><img src="${cid}" alt="" style=`), html);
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
  const away = outside();
  away.put("first", jpeg("first"));
  away.put("second", jpeg("second"));
  const of = (id) => ({ _type: "image", _key: id, asset: { _ref: id, url: `${FILE}/${id}.jpg` } });
  const body = [para([span("Words")]), of("first")];
  const s = await site({ body, ...away });
  const change = () =>
    s.content.update("posts", s.published.id, { data: { title: "Weekly summary", content: [body[0], of("second")] } });
  const approval = async () =>
    find(await s.preview(), "actions").elements.find(({ action_id }) => action_id === "approve").value;
  const approve = (value) => s.admin({ type: "block_action", action_id: "approve", value });

  const stale = await approval();
  await change();
  assert.match((await approve(stale)).toast.message, /changed since that preview/);
  await approve(await approval());
  await s.content.update("posts", s.published.id, { data: { title: "Weekly summary", content: [body[0]] } });
  const [{ data }] = (await s.sends.query({})).items;
  const [kept] = data.approved.pictures;
  assert.ok(data.approved.content.html.includes(`cid:${kept.contentId}`));
  const [{ data: copy }] = (await s.pictures.query({ limit: 10 })).items;
  assert.ok(Buffer.from(copy.content, "base64").includes("second"));
});

test("an image's alt text is the block's, or else the file's", () => {
  const alt = (block) => / alt="([^"]*)"/.exec(render([block]).html)[1];
  const asset = { _ref: "01ABC", url: `${FILE}/a.jpg`, alt: "From the file" };
  assert.equal(alt({ _type: "image", asset }), "From the file");
  assert.equal(alt({ _type: "image", asset, alt: "From the post" }), "From the post");
  assert.deepEqual(render([{ _type: "image", asset }]).images, { count: 1, withoutAlt: 0 });
});

/* Videos and social posts (cultpodcasts/freedomtimes#342). */

const ARTICLE = `${SITE}/posts/week-1`;

/** The media library, and what the providers answer. `asked` gets every address fetched. */
function outside({ bluesky = {}, down = false, bytes = JPEG } = {}) {
  const asked = [];
  const files = new Map();
  let made = 0;
  /** Puts a file in the library, or replaces the one of that id. */
  const put = (id, data = JPEG, width = 480) =>
    files.set(id, { id, url: `/_emdash/api/media/asset/${id}/${id}.jpg`, width, size: data.byteLength, data });
  return {
    put,
    asked,
    files,
    web: async (address) => {
      asked.push(address);
      if (down) return new Response("", { status: 500 });
      if (address.startsWith("https://vimeo.com/api/oembed.json")) return Response.json({ thumbnail_url: "https://i.vimeocdn.com/video/1_640" });
      if (address.startsWith("https://public.api.bsky.app/")) return Response.json({ thread: { post: bluesky } });
      return new Response(bytes);
    },
    library: {
      get: async (id) => files.get(id) ?? null,
      readBytes: async (id, { maxBytes }) => {
        const file = files.get(id);
        if (!file || file.size > maxBytes) throw new Error("cannot be read");
        return { bytes: file.data };
      },
      upload: async (filename, contentType, data) => {
        const mediaId = `media${++made}`;
        put(mediaId, new Uint8Array(data));
        return { mediaId, storageKey: `${mediaId}.jpg`, url: `${FILE}/${mediaId}.jpg` };
      },
      delete: async (id) => files.delete(id),
    },
  };
}

const words = para([span("The first words")]);
const youtube = { _type: "youtube", id: "https://youtu.be/dQw4w9WgXcQ", title: "A film" };

test("a video shows as the website's own copy of its thumbnail, linking to the article, copied once", async () => {
  const away = outside();
  const s = await site({ body: [words, youtube], ...away });
  const banners = (await s.preview()).blocks.filter(({ type }) => type === "banner");
  assert.match(JSON.stringify(banners), /picture linking to the article: 1\. As a link only, having no picture that can be attached: 0\./);
  await s.sendTest();
  const { html, text } = s.fake.sent[0].message;
  const [attached] = s.fake.sent[0].message.attachments;
  assert.ok(html.includes(`<a href="${ARTICLE}"><img src="cid:${attached.contentId}" alt="Video on YouTube: A film" width="480"`), html);
  assert.ok(html.includes(`<a href="${ARTICLE}">Video on YouTube: A film</a>`));
  assert.ok(text.includes(`[Video on YouTube: A film] (${ARTICLE})`));
  assert.ok(!/ytimg|youtu\.be|youtube\.com/.test(html + text), "nothing of the host's is in the email");
  assert.deepEqual(away.asked, ["https://i.ytimg.com/vi/dQw4w9WgXcQ/hqdefault.jpg"]);
  // Deleted from the library: copied again.
  away.files.clear();
  await s.preview();
  assert.equal(away.asked.length, 2);
  assert.equal(away.files.size, 1);
});

test("a Vimeo video and a Bluesky post with a picture are copied too", async () => {
  const away = outside({ bluesky: { embed: { images: [{ thumb: "https://cdn.bsky.app/img/1@jpeg" }] } } });
  const body = [
    words,
    { _type: "embed", url: "https://vimeo.com/12345", caption: "Talk" },
    { _type: "bluesky", id: "https://bsky.app/profile/news.example.org/post/3kabc" },
  ];
  const s = await site({ body, ...away });
  await s.sendTest();
  const { html } = s.fake.sent[0].message;
  assert.equal(html.match(/<img /g).length, 2);
  assert.ok(html.includes("Video on Vimeo: Talk") && html.includes("Post on Bluesky"));
  // Bluesky is asked again when the page previews after the test: its picture may since have been hidden.
  assert.equal(away.asked.length, 5);
  assert.equal(away.asked.filter((address) => address.includes("getPostThread")).length, 2);
  for (const address of away.asked) assert.ok(THUMBNAIL_HOSTS.includes(new URL(address).hostname), address);
});

test("with no picture to copy, there is a link naming what is there", async () => {
  const cases = [
    [{ _type: "tweet", id: "https://x.com/someone/status/1" }, {}, "Post on X"],
    [{ _type: "mastodon", id: "https://mastodon.example/@a/1" }, {}, "Post on Mastodon"],
    [{ _type: "video", asset: { url: `${FILE}/clip.mp4` } }, {}, "Video"],
    [youtube, { down: true }, "Video on YouTube: A film"],
    [youtube, { bytes: new TextEncoder().encode("<html>") }, "Video on YouTube: A film"],
    [
      { _type: "bluesky", id: "https://bsky.app/profile/a.example.org/post/3k" },
      { bluesky: { author: { labels: [{ val: "!no-unauthenticated" }] }, embed: { thumbnail: "https://video.bsky.app/t.jpg" } } },
      "Post on Bluesky",
    ],
  ];
  for (const [block, answers, name] of cases) {
    const away = outside(answers);
    const s = await site({ body: [words, block], ...away });
    await s.sendTest();
    const { html, text } = s.fake.sent[0].message;
    assert.ok(!html.includes("<img"), name);
    assert.ok(html.includes(`<p class="caption"><a href="${ARTICLE}">${name}</a></p>`), name);
    assert.ok(text.includes(`[${name}] (${ARTICLE})`), name);
    assert.equal(away.files.size, 0, name);
  }
});

test("a video's own holding picture from the media library is used, and nothing is fetched", async () => {
  const away = outside();
  away.put("still", jpeg("still"));
  away.put("film", jpeg("film"));
  const poster = (id) => ({ _ref: id, url: `${FILE}/${id}.jpg` });
  const body = [words, { _type: "embed", provider: "video", id: `${FILE}/clip.mp4`, poster: poster("still") }, { ...youtube, poster: poster("film") }];
  const s = await site({ body, ...away });
  await s.sendTest();
  const { attachments } = s.fake.sent[0].message;
  assert.deepEqual(attachments.map((a) => held(a).includes("still")), [true, false]);
  assert.deepEqual(away.asked, []);
});

/* Pictures attached to each email (cultpodcasts/freedomtimes#343). */

const photo = { _type: "image", _key: "p", asset: { _ref: "photo", url: `${FILE}/01PHOTO.jpg` }, alt: "The court" };

test("a picture is attached without its metadata, and the email fetches nothing from the website", async () => {
  const away = outside();
  away.put("photo");
  const s = await site({ body: [words, photo, { ...photo, _key: "again" }], ...away });
  await s.sendTest();
  const { html, attachments } = s.fake.sent[0].message;
  assert.equal(attachments.length, 1, "shown twice, attached once");
  const [attached] = attachments;
  assert.equal(attached.contentType, "image/jpeg");
  assert.equal(html.split(`<img src="cid:${attached.contentId}" alt="The court"`).length, 3);
  assert.ok(!html.includes("/_emdash/api/media/"), html);
  const file = held(attached);
  for (const gone of ["GPS", "Ada", "motion photo"]) assert.ok(!file.includes(gone), gone);
  for (const kept of ["JFIF", "pixels"]) assert.ok(file.includes(kept), kept);
  // Which way up it is, is still said.
  assert.ok(file.includes("Exif\0\0MM\0*\0\0\0\x08\0\x01\x01\x12\0\x03\0\0\0\x01\0\x06"));
});

test("a picture that cannot be attached is said in the preview, and the email cannot be approved", async () => {
  for (const [file, why] of [
    [null, /not in the media library/],
    [new Uint8Array(2_000_001), /over 2 MB/],
    [new TextEncoder().encode("<svg xmlns='http://www.w3.org/2000/svg'/>"), /not a JPEG/],
  ]) {
    const away = outside();
    if (file) away.put("photo", file);
    const s = await site({ body: [words, photo], ...away });
    const response = await s.preview();
    assert.match(JSON.stringify(response.blocks.filter(({ type }) => type === "banner")), why);
    assert.ok(!s.buttons(response).some((b) => b.action_id === "approve"));
    await s.sendTest();
    const { message } = s.fake.sent[0];
    assert.ok(message.html.includes("Part of this article is only on the website") && !message.attachments);
  }
});

test("a transport that cannot attach is not sent a newsletter with pictures", async () => {
  const away = outside();
  away.put("photo");
  const transport = createFakeTransport({ attachments: false });
  const s = await site({ body: [words, photo], transport, ...away });
  const response = await s.preview();
  assert.match(JSON.stringify(response.blocks), /cannot attach pictures/);
  assert.ok(!s.buttons(response).some((b) => b.action_id === "approve"));
  assert.match((await s.sendTest()).toast.message, /cannot attach pictures/);
  assert.equal(transport.sent.length, 0);
});

test("what is sent keeps the picture as approved, and the copy is deleted when the send finishes", async () => {
  const away = outside();
  away.put("photo", jpeg("as previewed"));
  const s = await site({ body: [words, photo], ...away });
  const approval = async () => s.buttons(await s.preview()).find((b) => b.action_id === "approve").value;
  const press = (action_id, value) => s.admin({ type: "block_action", action_id, value });
  const provider = builtinSubscribers(s.subscribers, resolveOptions(), { now: Date.now, vaults: await openVaults() });
  await provider.confirm((await provider.signup({ email: "reader@example.org", newsletters: ["weekly"], source: "form" })).token);

  // Replaced between the preview and the approval: preview again.
  const stale = await approval();
  away.put("photo", jpeg("as approved"));
  assert.match((await press("approve", stale)).toast.message, /changed since that preview/);
  await press("approve", await approval());
  assert.equal((await s.pictures.query({ limit: 10 })).items.length, 1);

  away.put("photo", jpeg("changed since"));
  away.files.delete("photo");
  await press("send_batch", { id: `weekly.${s.published.id}` });
  assert.equal(s.fake.sent.length, 1);
  assert.ok(held(s.fake.sent[0].message.attachments[0]).includes("as approved"));
  assert.equal((await s.sends.get(`weekly.${s.published.id}`)).status, "sent");
  assert.deepEqual((await s.pictures.query({ limit: 10 })).items, []);
});

/** A real week: 41 pictures of 7,361,113 bytes of picture between them, the largest 717 kB. */
function week() {
  const away = outside();
  const blocks = [words];
  for (let i = 0; i < 41; i++) {
    const length = i === 0 ? 717_000 : i === 40 ? 7_361_113 - 717_000 - 39 * 166_000 : 166_000;
    away.put(`p${i}`, jpeg(`${i}.`.padEnd(length, "x")));
    blocks.push({ _type: "image", _key: `k${i}`, asset: { _ref: `p${i}`, url: `${FILE}/p${i}.jpg` }, alt: `Photo ${i}` });
  }
  return { ...away, body: blocks };
}
const sizeOf = (attachment) => Buffer.from(attachment.content, "base64").length;
const total = (attachments) => attachments.reduce((sum, a) => sum + sizeOf(a), 0);
const banners = (response) => JSON.stringify(response.blocks.filter(({ type }) => type === "banner"));

/** Keeps the share of each picture that the width asked for is of 1600, as a stand-in. Not the same bytes twice. */
function resizer() {
  const asked = [];
  let call = 0;
  return {
    asked,
    resizePicture: async ({ bytes }, to) => {
      asked.push(to);
      const label = Buffer.from(bytes).toString("latin1").match(/\d+\./)[0];
      const length = Math.floor((bytes.length * to.width * to.quality) / (1600 * 100)) + (call++ % 3);
      return jpeg(label.padEnd(length, "y"));
    },
  };
}

const approveAndSend = async (s) => {
  const provider = builtinSubscribers(s.subscribers, resolveOptions(), { now: Date.now, vaults: await openVaults() });
  await provider.confirm((await provider.signup({ email: "reader@example.org", newsletters: ["weekly"], source: "form" })).token);
  const button = s.buttons(await s.preview()).find((b) => b.action_id === "approve");
  assert.ok(button, "can be approved");
  await s.admin({ type: "block_action", action_id: "approve", value: button.value });
  await s.admin({ type: "block_action", action_id: "send_batch", value: { id: `weekly.${s.published.id}` } });
};

test("pictures too large together are attached as smaller copies, all of them", async () => {
  const smaller = resizer();
  const s = await site({ ...week(), ...smaller });
  const response = await s.preview();
  assert.match(banners(response), /41 images are attached.*smaller copies are attached for: 41\./);
  await approveAndSend(s);
  assert.equal(s.fake.sent.length, 1);
  const { html, attachments } = s.fake.sent[0].message;
  assert.equal(attachments.length, 41);
  assert.equal(html.match(/<img src="cid:/g).length, 41);
  assert.ok(!html.includes("/_emdash/api/media/"));
  assert.ok(total(attachments) <= 5_000_000, String(total(attachments)));
  // What a transport is handed stays within what EmDash lets a plugin send.
  assert.ok(JSON.stringify(s.fake.sent[0].message).length < 8 * 1024 * 1024);
  assert.deepEqual([...new Set(smaller.asked.map(({ width }) => width))], [1136]);
});

test("originals past what is held at once are read again to be made smaller", async () => {
  const away = outside();
  const blocks = [words];
  for (let i = 0; i < 6; i++) {
    away.put(`p${i}`, jpeg(`${i}.`.padEnd(1_900_000, "x")));
    blocks.push({ _type: "image", _key: `k${i}`, asset: { _ref: `p${i}`, url: `${FILE}/p${i}.jpg` }, alt: `Photo ${i}` });
  }
  const reads = [];
  const { readBytes } = away.library;
  away.library.readBytes = (id, options) => (reads.push(id), readBytes(id, options));
  const s = await site({ ...away, body: blocks, ...resizer() });
  await s.sendTest();
  const { attachments } = s.fake.sent[0].message;
  assert.equal(attachments.length, 6);
  assert.ok(total(attachments) <= 5_000_000, String(total(attachments)));
  // Five are held; the sixth is read once more for each of the two smaller sizes needed.
  assert.deepEqual(reads.slice(0, 8), ["p0", "p1", "p2", "p3", "p4", "p5", "p5", "p5"]);
});

test("where a smaller size cannot be had part way, the copy already made stands", async () => {
  const away = outside();
  const blocks = [words];
  for (let i = 0; i < 6; i++) {
    away.put(`p${i}`, jpeg(`${i}.`.padEnd(2_500_000, "x")));
    blocks.push({ _type: "image", _key: `k${i}`, asset: { _ref: `p${i}`, url: `${FILE}/p${i}.jpg` }, alt: `Photo ${i}` });
  }
  const { resizePicture } = resizer();
  // The last picture has its first copy made, which does not fit, and then no smaller one.
  const failing = async (picture, to) => {
    if (to.width === 568 && Buffer.from(picture.bytes).includes("5.x")) throw new Error("no");
    return resizePicture(picture, to);
  };
  const s = await site({ ...away, body: blocks, resizePicture: async (p, to) => failing(p, to) });
  const response = await s.preview();
  assert.ok(s.buttons(response).some((b) => b.action_id === "approve"), banners(response));
  await s.sendTest();
  const { attachments } = s.fake.sent[0].message;
  assert.equal(attachments.length, 6);
  assert.ok(sizeOf(attachments[5]) > 1_000_000 && sizeOf(attachments[5]) <= 2_000_000, String(sizeOf(attachments[5])));
});

test("without a resizer, the pictures past the limit are loaded from the website", async () => {
  const s = await site(week());
  assert.match(banners(await s.preview()), /Loaded from your website when the email is opened: \d+\./);
  await approveAndSend(s);
  const { html, attachments } = s.fake.sent[0].message;
  assert.ok(total(attachments) <= 5_000_000);
  assert.equal(html.match(/<img /g).length, 41);
  assert.equal(html.match(/<img src="cid:/g).length, attachments.length);
  assert.equal(html.match(new RegExp(`<img src="${SITE}/_emdash/api/media/file/`, "g")).length, 41 - attachments.length);
});

test("a resizer that fails leaves the pictures as they were, and the rest linked", async () => {
  const s = await site({ ...week(), resizePicture: async () => Promise.reject(new Error("no")) });
  assert.match(banners(await s.preview()), /Loaded from your website/);
  assert.ok(s.logs.some((line) => line.includes("could not be resized")));
});

test("a video whose picture cannot be attached is a plain link, and does not stop approval", async () => {
  for (const bytes of [new Uint8Array(2_000_001), new TextEncoder().encode("<svg/>")]) {
    const away = outside();
    away.put("still", bytes);
    const body = [words, { ...youtube, poster: { _ref: "still", url: `${FILE}/still.jpg` } }];
    const s = await site({ body, ...away });
    const response = await s.preview();
    assert.ok(s.buttons(response).some((b) => b.action_id === "approve"));
    await s.sendTest();
    const { html, attachments } = s.fake.sent[0].message;
    assert.ok(!html.includes("<img") && !attachments && !html.includes("only on the website"), html);
  }
});

test("a thumbnail that could not be had is not asked for again for an hour", async () => {
  const away = outside({ down: true });
  let time = Date.parse("2030-01-01T00:00:00Z");
  const s = await site({ body: [words, youtube], ...away, now: () => time });
  await s.preview();
  await s.sendTest();
  assert.equal(away.asked.length, 1);
  time += 60 * 60_000;
  await s.preview();
  assert.equal(away.asked.length, 2);
});

test("no more than twenty thumbnails are copied for one post", async () => {
  const away = outside();
  const videos = Array.from({ length: 25 }, (_, i) => ({ ...youtube, _key: `v${i}`, id: `https://youtu.be/video0000${10 + i}` }));
  const s = await site({ body: [words, ...videos], ...away });
  assert.match(banners(await s.preview()), /linking to the article: 20\. As a link only, having no picture that can be attached: 5\./);
  await s.preview();
  assert.equal(away.asked.length, 20);
});

test("a Bluesky picture that has since been hidden or deleted is not sent", async () => {
  for (const later of [{ author: { labels: [{ val: "!no-unauthenticated" }] } }, null]) {
    const bluesky = { embed: { images: [{ thumb: "https://cdn.bsky.app/img/1@jpeg" }] } };
    const away = outside({ bluesky });
    const body = [words, { _type: "bluesky", id: "https://bsky.app/profile/a.example.org/post/3k" }];
    const s = await site({
      body,
      ...away,
      web: async (address) => (later === null && gone && address.includes("getPostThread") ? new Response("", { status: 400 }) : away.web(address)),
    });
    var gone = false;
    await s.sendTest();
    assert.ok(s.fake.sent[0].message.html.includes("<img"));
    gone = true;
    if (later) Object.assign(bluesky, later);
    await s.sendTest();
    assert.ok(!s.fake.sent[1].message.html.includes("<img"));
    assert.equal(away.files.size, 0);
  }
});

test("the pictures kept for an approval that fails are deleted", async () => {
  for (const sendWrite of [async () => ({ applied: false }), async () => Promise.reject(new Error("storage is down"))]) {
    const away = outside();
    away.put("photo");
    const s = await site({ body: [words, photo], sendWrite, ...away });
    const { value } = s.buttons(await s.preview()).find((b) => b.action_id === "approve");
    await s.admin({ type: "block_action", action_id: "approve", value }).catch(() => {});
    assert.deepEqual((await s.pictures.query({ limit: 10 })).items, []);
  }
});

test("other embeds are still left on the website", () => {
  const { omitted, embeds } = render([{ _type: "linkPreview", id: "https://example.org" }, { _type: "embed", url: "https://example.org/widget" }]);
  assert.deepEqual([omitted, embeds], [["linkPreview", "embed"], { pictured: 0, linked: 0 }]);
});

