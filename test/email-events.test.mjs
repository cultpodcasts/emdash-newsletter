// Bounce and complaint reports, run through the plugin's public route with EmDash's PluginManager.
// Nothing here reaches a provider: requests are made and signed in this file, with keys made for the run.
import assert from "node:assert/strict";
import { createHmac, createSign, generateKeyPairSync, X509Certificate } from "node:crypto";
import { test } from "node:test";
import { createNewsletterPlugin, PLUGIN_ID } from "@cultpodcasts/emdash-newsletter";
import { createFakeTransport } from "@cultpodcasts/emdash-newsletter/testing";
import { postmarkTransport } from "@cultpodcasts/emdash-newsletter-postmark";
import { resendTransport } from "@cultpodcasts/emdash-newsletter-resend";
import { publicKeyOf, sesTransport } from "@cultpodcasts/emdash-newsletter-ses";
import { PluginManager } from "emdash";
import { runMigrations } from "emdash/db";
import { createDialect } from "emdash/db/sqlite";
import { createSettingsAccess, OptionsRepository, PluginStorageRepository } from "emdash/internal/plugins/host";
import { Kysely } from "kysely";
import { openVaults } from "../packages/core/dist/vault.js";

const SITE = "https://news.example.com";
const EMAIL = "reader@example.org";
const NOW = Date.parse("2030-01-01T00:00:00Z");
const TOPIC = "arn:aws:sns:eu-west-1:123456789012:newsletter-reports";
const CERT_URL = "https://sns.eu-west-1.amazonaws.com/SimpleNotificationService-0123456789abcdef.pem";
const PASSWORD = "made-up-webhook-password-123";
const SIGNING_SECRET = Buffer.alloc(32, 7);

process.env.EMDASH_ENCRYPTION_KEY = `emdash_enc_v1_${Buffer.from(crypto.getRandomValues(new Uint8Array(32))).toString("base64url")}`;

// A certificate-shaped wrapper round a key made for this run: the fields a certificate has, in order.
const tlv = (tag, ...parts) => {
  const body = Buffer.concat(parts);
  const size = body.length < 128 ? [body.length] : [0x82, body.length >> 8, body.length & 0xff];
  return Buffer.concat([Buffer.from([tag, ...size]), body]);
};
const { publicKey, privateKey } = generateKeyPairSync("rsa", { modulusLength: 2048 });
const empty = tlv(0x30);
const tbs = tlv(0x30, tlv(0xa0, tlv(0x02, Buffer.from([2]))), tlv(0x02, Buffer.from([1])), empty, empty, empty, empty,
  publicKey.export({ type: "spki", format: "der" }));
const CERT = `-----BEGIN CERTIFICATE-----\n${tlv(0x30, tbs, empty).toString("base64")}\n-----END CERTIFICATE-----\n`;

// A real certificate from openssl, for the parser. Its private key was thrown away.
const REAL_CERT = `-----BEGIN CERTIFICATE-----
MIIDNDCCAhygAwIBAgIURjhXtKlVOMwjOIejeY4h+RhkN80wDQYJKoZIhvcNAQEL
BQAwOjELMAkGA1UEBhMCVVMxDTALBgNVBAoMBFRlc3QxHDAaBgNVBAMME3Nucy5l
eGFtcGxlLmludmFsaWQwHhcNMjYxMjI5MTIzNDE2WhcNMzYxMjI2MTIzNDE2WjA6
MQswCQYDVQQGEwJVUzENMAsGA1UECgwEVGVzdDEcMBoGA1UEAwwTc25zLmV4YW1w
bGUuaW52YWxpZDCCASIwDQYJKoZIhvcNAQEBBQADggEPADCCAQoCggEBANfr6ZpX
1iY8+oLMysMqBDZGX0OjA3/2M3jnxKGclj6YbLfwtrlYcvLpjFELzWdK+Ge0s20v
XQAvZhwpplOv1hYCN7RIQxlbtrDkaLjRxPe3mp5cNe1Ryb4WXGyGPMVVmKwtY96x
RnDc5AU9N+HjVBJ8XQPpHYwN36MmSfTtDuM7dA4hXBgrDPwOPZd0H7ypN9FNsdK2
SFBq//DeT9ZcuDZOf45HOvS4QWRM071IM/8q+Z5+G2+PXqEdY21ntmRUzXYVsLyb
GxFFDJL0ukDVzIarWKw3myVwDXhTNmhQVj5W/GwcLldM5msQ0BDKPO/yMDMMedb6
0N93vIKrqyPo5x8CAwEAAaMyMDAwHQYDVR0OBBYEFMqyZZKLax29f8kloxISKRQ8
Hb2kMA8GA1UdEwEB/wQFMAMBAf8wDQYJKoZIhvcNAQELBQADggEBAL0GbOpLYNPv
HKM6R8s6mxbo/z/7/gC0bDjMTUpAl8KXZYL6qpA9QsPbouxz8b7i6mrAxkiWmvzm
LeKm803KSlubrD/jD6AjVA8s0O/jH6FNZeBx2y+2FhJ2hKTKj6H+maKvhwGrSRhn
0DP39RQK9lEDYqJ8DjfcqrqNH/q0U0zGERO3XE0abrPt/I3hXiAW601dbpHPO6tv
S4JZw0JGfT5o/61k8Kc+kspABHv5pHA4z/ZxPkpbAmlEFEJi3fPsJ540rmzU1PNc
1G+pss2gPFxN/tYLpnvN0d6lLhv+0t3Glj0o3Yb1D7MoAjvCwYErjTMuj2ZroYej
Iu5fVvCJrmo=
-----END CERTIFICATE-----`;

