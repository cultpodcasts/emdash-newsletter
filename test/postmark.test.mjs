// The Postmark transport against a fake fetch: nothing here reaches Postmark. Addresses and tokens
// are made up.
import assert from "node:assert/strict";
import { test } from "node:test";
import { createNewsletterPlugin } from "@cultpodcasts/emdash-newsletter";
import { PostmarkError, postmarkTransport } from "@cultpodcasts/emdash-newsletter-postmark";
import { THUMBNAIL_HOSTS } from "../packages/core/dist/embeds.js";

const FROM = "news@example.com";
const TO = "reader@example.org";
const TOKEN = "not-a-real-server-token";
const SETTINGS = { serverToken: TOKEN };
const MESSAGE = { from: { email: FROM }, to: TO, subject: "Confirm", text: "Plain", html: "<p>Rich</p>" };

const answer = (status, body) => new Response(typeof body === "string" ? body : JSON.stringify(body), { status });

async function send({
  message = {},
  settings = {},
  response = () => answer(200, { ErrorCode: 0, Message: "OK", MessageID: "abc" }),
} = {}) {
  const calls = [];
  const signal = new AbortController().signal;
  const result = await postmarkTransport().send(
    { ...MESSAGE, ...message },
    {
      settings: { ...SETTINGS, ...settings },
      signal,
      fetch: async (url, init) => {
        calls.push({ url, init });
        return response();
      },
    },
  );
  assert.equal(calls.length, 1);
  assert.equal(calls[0].init.signal, signal);
  return { result, ...calls[0], body: JSON.parse(calls[0].init.body) };
}

test("posts one email to the transactional stream, with tracking off", async () => {
  const { result, url, init, body } = await send({ settings: { serverToken: ` ${TOKEN}\n` } });
  assert.deepEqual(result, { messageId: "abc" });
  assert.equal(url, "https://api.postmarkapp.com/email");
  assert.equal(init.method, "POST");
  assert.deepEqual(init.headers, {
    accept: "application/json",
    "content-type": "application/json",
    "x-postmark-server-token": TOKEN,
  });
  assert.deepEqual(body, {
    From: FROM,
    To: TO,
    Subject: "Confirm",
    TextBody: "Plain",
    HtmlBody: "<p>Rich</p>",
    TrackOpens: false,
    TrackLinks: "None",
    MessageStream: "outbound",
  });
});

const PICTURE = { contentId: "abc@newsletter", filename: "picture-abc.jpg", contentType: "image/jpeg", content: "/9j/" };

test("attaches pictures inline, under their content ids", async () => {
  const { body } = await send({ message: { attachments: [PICTURE] } });
  assert.deepEqual(body.Attachments, [
    { Name: "picture-abc.jpg", Content: "/9j/", ContentType: "image/jpeg", ContentID: "cid:abc@newsletter" },
  ]);
});

test("passes extra headers on", async () => {
  const headers = { "List-Unsubscribe": "<https://example.com/u>", "List-Unsubscribe-Post": "List-Unsubscribe=One-Click" };
  const { body } = await send({ message: { headers } });
  assert.deepEqual(body.Headers, [
    { Name: "List-Unsubscribe", Value: "<https://example.com/u>" },
    { Name: "List-Unsubscribe-Post", Value: "List-Unsubscribe=One-Click" },
  ]);
});

test("quotes the sender name", async () => {
  const sender = async (name) => (await send({ message: { from: { email: FROM, name } } })).body.From;
  assert.equal(await sender('The "Daily", News'), `"The \\"Daily\\", News" <${FROM}>`);
  assert.equal(await sender("A\r\nBcc: x"), `"A Bcc: x" <${FROM}>`);
  assert.equal(await sender("Nouvelles d’été"), `"Nouvelles d’été" <${FROM}>`);
  assert.equal(await sender("  "), FROM);
});

test("refuses a missing or malformed token without calling Postmark", async () => {
  const expected = { name: "PostmarkSettingsInvalid (server API token)" };
  for (const serverToken of [undefined, "", "  ", "two words", "tokén"]) {
    assert.throws(() => postmarkTransport().checkSettings({ serverToken }), expected);
    await assert.rejects(
      postmarkTransport().send(MESSAGE, {
        settings: { serverToken },
        signal: new AbortController().signal,
        fetch: () => assert.fail("called"),
      }),
      expected,
    );
  }
  assert.doesNotThrow(() => postmarkTransport().checkSettings(SETTINGS));
});

