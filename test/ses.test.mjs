// The SES transport against a fake fetch: nothing here reaches AWS. Addresses and keys are made up.
import assert from "node:assert/strict";
import { createHash, createHmac } from "node:crypto";
import { test } from "node:test";
import { SES_REGIONS, SesError, sesTransport } from "@cultpodcasts/emdash-newsletter-ses";

const FROM = "news@example.com";
const TO = "reader@example.org";
const SECRET = "not-a-real-secret-key";
const SETTINGS = { region: "eu-west-1", accessKeyId: "AKIAEXAMPLE", secretAccessKey: SECRET };
const MESSAGE = { from: { email: FROM }, to: TO, subject: "Confirm", text: "Plain", html: "<p>Rich</p>" };

const answer = (status, body, headers) =>
  new Response(typeof body === "string" ? body : JSON.stringify(body), { status, headers });

async function send({ message = {}, settings = {}, response = () => answer(200, { MessageId: "abc" }) } = {}) {
  const calls = [];
  const signal = new AbortController().signal;
  const result = await sesTransport().send(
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
  assert.equal(calls[0].init.signal, signal);
  return { result, ...calls[0], body: JSON.parse(calls[0].init.body) };
}

test("posts a SendEmail request to the region's endpoint", async () => {
  const { result, url, init, body } = await send();
  assert.deepEqual(result, { messageId: "abc" });
  assert.equal(url, "https://email.eu-west-1.amazonaws.com/v2/email/outbound-emails");
  assert.equal(init.method, "POST");
  assert.equal(init.headers["content-type"], "application/json");
  assert.deepEqual(body, {
    FromEmailAddress: FROM,
    Destination: { ToAddresses: [TO] },
    Content: {
      Simple: {
        Subject: { Data: "Confirm", Charset: "UTF-8" },
        Body: { Text: { Data: "Plain", Charset: "UTF-8" }, Html: { Data: "<p>Rich</p>", Charset: "UTF-8" } },
      },
    },
    ConfigurationOverrides: { Tracking: { ClickTrackingEnabled: "DISABLED", OpenTrackingEnabled: "DISABLED" } },
  });
});

test("signs with Signature Version 4 for the ses service", async () => {
  const { init } = await send();
  const { authorization, "x-amz-date": date } = init.headers;
  const day = date.slice(0, 8);
  // Recomputed here from the AWS description, to check what the signing library was asked to do.
  const hash = (value) => createHash("sha256").update(value).digest("hex");
  const hmac = (key, value) => createHmac("sha256", key).update(value).digest();
  const scope = `${day}/eu-west-1/ses/aws4_request`;
  const canonical = [
    "POST",
    "/v2/email/outbound-emails",
    "",
    "host:email.eu-west-1.amazonaws.com",
    `x-amz-date:${date}`,
    "",
    "host;x-amz-date",
    hash(init.body),
  ].join("\n");
  const key = [day, "eu-west-1", "ses", "aws4_request"].reduce(hmac, `AWS4${SECRET}`);
  const signature = hmac(key, ["AWS4-HMAC-SHA256", date, scope, hash(canonical)].join("\n")).toString("hex");
  assert.equal(
    authorization,
    `AWS4-HMAC-SHA256 Credential=AKIAEXAMPLE/${scope}, SignedHeaders=host;x-amz-date, Signature=${signature}`,
  );
  assert.ok(!JSON.stringify(init).includes(SECRET));
});

test("attaches pictures inline, under their content ids", async () => {
  const picture = { contentId: "abc@newsletter", filename: "picture-abc.jpg", contentType: "image/jpeg", content: "/9j/" };
  const { body } = await send({ message: { attachments: [picture] } });
  assert.deepEqual(body.Content.Simple.Attachments, [
    {
      FileName: "picture-abc.jpg",
      ContentType: "image/jpeg",
      ContentId: "abc@newsletter",
      ContentDisposition: "INLINE",
      ContentTransferEncoding: "BASE64",
      RawContent: "/9j/",
    },
  ]);
});

test("adds the configuration set and extra headers only when given", async () => {
  const { body } = await send({
    settings: { configurationSet: " staging_set " },
    message: { headers: { "X-Test": "1" } },
  });
  assert.equal(body.ConfigurationSetName, "staging_set");
  assert.deepEqual(body.Content.Simple.Headers, [{ Name: "X-Test", Value: "1" }]);
});

test("quotes an ASCII sender name and encodes any other", async () => {
  const sender = async (name) => (await send({ message: { from: { email: FROM, name } } })).body.FromEmailAddress;
  assert.equal(await sender('The "Daily", News'), `"The \\"Daily\\", News" <${FROM}>`);
  assert.equal(await sender("A\r\nBcc: x"), `"A Bcc: x" <${FROM}>`);

  const long = "Nouvelles d’été 📰 ".repeat(8).trim();
  const encoded = await sender(long);
  const words = encoded.slice(0, encoded.indexOf(" <")).split(" ");
  assert.ok(words.length > 1);
  for (const word of words) assert.ok(word.length <= 75 && /^=\?UTF-8\?B\?[A-Za-z0-9+/=]+\?=$/.test(word), word);
  assert.equal(words.map((word) => Buffer.from(word.slice(10, -2), "base64").toString("utf8")).join(""), long);
});

test("refuses missing or malformed settings without calling SES", async () => {
  await assert.rejects(
    sesTransport().send(MESSAGE, {
      settings: { region: "evil.example.com/", secretAccessKey: "", configurationSet: "a b" },
      signal: new AbortController().signal,
      fetch: () => assert.fail("called"),
    }),
    { name: "SesSettingsInvalid (region, access key id, secret access key, configuration set)" },
  );
});

const notVerified = (address) => ({
  message: `Email address is not verified. The following identities failed the check in region EU-WEST-1: ${address}`,
});
const denied = (identity) => ({
  Message: `User 'arn:aws:iam::111122223333:user/x' is not authorized to perform 'ses:SendEmail' on resource 'arn:aws:ses:eu-west-1:111122223333:identity/${identity}'`,
});
const typed = (type) => ({ "x-amzn-errortype": `${type}:http://internal.amazon.com/coral/` });

for (const [title, name, status, body, headers] of [
  ["sandbox recipient", "SesRecipientNotVerified", 400, notVerified(TO.toUpperCase()), typed("MessageRejected")],
  ["unverified sender", "SesSenderNotVerified", 400, notVerified(FROM), typed("MessageRejected")],
  ["unnamed unverified identity", "SesAddressNotVerified", 400, notVerified("..."), typed("MessageRejected")],
  ["denied recipient identity", "SesAccessDeniedForRecipient", 403, denied(TO), typed("AccessDeniedException")],
  ["denied sender identity", "SesAccessDeniedException", 403, denied("example.com"), typed("AccessDeniedException")],
  ["daily quota", "SesDailyQuotaExceeded", 400, { message: "Daily message quota exceeded" }, typed("ThrottlingException")],
  ["send rate", "SesSendRateExceeded", 400, { message: "Maximum sending rate exceeded." }, typed("ThrottlingException")],
  ["type in the body", "SesSendingPausedException", 400, { __type: "com.amazonaws.ses#SendingPausedException" }],
  ["wrong secret", "SesInvalidSignatureException", 403, { message: `no ${TO}` }, typed("InvalidSignatureException")],
  ["not JSON", "SesHttp502", 502, `<html>${TO}</html>`],
  ["address as a type", "SesHttp400", 400, { __type: TO }],
]) {
  test(`SES error: ${title}`, async () => {
    await assert.rejects(send({ response: () => answer(status, body, headers) }), (error) => {
      assert.ok(error instanceof SesError);
      assert.equal(error.name, name);
      assert.equal(error.status, status);
      const shown = `${error.name} ${error.message} ${error.stack} ${JSON.stringify(error)}`.toLowerCase();
      for (const private_ of [TO, FROM, SECRET, "akiaexample", "111122223333"]) {
        assert.ok(!shown.includes(private_.toLowerCase()), private_);
      }
      return true;
    });
  });
}

test("an address is only matched whole", async () => {
  const name = async (to, type, body) => {
    const response = () => answer(400, body, typed(type));
    return (await send({ message: { to }, response }).catch((error) => error)).name;
  };
  const rejected = (to, address) => name(to, "MessageRejected", notVerified(address));
  // The recipient is the end of the From address, or the start of another.
  assert.equal(await rejected("ws@example.com", FROM), "SesSenderNotVerified");
  assert.equal(await rejected("reader@example.or", TO), "SesAddressNotVerified");
  assert.equal(await name("ws@example.com", "AccessDeniedException", denied(FROM)), "SesAccessDeniedException");
  assert.equal(await name("reader@example.or", "AccessDeniedException", denied(TO)), "SesAccessDeniedException");
  // Punctuation around a whole address does not hide it.
  assert.equal(await rejected(TO, `'${TO}'.`), "SesRecipientNotVerified");
  assert.equal(await rejected("a+b.c@example.org", "other@example.org, a+b.c@example.org."), "SesRecipientNotVerified");
});

test("checks the settings without a message or a call", () => {
  const transport = sesTransport();
  assert.doesNotThrow(() => transport.checkSettings(SETTINGS));
  assert.throws(() => transport.checkSettings({ ...SETTINGS, secretAccessKey: null }), {
    name: "SesSettingsInvalid (secret access key)",
  });
});

test("a failed connection says so, without the underlying text", async () => {
  await assert.rejects(
    send({
      response: () => {
        throw new TypeError(`fetch failed for ${TO}`);
      },
    }),
    (error) => error.name === "SesUnreachable (TypeError)" && !error.message.includes(TO) && !error.cause,
  );
  const named = (name) => () => {
    throw Object.assign(new Error("x"), { name });
  };
  await assert.rejects(send({ response: named(TO) }), { name: "SesUnreachable" });
});

test("accepts a 200 without a readable body", async () => {
  assert.deepEqual((await send({ response: () => answer(200, "") })).result, {});
});

test("declares one SES host per region and a secret setting for the key", () => {
  const transport = sesTransport();
  assert.equal(transport.id, "ses");
  assert.deepEqual(transport.allowedHosts, [
    ...SES_REGIONS.map((region) => `email.${region}.amazonaws.com`),
    ...SES_REGIONS.map((region) => `sns.${region}.amazonaws.com`),
  ]);
  assert.equal(new Set(SES_REGIONS).size, SES_REGIONS.length);
  assert.equal(transport.settings.secretAccessKey.type, "secret");
  assert.deepEqual(
    transport.settings.region.options.map(({ value }) => value),
    [...SES_REGIONS],
  );
});

test("only refusals of the sender or account, and limits, may be tried again", async () => {
  for (const [status, body, headers, retryable] of [
    [400, notVerified(TO), typed("MessageRejected"), false],
    [400, notVerified(FROM), typed("MessageRejected"), true],
    [403, denied(TO), typed("AccessDeniedException"), false],
    [403, denied("example.com"), typed("AccessDeniedException"), true],
    [403, {}, typed("InvalidSignatureException"), true],
    [429, {}, typed("TooManyRequestsException"), true],
    [400, { message: "Maximum sending rate exceeded." }, typed("ThrottlingException"), true],
    [400, { message: "Daily message quota exceeded" }, typed("ThrottlingException"), true],
    [400, {}, typed("SendingPausedException"), true],
    [404, {}, typed("NotFoundException"), true],
    [400, {}, typed("BadRequestException"), false],
    [500, {}, undefined, false],
  ]) {
    await assert.rejects(
      send({ response: () => answer(status, body, headers) }),
      (error) => error.retryable === retryable,
      `${status} ${JSON.stringify(body)}`,
    );
  }
});
