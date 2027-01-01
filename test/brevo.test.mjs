// The Brevo contact service against a fake of the endpoints it uses, built from Brevo's API reference.
// Nothing here has been run against Brevo.
import assert from "node:assert/strict";
import { test } from "node:test";
import { brevoContactService } from "@cultpodcasts/emdash-newsletter-brevo";
import { contactServiceContract } from "./contact-service-contract.mjs";

const SETTINGS = { apiKey: "test-key", lists: "weekly=3, monthly=4" };

function fakeBrevo(listIds = [3, 4]) {
  const contacts = new Map();
  const requests = [];
  let nextId = 1;
  const json = (status, body) => new Response(JSON.stringify(body), { status });
  const empty = (status) => new Response(null, { status });
  const byIdentifier = (identifier, type) =>
    type === "email_id"
      ? contacts.get(identifier)
      : [...contacts.values()].find(({ id }) => id === Number(identifier));

  const fetch = async (url, init) => {
    const { pathname, searchParams, host } = new URL(url);
    const body = init.body ? JSON.parse(init.body) : undefined;
    requests.push({ method: init.method, path: pathname, body, headers: init.headers, host });
    if (init.headers["api-key"] !== "test-key") return json(401, { code: "unauthorized" });

    let match;
    if (pathname === "/v3/contacts" && init.method === "POST") {
      const held = contacts.get(body.email);
      if (held && !body.updateEnabled) return json(400, { code: "duplicate_parameter" });
      const contact = held ?? { id: nextId++, email: body.email, emailBlacklisted: false, listIds: [] };
      contact.listIds = [...new Set([...contact.listIds, ...body.listIds])];
      contact.emailBlacklisted = body.emailBlacklisted;
      contacts.set(body.email, contact);
      return held ? empty(204) : json(201, { id: contact.id });
    }
    if ((match = /^\/v3\/contacts\/lists\/(\d+)(\/contacts)?$/.exec(pathname))) {
      const list = Number(match[1]);
      if (!listIds.includes(list)) return json(404, { code: "document_not_found" });
      const members = [...contacts.values()].filter((contact) => contact.listIds.includes(list));
      if (!match[2]) {
        const blacklisted = members.filter((contact) => contact.emailBlacklisted).length;
        return json(200, { uniqueSubscribers: members.length, totalBlacklisted: blacklisted });
      }
      const offset = Number(searchParams.get("offset"));
      return json(200, { contacts: members.slice(offset, offset + Number(searchParams.get("limit"))), count: members.length });
    }
    if ((match = /^\/v3\/contacts\/([^/]+)$/.exec(pathname))) {
      const contact = byIdentifier(decodeURIComponent(match[1]), searchParams.get("identifierType"));
      if (!contact) return json(404, { code: "document_not_found" });
      if (init.method === "GET") return json(200, contact);
      if (init.method === "DELETE") contacts.delete(contact.email);
      else {
        if (body.emailBlacklisted !== undefined) contact.emailBlacklisted = body.emailBlacklisted;
        if (body.unlinkListIds) contact.listIds = contact.listIds.filter((id) => !body.unlinkListIds.includes(id));
      }
      return empty(204);
    }
    return json(400, { code: "bad_request" });
  };
  return { contacts, requests, fetch };
}

const setUp = (settings = SETTINGS, fake = fakeBrevo()) => ({
  fake,
  service: brevoContactService(),
  context: { settings, fetch: fake.fetch, signal: new AbortController().signal },
});

contactServiceContract("brevo", setUp);

test("brevo: sends the key in its header, to Brevo's host only", async () => {
  const { service, context, fake } = setUp();
  await service.activate("ada@example.com", ["weekly"], context);
  for (const { host, headers } of fake.requests) {
    assert.equal(host, service.allowedHosts[0]);
    assert.equal(headers["api-key"], "test-key");
  }
  assert.deepEqual(fake.requests[0].body, {
    email: "ada@example.com",
    listIds: [3],
    updateEnabled: true,
    emailBlacklisted: false,
  });
});