const FIELDS = {
  Notification: ["Message", "MessageId", "Subject", "Timestamp", "TopicArn", "Type"],
  SubscriptionConfirmation: ["Message", "MessageId", "SubscribeURL", "Timestamp", "Token", "TopicArn", "Type"],
};

/** An SNS request body, signed as SNS documents it. */
function sns(changes = {}, { version = "2", after = {} } = {}) {
  const message = {
    Type: "Notification",
    MessageId: "m-1",
    TopicArn: TOPIC,
    Timestamp: "2030-01-01T00:00:00.000Z",
    SignatureVersion: version,
    SigningCertURL: CERT_URL,
    ...changes,
  };
  const signed = FIELDS[message.Type]
    .filter((key) => message[key] !== undefined)
    .map((key) => `${key}\n${message[key]}\n`)
    .join("");
  const Signature = createSign(version === "2" ? "sha256" : "sha1").update(signed).sign(privateKey, "base64");
  return JSON.stringify({ ...message, Signature, ...after });
}

const bounce = (address = EMAIL, bounceType = "Permanent") => ({
  notificationType: "Bounce",
  bounce: { bounceType, bouncedRecipients: [{ emailAddress: address }] },
});
const complaint = (address = EMAIL, extra = {}) => ({
  eventType: "Complaint",
  complaint: { complainedRecipients: [{ emailAddress: address }], ...extra },
});
const report = (body, options) => sns({ Message: JSON.stringify(body) }, options);
const forwarded = (destination, address = "forwarded@example.net") => ({ ...bounce(address), mail: { destination } });