// Postmark's own message can name the address, so each refusal carries it.
const refusal = (ErrorCode) => ({ ErrorCode, Message: `Refused: ${TO} from ${FROM} with ${TOKEN}` });

for (const [title, name, status, body, code] of [
  ["wrong token", "PostmarkUnauthorized", 401, refusal(10), 10],
  ["send validation", "PostmarkSendValidation", 422, refusal(300), 300],
  ["suppressed recipient", "PostmarkInactiveRecipient", 422, refusal(406), 406],
  ["account pending", "PostmarkAccountPending", 422, refusal(412), 412],
  ["account not approved", "PostmarkAccountNotApproved", 422, refusal(413), 413],
  ["other code", "PostmarkError1300", 422, refusal(1300), 1300],
  ["rate limit", "PostmarkRateLimited", 429, "", undefined],
  ["not JSON", "PostmarkHttp502", 502, `<html>${TO}</html>`, undefined],
  ["null body", "PostmarkHttp500", 500, "null", undefined],
  ["address as a code", "PostmarkHttp422", 422, { ErrorCode: TO }, undefined],
  ["error code with a 200", "PostmarkInactiveRecipient", 200, refusal(406), 406],
]) {
  test(`Postmark error: ${title}`, async () => {
    await assert.rejects(send({ response: () => answer(status, body) }), (error) => {
      assert.ok(error instanceof PostmarkError);
      assert.equal(error.name, name);
      assert.equal(error.status, status);
      assert.equal(error.errorCode, code);
      assert.equal(error.suppressedRecipient, code === 406);
      const shown = `${error.name} ${error.message} ${error.stack} ${JSON.stringify(error)}`.toLowerCase();
      for (const private_ of [TO, FROM, TOKEN]) assert.ok(!shown.includes(private_), private_);
      return true;
    });
  });
}

test("a failed connection says so, without the underlying text, and is not retried", async () => {
  let calls = 0;
  await assert.rejects(
    send({
      response: () => {
        calls += 1;
        throw new TypeError(`fetch failed for ${TO}`);
      },
    }),
    (error) => error.name === "PostmarkUnreachable (TypeError)" && !error.message.includes(TO) && !error.cause,
  );
  assert.equal(calls, 1);
  const named = () => {
    throw Object.assign(new Error("x"), { name: TO });
  };
  await assert.rejects(send({ response: named }), { name: "PostmarkUnreachable" });
});

test("accepts a 200 without a readable body", async () => {
  assert.deepEqual((await send({ response: () => answer(200, "") })).result, {});
});

test("gives the plugin its host and an encrypted setting for the token", () => {
  const plugin = createNewsletterPlugin({}, { transports: [postmarkTransport()] });
  assert.deepEqual(plugin.allowedHosts, ["api.postmarkapp.com", ...THUMBNAIL_HOSTS]);
  assert.equal(plugin.admin.settingsSchema.postmark_serverToken.type, "secret");
});

test("newsletters go on a broadcast stream, never the transactional one", async () => {
  const stream = async (settings) => (await send({ message: { newsletter: true }, settings })).body.MessageStream;
  assert.equal(await stream({}), "broadcast");
  assert.equal(await stream({ broadcastStream: " weekly-news " }), "weekly-news");
  for (const broadcastStream of ["outbound", "two words"]) {
    await assert.rejects(stream({ broadcastStream }), { name: "PostmarkSettingsInvalid (broadcast stream)" });
  }
  assert.equal(postmarkTransport().newsletters, true);
});

test("only refusals of the token, account, sender or stream, and rate limits, may be tried again", async () => {
  for (const [status, body, retryable] of [
    [401, { ErrorCode: 10 }, true],
    [429, {}, true],
    [422, { ErrorCode: 405 }, true],
    [422, { ErrorCode: 413 }, true],
    ...[400, 401, 412, 1226, 1235, 1236, 1480].map((ErrorCode) => [422, { ErrorCode }, true]),
    [422, { ErrorCode: 406 }, false],
    [422, { ErrorCode: 300 }, false],
    [500, {}, false],
  ]) {
    await assert.rejects(send({ response: () => answer(status, body) }), (error) => error.retryable === retryable);
  }
});
