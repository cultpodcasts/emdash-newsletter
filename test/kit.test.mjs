// The Kit contact service against a fake of the endpoints it uses, built from Kit's v4 API reference.
// Nothing here has been run against Kit.
import assert from "node:assert/strict";
import { test } from "node:test";
import { kitContactService } from "@cultpodcasts/emdash-newsletter-kit";
import { contactServiceContract, proof } from "./contact-service-contract.mjs";

const SETTINGS = { apiKey: "test-key", tags: "weekly=3, monthly=4" };
const ADA = "ada@example.com";

function fakeKit() {
  const subscribers = new Map();
  const requests = [];
  const fields = [{ id: 1, key: "newsletter_consent", label: "Newsletter consent" }];
  const tags = [{ id: 3, name: "weekly" }, { id: 4, name: "monthly" }, { id: 9, name: "other" }];
  let nextId = 1;
  const json = (status, body) => new Response(JSON.stringify(body), { status });
  const shown = ({ tags: _, ...one }) => structuredClone(one);
  /** Kit's lists can be behind its writes: while held back they show what was there. */
  let behind = null;
  const listedNow = () => behind ?? subscribers;
  /** As documented: a field the account does not have is ignored. */
  const write = (one, given = {}) => {
    for (const [key, value] of Object.entries(given)) if (fields.some((f) => f.key === key)) one.fields[key] = value;
  };
  const paged = (items, params, name) => {
    const size = Number(params.get("per_page") ?? 500);
    const from = Number(params.get("after") ?? 0);
    const end = from + size;
    return json(200, {
      [name]: items.slice(from, end),
      pagination: {
        has_next_page: end < items.length,
        end_cursor: String(Math.min(end, items.length)),
        ...(params.get("include_total_count") === "true" ? { total_count: items.length } : {}),
      },
    });
  };
  const fetch = async (url, init) => {
    const { pathname, searchParams, host } = new URL(url);
    const body = init.body ? JSON.parse(init.body) : undefined;
    const method = init.method;
    requests.push({ method, path: pathname, body, headers: init.headers, host });
    if (init.headers["x-kit-api-key"] !== "test-key") return json(401, { errors: ["no"] });
    const byId = (id) => [...subscribers.values()].find((one) => one.id === Number(id));
    const notFound = () => json(404, { errors: ["Not Found"] });
    let match;
    if (pathname === "/v4/custom_fields") return paged(fields, searchParams, "custom_fields");
    if (pathname === "/v4/tags") return paged(tags, searchParams, "tags");
    if (pathname === "/v4/subscribers" && method === "GET") {
      const address = searchParams.get("email_address");
      const one = listedNow().get(address);
      return paged(one ? [shown(one)] : [], searchParams, "subscribers");
    }
    if (pathname === "/v4/subscribers" && method === "POST") {
      const held = subscribers.get(body.email_address);
      if (held) return json(200, { subscriber: shown(held) });
      const one = { id: nextId++, email_address: body.email_address, state: "active", fields: {}, tags: new Set() };
      write(one, body.fields);
      subscribers.set(body.email_address, one);
      return json(201, { subscriber: shown(one) });
    }
    if ((match = /^\/v4\/tags\/(\d+)\/subscribers$/.exec(pathname))) {
      const tag = Number(match[1]);
      if (!tags.some((t) => t.id === tag)) return notFound();
      const status = searchParams.get("status") ?? "active";
      const members = [...listedNow().values()].filter((one) => one.tags.has(tag) && (status === "all" || one.state === status));
      return paged(members.map(shown), searchParams, "subscribers");
    }
    if ((match = /^\/v4\/tags\/(\d+)\/subscribers\/(\d+)$/.exec(pathname))) {
      const tag = Number(match[1]);
      const one = byId(match[2]);
      if (!one || !tags.some((t) => t.id === tag)) return notFound();
      if (method === "DELETE") {
        one.tags.delete(tag);
        return new Response(null, { status: 204 });
      }
      one.tags.add(tag);
      return json(201, { subscriber: shown(one) });
    }
    if ((match = /^\/v4\/subscribers\/(\d+)(\/tags|\/unsubscribe)?$/.exec(pathname))) {
      const one = byId(match[1]);
      if (!one) return notFound();
      const listed = [...listedNow().values()].find((other) => other.id === one.id);
      if (match[2] === "/tags") return paged([...(listed?.tags ?? [])].map((id) => tags.find((t) => t.id === id)), searchParams, "tags");
      if (match[2] === "/unsubscribe") {
        one.state = "cancelled";
        return new Response(null, { status: 204 });
      }
      if (method === "PUT") write(one, body.fields);
      return json(200, { subscriber: shown(one) });
    }
    return json(422, { errors: ["bad request"] });
  };
  const holdLists = () => {
    behind = new Map([...subscribers].map(([address, one]) => [address, structuredClone(one)]));
  };
  return { subscribers, requests, fields, tags, fetch, holdLists, catchUp: () => (behind = null) };
}

