// The Resend transport against a fake fetch: nothing here reaches Resend. Addresses and keys are
// made up.
import assert from "node:assert/strict";
import { test } from "node:test";
import { createNewsletterPlugin } from "@cultpodcasts/emdash-newsletter";
import { ResendError, resendTransport } from "@cultpodcasts/emdash-newsletter-resend";
import { THUMBNAIL_HOSTS } from "../packages/core/dist/embeds.js";

const FROM = "news@example.com";
const TO = "reader@example.org";
const KEY = "not-a-real-api-key";
const SETTINGS = { apiKey: KEY };
const MESSAGE = { from: { email: FROM }, to: TO, subject: "Confirm", text: "Plain", html: "<p>Rich</p>" };

const answer = (status, body) => new Response(typeof body === "string" ? body : JSON.stringify(body), { status });

async function send({ message = {}, settings = {}, response = () => answer(200, { id: "abc" }) } = {}) {
  const calls = [];
  const signal = new AbortController().signal;
  const result = await resendTransport().send(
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

/** The error a send throws, after checking it carries no address, key or text from Resend. */
async function failure(options) {
  const error = await send(options).then(
    () => assert.fail("should have thrown"),
    (e) => e,
  );
  assert.ok(error instanceof ResendError);
  for (const secret of [TO, FROM, KEY, "secret-detail"]) {
    assert.ok(!`${error.name} ${error.message} ${error.errorType}`.includes(secret));
  }
  return error;
}

test("posts one email, with the key and a User-Agent", async () => {
  const { result, url, init, body } = await send({ settings: { apiKey: ` ${KEY}\n` } });
  assert.deepEqual(result, { messageId: "abc" });
  assert.equal(url, "https://api.resend.com/emails");
  assert.equal(init.method, "POST");
  assert.deepEqual(init.headers, {
    accept: "application/json",
    authorization: `Bearer ${KEY}`,
    "content-type": "application/json",
    "user-agent": "emdash-newsletter-resend",
  });
  assert.deepEqual(body, { from: FROM, to: TO, subject: "Confirm", text: "Plain", html: "<p>Rich</p>" });
});

test("passes on the sender's name and extra headers", async () => {
  const headers = {
    "List-Unsubscribe": "<https://example.com/u>",
    "List-Unsubscribe-Post": "List-Unsubscribe=One-Click",
  };
  const { body } = await send({ message: { from: { email: FROM, name: 'The "Daily"\r\nNews\\' }, headers } });
  assert.equal(body.from, `"The \\"Daily\\" News\\\\" <${FROM}>`);
  assert.deepEqual(body.headers, headers);
  assert.ok(!("headers" in (await send({ message: { headers: {} } })).body));
});

test("an answer without an id is still a success", async () => {
  assert.deepEqual((await send({ response: () => answer(200, "not json") })).result, {});
});

test("a missing or malformed API key is refused before anything is sent", async () => {
  const transport = resendTransport();
  for (const apiKey of [undefined, "", "  ", "two words", "bad\nkey", "kéy", 42]) {
    const settings = { apiKey };
    const expected = { name: "ResendSettingsInvalid (API key)" };
    assert.throws(() => transport.checkSettings(settings), expected);
    await assert.rejects(transport.send(MESSAGE, { settings, fetch: () => assert.fail("sent") }), expected);
  }
  transport.checkSettings(SETTINGS);
});

test("names each failure without copying Resend's text", async () => {
  const cases = [
    [400, "validation_error", "ResendValidationError"],
    [401, "validation_error", "ResendInvalidApiKey"],
    [403, "validation_error", "ResendSenderNotAllowed"],
    [403, "restricted_api_key", "ResendRestrictedApiKey"],
    [429, "rate_limit_exceeded", "ResendRateLimited"],
    [429, "daily_quota_exceeded", "ResendDailyQuotaExceeded"],
    [500, "application_error", "ResendApplicationError"],
  ];
  for (const [status, type, name] of cases) {
    const body = { statusCode: status, name: type, message: `secret-detail ${TO}` };
    const error = await failure({ response: () => answer(status, body) });
    assert.deepEqual([error.name, error.status, error.errorType], [name, status, type]);
  }
});

test("an unknown error type or unreadable body is named by its status", async () => {
  for (const body of [{ name: `secret-detail ${TO}` }, { name: "toString" }, "<html>secret-detail</html>", "null"]) {
    const error = await failure({ response: () => answer(502, body) });
    assert.deepEqual([error.name, error.status, error.errorType], ["ResendHttp502", 502, undefined]);
  }
});

test("no answer is reported by the cause's kind only, and not retried", async () => {
  let calls = 0;
  const error = await resendTransport()
    .send(MESSAGE, {
      settings: SETTINGS,
      fetch: async () => {
        calls++;
        throw new TypeError(`secret-detail ${KEY}`);
      },
    })
    .then(assert.fail, (e) => e);
  assert.equal(error.name, "ResendUnreachable (TypeError)");
  assert.ok(!error.message.includes("secret-detail"));
  assert.equal(calls, 1);
});

test("the plugin accepts the transport and allows its host", () => {
  const plugin = createNewsletterPlugin({}, { transports: [resendTransport()] });
  assert.deepEqual(plugin.allowedHosts, ["api.resend.com", ...THUMBNAIL_HOSTS]);
  assert.equal(plugin.admin.settingsSchema["resend_apiKey"].type, "secret");
});

test("does not offer to send newsletters", () => {
  assert.ok(!resendTransport().newsletters);
});

test("attaches pictures inline, under their content ids", async () => {
  const picture = { contentId: "abc@newsletter", filename: "picture-abc.jpg", contentType: "image/jpeg", content: "/9j/" };
  const { body } = await send({ message: { attachments: [picture] } });
  assert.deepEqual(body.attachments, [{ filename: "picture-abc.jpg", content: "/9j/", content_id: "abc@newsletter" }]);
});