test("brevo: leaves lists that are not the site's alone", async () => {
  const { service, context, fake } = setUp();
  const { reference } = await service.activate("ada@example.com", ["weekly"], context);
  fake.contacts.get("ada@example.com").listIds.push(9);
  await service.unsubscribe(reference, null, context);
  assert.deepEqual(fake.contacts.get("ada@example.com").listIds, [9]);
});

test("brevo: a list Brevo counts as unsubscribed is not sent to, and activating it says so", async () => {
  const { service, context, fake } = setUp();
  await service.activate("ada@example.com", ["weekly"], context);
  fake.contacts.get("ada@example.com").listUnsubscribed = [3];
  assert.deepEqual((await service.find("ada@example.com", context)).newsletters, []);
  assert.deepEqual((await service.recipients("weekly", { limit: 10 }, context)).items, []);
  await assert.rejects(service.activate("ada@example.com", ["weekly"], context), { name: "BrevoStillUnsubscribed" });
});

test("brevo: refuses bad settings without calling Brevo", async () => {
  for (const settings of [
    {},
    { apiKey: "test-key" },
    { apiKey: "two words", lists: "weekly=3" },
    { apiKey: "test-key", lists: "weekly" },
    { apiKey: "test-key", lists: "weekly=0" },
    { apiKey: "test-key", lists: "weekly=3, monthly=3" },
    { apiKey: "test-key", lists: "weekly=3, weekly=4" },
  ]) {
    const { service, context, fake } = setUp(settings);
    assert.throws(() => service.checkSettings(settings), /check these in the plugin's settings/);
    await assert.rejects(service.find("ada@example.com", context), /check these/);
    assert.equal(fake.requests.length, 0);
  }
});

test("brevo: a newsletter with no list, or a list Brevo does not have, is a settings error", async () => {
  const { service, context, fake } = setUp();
  await assert.rejects(service.activate("ada@example.com", ["daily"], context), /list IDs/);
  assert.equal(fake.requests.length, 0);
  const wrong = setUp({ ...SETTINGS, lists: "weekly=8" });
  await assert.rejects(wrong.service.recipients("weekly", { limit: 10 }, wrong.context), /list IDs/);
  await assert.rejects(wrong.service.counts("weekly", wrong.context), /list IDs/);
});

test("brevo: a reference it did not give never reaches a URL", async () => {
  const { service, context, fake } = setUp();
  await service.unsubscribe("../senders", null, context);
  assert.equal(fake.requests.length, 0);
});

test("brevo: failures say whether to try again, and quote nothing", async () => {
  const answers = [
    [401, "BrevoUnauthorized", true],
    [429, "BrevoRateLimited", true],
    [503, "BrevoHttp503", true],
    [400, "BrevoHttp400", false],
    [405, "BrevoHttp405", false],
  ];
  for (const [status, name, retryable] of answers) {
    const { service, context } = setUp();
    const fetch = async () => new Response(JSON.stringify({ message: "ada@example.com is wrong" }), { status });
    await assert.rejects(service.erase("ada@example.com", { ...context, fetch }), (error) => {
      assert.deepEqual([error.name, error.retryable, error.status], [name, retryable, status]);
      assert.doesNotMatch(error.message, /ada/);
      return true;
    });
  }
  const { service, context } = setUp();
  const fetch = async (url) => {
    throw new TypeError(`fetch failed for ${url}`);
  };
  await assert.rejects(service.find("ada@example.com", { ...context, fetch }), (error) => {
    assert.equal(error.name, "BrevoUnreachable (TypeError)");
    assert.equal(error.retryable, true);
    assert.doesNotMatch(error.message, /ada|http/);
    return true;
  });
});

test("brevo: an answer that is not a contact is not read as one", async () => {
  const { service, context } = setUp();
  const fetch = async () => new Response("{}", { status: 200 });
  await assert.rejects(service.find("ada@example.com", { ...context, fetch }), { name: "BrevoUnexpectedAnswer" });
  await assert.rejects(service.recipients("weekly", { limit: 1 }, { ...context, fetch }), { name: "BrevoUnexpectedAnswer" });
});