const setUp = (settings = SETTINGS, fake = fakeKit()) => ({
  fake,
  service: kitContactService(),
  context: { settings, fetch: fake.fetch, signal: new AbortController().signal },
});

contactServiceContract("kit", setUp, { resubscribes: false, deletes: false });

const writes = (fake) => fake.requests.filter(({ method }) => method !== "GET").length;

test("kit: sends the key in its header, to Kit's host only", async () => {
  const { service, context, fake } = setUp();
  await service.activate(ADA, proof("weekly"), context);
  for (const { host, headers } of fake.requests) {
    assert.equal(host, service.allowedHosts[0]);
    assert.equal(headers["x-kit-api-key"], "test-key");
  }
});

test("kit: leaves tags that are not the site's alone", async () => {
  const { service, context, fake } = setUp();
  const { reference } = await service.activate(ADA, proof("weekly"), context);
  fake.subscribers.get(ADA).tags.add(9);
  await service.unsubscribe(reference, null, context);
  assert.deepEqual([...fake.subscribers.get(ADA).tags], [9]);
});

test("kit: someone Kit holds as not active is not written to", async () => {
  for (const state of ["cancelled", "bounced", "complained", "inactive"]) {
    const { service, context, fake } = setUp();
    await service.activate(ADA, proof("weekly"), context);
    fake.subscribers.get(ADA).state = state;
    const written = writes(fake);
    await assert.rejects(service.activate(ADA, proof("monthly"), context), { name: "KitNotActive", resubscribeAtService: true });
    assert.equal(writes(fake), written);
  }
});

test("kit: keeps proof of consent or tags no one", async () => {
  const none = setUp();
  none.fake.fields.length = 0;
  await assert.rejects(none.service.activate(ADA, proof("weekly"), none.context), /consent field/);
  assert.equal(writes(none.fake), 0);

  const { service, context, fake } = setUp();
  const fetch = async (url, init) => {
    const body = init.body ? JSON.parse(init.body) : undefined;
    if (body) delete body.fields;
    return context.fetch(url, { ...init, ...(body ? { body: JSON.stringify(body) } : {}) });
  };
  await assert.rejects(service.activate(ADA, proof("weekly"), { ...context, fetch }), { name: "KitConsentNotKept" });
  assert.equal(fake.subscribers.get(ADA).tags.size, 0);
});

test("kit: an unsubscribe that failed at any step is finished by a repeat", async () => {
  const total = await (async () => {
    const { service, context, fake } = setUp();
    const { reference } = await service.activate(ADA, proof("weekly"), context);
    const before = fake.requests.length;
    await service.unsubscribe(reference, "weekly", context);
    return fake.requests.length - before;
  })();
  for (let failing = 0; failing < total; failing++) {
    const { service, context, fake } = setUp();
    const { reference } = await service.activate(ADA, proof("weekly"), context);
    let count = 0;
    const fetch = async (url, init) => (count++ === failing ? new Response(null, { status: 503 }) : context.fetch(url, init));
    await assert.rejects(service.unsubscribe(reference, "weekly", { ...context, fetch }));
    await service.unsubscribe(reference, "weekly", context);
    const held = fake.subscribers.get(ADA);
    assert.deepEqual([held.state, held.tags.size, held.fields.newsletter_consent], ["cancelled", 0, "{}"], `request ${failing}`);
  }
});

test("kit: an erase is never reported as done while Kit's list is behind", async () => {
  const { service, context, fake } = setUp();
  fake.holdLists();
  await service.activate(ADA, proof("weekly"), context);
  await assert.rejects(service.erase(ADA, context), { name: "KitDeletionNotAllowed", message: /does not list/ });
  fake.catchUp();
  await assert.rejects(service.erase(ADA, context), { name: "KitDeletionNotAllowed", message: /cannot delete/ });
  const held = fake.subscribers.get(ADA);
  assert.deepEqual([held.state, held.tags.size, held.fields.newsletter_consent], ["cancelled", 0, ""]);
});