async function site({ settings = {}, respond = () => new Response(CERT) } = {}) {
  const fake = createFakeTransport();
  const logs = [];
  const fetched = [];
  const db = new Kysely({ dialect: createDialect({ url: ":memory:" }) });
  await runMigrations(db);
  const plugin = createNewsletterPlugin(
    {},
    { transports: [sesTransport(), postmarkTransport(), resendTransport(), fake], now: () => NOW },
  );
  const record = (level) => (message, data) => logs.push(`${level} ${message} ${JSON.stringify(data)}`);
  const http = {
    fetch: async (url, init) => {
      fetched.push({ url, redirect: init.redirect });
      return respond(url);
    },
  };
  for (const route of Object.values(plugin.routes)) {
    const handler = route.handler;
    route.handler = (ctx) =>
      handler({
        ...ctx,
        http,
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
  const all = {
    transport: "fake",
    fromAddress: "news@example.com",
    ses_topicArn: TOPIC,
    postmark_webhookSecret: PASSWORD,
    resend_webhookSecret: `whsec_${SIGNING_SECRET.toString("base64")}`,
    ...settings,
  };
  for (const [key, value] of Object.entries(all)) if (value !== undefined) await access.set(key, value);

  const subscribers = new PluginStorageRepository(db, PLUGIN_ID, "subscribers", plugin.storage.subscribers.indexes);
  const invoke = (route, body, { query = "", headers = {} } = {}) =>
    manager.invokeRoute(PLUGIN_ID, route, {
      request: new Request(`${SITE}/_emdash/api/plugins/${PLUGIN_ID}/${route}${query}`, { method: "POST", headers }),
      body,
    });
  return {
    logs,
    fetched,
    fake,
    signup: () => invoke("signup", { email: EMAIL, newsletters: ["weekly"] }),
    confirm: () =>
      invoke("confirm", {
        entries: [{ name: "token", kind: "text", value: fake.sent.at(-1).message.text.match(/\?token=([\w-]+)/)[1] }],
      }),
    /** The status the provider is answered with. */
    events: async (transport, body, headers) => {
      const result = await invoke("email-events", new TextEncoder().encode(body), {
        query: `?transport=${transport}`,
        headers,
      });
      return result.data.status;
    },
    records: async () => (await subscribers.query({ limit: 100 })).items.map((item) => item.data),
    idOf: async (email) => (await openVaults())[0].idFor(email),
    get: async (email) => subscribers.get(await (await openVaults())[0].idFor(email)),
  };
}

async function subscribed(options) {
  const s = await site(options);
  await s.signup();
  await s.confirm();
  assert.equal((await s.get(EMAIL)).status, "active");
  return s;
}

const basic = (password) => ({ authorization: `Basic ${Buffer.from(`postmark:${password}`).toString("base64")}` });

function svix(body, { secret = SIGNING_SECRET, time = NOW / 1000, id = "msg_1" } = {}) {
  const signature = createHmac("sha256", secret).update(`${id}.${time}.${body}`).digest("base64");
  return { "svix-id": id, "svix-timestamp": String(time), "svix-signature": `v1,${signature}` };
}

test("the public key is read from a real certificate", () => {
  const expected = new X509Certificate(REAL_CERT).publicKey.export({ type: "spki", format: "der" });
  assert.deepEqual(Buffer.from(publicKeyOf(REAL_CERT)), expected);
  assert.throws(() => publicKeyOf("<html></html>"));
});

for (const version of ["1", "2"]) {
  test(`SES: a permanent bounce signed with version ${version} suppresses the subscriber for good`, async () => {
    const s = await subscribed();
    assert.equal(await s.events("ses", report(bounce(`Reader <${EMAIL.toUpperCase()}>`), { version })), 200);
    const record = await s.get(EMAIL);
    // When it was emailed, for the daily limit, and nothing else about it.
    const { emailTimes, emailTimesExpireAt, ...rest } = record;
    assert.deepEqual(rest, { status: "unsubscribed", keyId: record.keyId, reason: "bounce" });
    assert.equal(emailTimes.length, 1);
    assert.deepEqual(s.fetched, [{ url: CERT_URL, redirect: "error" }]);
    // Signing up again sends and records nothing, and a repeat of the report changes nothing.
    const sent = s.fake.sent.length;
    await s.signup();
    assert.equal(s.fake.sent.length, sent);
    assert.equal(await s.events("ses", report(complaint(), { version })), 200);
    assert.deepEqual(await s.get(EMAIL), record);
    assert.ok(!s.logs.join("\n").toLowerCase().includes(EMAIL));
  });
}

test("SES: a forwarded subscriber's bounce suppresses who the email was sent to as well", async () => {
  const s = await subscribed();
  assert.equal(await s.events("ses", report(forwarded([EMAIL]))), 200);
  assert.equal((await s.get(EMAIL)).reason, "bounce");
  assert.equal((await s.get("forwarded@example.net")).reason, "bounce");

  // The usual bounce names one address twice, which is one suppression.
  const usual = await subscribed();
  assert.equal(await usual.events("ses", report(forwarded([`Reader <${EMAIL.toUpperCase()}>`], EMAIL))), 200);
  assert.equal((await usual.records()).length, 1);
  assert.equal(usual.logs.filter((line) => line.includes("newsletter address suppressed")).length, 1);
});

test("SES: with several destinations, or no permanent bounce, the destination is left alone", async () => {
  const s = await subscribed();
  assert.equal(await s.events("ses", report(forwarded([EMAIL, "another@example.org"]))), 200);
  assert.equal(await s.events("ses", report({ ...forwarded([EMAIL]), bounce: { bounceType: "Transient" } })), 200);
  assert.equal((await s.get(EMAIL)).status, "active");
});

test("SES: the certificate is fetched once for its URL, and a failed fetch is not remembered", async () => {
  let status = 500;
  const s = await site({ respond: () => new Response(CERT, { status }) });
  assert.equal(await s.events("ses", report(bounce())), 503);
  status = 200;
  assert.equal(await s.events("ses", report(bounce())), 200);
  assert.equal(await s.events("ses", report(complaint("other@example.org"))), 200);
  assert.equal(await s.events("ses", sns({ Message: "x" }, { after: { Message: "y" } })), 403);
  assert.equal(s.fetched.length, 2);
});

test("a refused report is logged as a warning, one that could not be handled as an error", async () => {
  const s = await site({ settings: { resend_webhookSecret: undefined } });
  assert.equal(await s.events("postmark", "{}", basic("wrong")), 403);
  assert.equal(await s.events("resend", "{}"), 503);
  assert.ok(s.logs.some((line) => line.startsWith("warn newsletter report refused")));
  assert.ok(s.logs.some((line) => line.startsWith("error newsletter report failed")));
});

test("only the settings a report needs are read", async () => {
  for (const [transport, keys] of [
    [sesTransport(), ["topicArn"]],
    [postmarkTransport(), ["webhookSecret"]],
    [resendTransport(), ["webhookSecret"]],
  ]) {
    assert.deepEqual(transport.webhookSettings, keys);
    for (const key of keys) assert.ok(Object.hasOwn(transport.settings, key));
  }
});

test("SES: a complaint suppresses, also an address with no record and one not yet confirmed", async () => {
  const unknown = await site();
  assert.equal(await unknown.events("ses", report(complaint("never@example.org"))), 200);
  assert.equal((await unknown.get("never@example.org")).reason, "complaint");

  const waiting = await site();
  await waiting.signup();
  assert.equal(await waiting.events("ses", report(complaint())), 200);
  assert.equal((await waiting.records()).length, 1);
  assert.equal((await waiting.get(EMAIL)).status, "unsubscribed");
});

test("SES: reports that are not permanent bounces or complaints change nothing", async () => {
  const s = await subscribed();
  for (const body of [
    bounce(EMAIL, "Transient"),
    bounce(EMAIL, "Undetermined"),
    complaint(EMAIL, { complaintFeedbackType: "not-spam" }),
    { notificationType: "Delivery" },
    { notificationType: "Bounce" },
  ]) {
    assert.equal(await s.events("ses", report(body)), 200);
  }
  assert.equal(await s.events("ses", sns({ Message: "Successfully validated SNS topic." })), 200);
  assert.equal((await s.get(EMAIL)).status, "active");
});

test("SES: what is not signed by SNS for the site's topic is refused, without fetching elsewhere", async () => {
  const s = await subscribed();
  const body = { Message: JSON.stringify(bounce()) };
  const refused = [
    "not json",
    "null",
    "{}",
    // Signed properly, but from someone else's topic.
    sns({ ...body, TopicArn: "arn:aws:sns:eu-west-1:999999999999:other" }),
    // Changed after signing.
    sns(body, { after: { Message: JSON.stringify(bounce("other@example.org")) } }),
    sns(body, { after: { Signature: "not base64!" } }),
    sns(body, { after: { SignatureVersion: "3" } }),
  ];
  for (const url of [
    "http://sns.eu-west-1.amazonaws.com/SimpleNotificationService-a.pem",
    "https://sns.us-east-1.amazonaws.com/SimpleNotificationService-a.pem",
    "https://sns.eu-west-1.amazonaws.com.example.com/SimpleNotificationService-a.pem",
    "https://example.com/SimpleNotificationService-a.pem",
    "https://user@sns.eu-west-1.amazonaws.com/SimpleNotificationService-a.pem",
    "https://sns.eu-west-1.amazonaws.com:8443/SimpleNotificationService-a.pem",
    "https://sns.eu-west-1.amazonaws.com/SimpleNotificationService-a.pem?x=1",
    "https://sns.eu-west-1.amazonaws.com/bucket/SimpleNotificationService-a.pem",
    "not a url",
  ]) {
    refused.push(sns({ ...body, SigningCertURL: url }));
  }
  for (const request of refused) assert.equal(await s.events("ses", request), 403, request);
  // Only the two well-formed messages reached the certificate.
  assert.ok(s.fetched.every(({ url }) => url === CERT_URL));
  assert.equal((await s.get(EMAIL)).status, "active");
});

test("SES: without a topic ARN, or a certificate, a report is not acted on and can be sent again", async () => {
  const unset = await subscribed({ settings: { ses_topicArn: undefined } });
  assert.equal(await unset.events("ses", report(bounce())), 503);
  assert.deepEqual(unset.fetched, []);
  assert.equal((await unset.get(EMAIL)).status, "active");

  const failing = await subscribed({ respond: () => new Response("", { status: 500 }) });
  assert.equal(await failing.events("ses", report(bounce())), 503);
  assert.equal((await failing.get(EMAIL)).status, "active");
});

test("SES: a signed subscription request is confirmed with a URL built here, not the one it gives", async () => {
  const s = await site();
  const confirmation = {
    Type: "SubscriptionConfirmation",
    Message: "Confirm",
    Token: "tok&Action=Other",
    SubscribeURL: "https://attacker.example.com/",
  };
  assert.equal(await s.events("ses", sns(confirmation)), 200);
  assert.deepEqual(s.fetched.map(({ url }) => url), [
    CERT_URL,
    `https://sns.eu-west-1.amazonaws.com/?Action=ConfirmSubscription&TopicArn=${encodeURIComponent(TOPIC)}&Token=tok%26Action%3DOther`,
  ]);
  s.fetched.length = 0;
  assert.equal(await s.events("ses", sns({ ...confirmation, TopicArn: `${TOPIC}-other` })), 403);
  assert.deepEqual(s.fetched, []);
});

test("Postmark: bounces, complaints and suppressions with the password suppress", async () => {
  for (const [body, reason] of [
    [{ RecordType: "Bounce", Type: "HardBounce", Email: EMAIL }, "bounce"],
    [{ RecordType: "SpamComplaint", Email: EMAIL }, "complaint"],
    [{ RecordType: "SubscriptionChange", SuppressSending: true, SuppressionReason: "SpamComplaint", Recipient: EMAIL }, "complaint"],
    // Unsubscribing at Postmark is recorded as any unsubscribe.
    [{ RecordType: "SubscriptionChange", SuppressSending: true, SuppressionReason: "ManualSuppression", Recipient: EMAIL }, undefined],
  ]) {
    const s = await subscribed();
    assert.equal(await s.events("postmark", JSON.stringify(body), basic(PASSWORD)), 200);
    const record = await s.get(EMAIL);
    assert.equal(record.status, "unsubscribed");
    assert.equal(record.reason, reason);
  }
});

test("Postmark: a wrong or missing password, or another kind of report, changes nothing", async () => {
  const s = await subscribed();
  const body = JSON.stringify({ RecordType: "SpamComplaint", Email: EMAIL });
  for (const headers of [{}, basic("wrong"), basic(""), { authorization: "Basic ???" }, { authorization: `Bearer ${PASSWORD}` }]) {
    assert.equal(await s.events("postmark", body, headers), 403);
  }
  for (const other of [
    { RecordType: "Bounce", Type: "Transient", Email: EMAIL },
    { RecordType: "Bounce", Type: "constructor", Email: EMAIL },
    { RecordType: "SubscriptionChange", SuppressSending: false, SuppressionReason: "HardBounce", Recipient: EMAIL },
  ]) {
    assert.equal(await s.events("postmark", JSON.stringify(other), basic(PASSWORD)), 200);
  }
  assert.equal((await s.get(EMAIL)).status, "active");
  for (const secret of [undefined, "short"]) {
    const unset = await subscribed({ settings: { postmark_webhookSecret: secret } });
    assert.equal(await unset.events("postmark", body, basic(secret ?? "")), 503);
    assert.equal((await unset.get(EMAIL)).status, "active");
  }
});

test("Resend: signed permanent bounces, suppressions and complaints suppress", async () => {
  for (const [event, reason] of [
    [{ type: "email.bounced", data: { to: [EMAIL], bounce: { type: "Permanent" } } }, "bounce"],
    [{ type: "email.suppressed", data: { to: [EMAIL] } }, "bounce"],
    [{ type: "email.complained", data: { to: [EMAIL] } }, "complaint"],
  ]) {
    const s = await subscribed();
    const body = JSON.stringify(event);
    assert.equal(await s.events("resend", body, svix(body)), 200);
    assert.equal((await s.get(EMAIL)).reason, reason);
  }
});

test("Resend: an unsigned, wrongly signed, old or altered request is refused", async () => {
  const s = await subscribed();
  const body = JSON.stringify({ type: "email.complained", data: { to: [EMAIL] } });
  for (const headers of [
    {},
    svix(body, { secret: Buffer.alloc(32, 8) }),
    svix(body, { time: NOW / 1000 - 301 }),
    svix(body, { time: NOW / 1000 + 301 }),
    svix(`${body} `),
    { ...svix(body), "svix-signature": "v1,@@@@" },
    { ...svix(body), "svix-id": "msg_2" },
  ]) {
    assert.equal(await s.events("resend", body, headers), 403);
  }
  const transient = JSON.stringify({ type: "email.bounced", data: { to: [EMAIL], bounce: { type: "Transient" } } });
  assert.equal(await s.events("resend", transient, svix(transient)), 200);
  assert.equal((await s.get(EMAIL)).status, "active");
  const unset = await subscribed({ settings: { resend_webhookSecret: undefined } });
  assert.equal(await unset.events("resend", body, svix(body)), 503);
});

test("a transport without reports, and an unknown one, are not found", async () => {
  const s = await site();
  for (const transport of ["fake", "nope", ""]) assert.equal(await s.events(transport, "{}"), 404);
});