test("kit: unsubscribing takes a tag off that Kit does not list yet", async () => {
  const { service, context, fake } = setUp();
  const { reference } = await service.activate(ADA, proof("monthly"), context);
  fake.holdLists();
  await service.activate(ADA, proof("weekly"), context);
  assert.equal(await service.unsubscribe(reference, "weekly", context), "unsubscribed");
  assert.deepEqual([...fake.subscribers.get(ADA).tags], [4]);
  assert.equal(fake.subscribers.get(ADA).state, "active");
  assert.equal(await service.unsubscribe(reference, "monthly", context), "unsubscribed-all");
  assert.deepEqual([fake.subscribers.get(ADA).state, fake.subscribers.get(ADA).tags.size], ["cancelled", 0]);
});

test("kit: a second signup while the lists are behind keeps the first one's proof", async () => {
  const { service, context, fake } = setUp();
  fake.holdLists();
  await service.activate(ADA, proof("weekly"), context);
  const contact = await service.activate(ADA, proof("monthly"), context);
  assert.deepEqual([...contact.newsletters].sort(), ["monthly", "weekly"]);
  assert.deepEqual(contact.consent, proof("weekly", "monthly"));
});

test("kit: a report also ends a subscriber not yet confirmed in Kit", async () => {
  for (const end of ["suppress", "erase"]) {
    const { service, context, fake } = setUp();
    await service.activate(ADA, proof("weekly"), context);
    fake.subscribers.get(ADA).state = "inactive";
    await service[end](ADA, context).catch(() => {});
    assert.equal(fake.subscribers.get(ADA).state, "cancelled", end);
  }
});

test("kit: refuses bad settings without calling Kit, and a missing tag before writing", async () => {
  for (const settings of [
    {},
    { apiKey: "test-key" },
    { apiKey: "two words", tags: "weekly=3" },
    { apiKey: "test-key", tags: "weekly=0" },
    { apiKey: "test-key", tags: "weekly=3, monthly=3" },
    { ...SETTINGS, consentField: "Not A Key" },
  ]) {
    const { service, context, fake } = setUp(settings);
    assert.throws(() => service.checkSettings(settings), /check these in the plugin's settings/);
    await assert.rejects(service.find(ADA, context), /check these/);
    assert.equal(fake.requests.length, 0);
  }
  // Where someone is to be added or emailed, every newsletter of the site's must have its tag.
  const { service: kit } = setUp({ ...SETTINGS, tags: "weekly=3" });
  assert.throws(() => kit.checkSettings({ ...SETTINGS, tags: "weekly=3" }, ["weekly", "monthly"]), /tag IDs/);
  kit.checkSettings({ ...SETTINGS, tags: "weekly=3" }, ["weekly"]);
  const wrong = setUp({ ...SETTINGS, tags: "weekly=8" });
  await assert.rejects(wrong.service.activate(ADA, proof("weekly"), wrong.context), /tag IDs/);
  assert.equal(writes(wrong.fake), 0);
  await assert.rejects(wrong.service.recipients("weekly", { limit: 10 }, wrong.context), /tag IDs/);
  await assert.rejects(wrong.service.counts("weekly", wrong.context), /tag IDs/);
});

test("kit: failures say whether to try again, and quote nothing", async () => {
  for (const [status, name, retryable] of [
    [401, "KitUnauthorized", true],
    [429, "KitRateLimited", true],
    [503, "KitHttp503", true],
    [422, "KitHttp422", false],
  ]) {
    const { service, context } = setUp();
    // Kit's 429 is plain text.
    const fetch = async () => new Response(`${ADA} is wrong`, { status });
    await assert.rejects(service.find(ADA, { ...context, fetch }), (error) => {
      assert.deepEqual([error.name, error.retryable, error.status], [name, retryable, status]);
      assert.doesNotMatch(error.message, /ada/);
      return true;
    });
  }
  const { service, context } = setUp();
  const answer = async () => new Response("{}", { status: 200 });
  await assert.rejects(service.find(ADA, { ...context, fetch: answer }), { name: "KitUnexpectedAnswer" });
  const fetch = async (url) => {
    throw new TypeError(`fetch failed for ${url}`);
  };
  await assert.rejects(service.find(ADA, { ...context, fetch }), { name: "KitUnreachable (TypeError)", retryable: true });
});

test("kit: a reference it did not give never reaches a URL", async () => {
  const { service, context, fake } = setUp();
  await service.unsubscribe("../tags", null, context);
  assert.equal(fake.requests.length, 0);
});
