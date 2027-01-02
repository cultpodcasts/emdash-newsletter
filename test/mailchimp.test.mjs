// The Mailchimp contact service against a fake of the endpoints it uses, built from Mailchimp's API
// reference. Nothing here has been run against Mailchimp.
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { test } from "node:test";
import { mailchimpContactService } from "@cultpodcasts/emdash-newsletter-mailchimp";
import { contactServiceContract, proof } from "./contact-service-contract.mjs";

const SETTINGS = {
  apiKey: "testkey-us6",
  audienceId: "aud1",
  groupCategory: "cat1",
  groups: "weekly=g3, monthly=g4",
  consentFields: "weekly=CONSWEEK, monthly=CONSMONTH",
};
const ADA = "ada@example.com";
const hashOf = (address) => createHash("md5").update(address.toLowerCase()).digest("hex");

function fakeMailchimp() {
  const members = new Map();
  const requests = [];
  const fields = [{ tag: "CONSWEEK", type: "text" }, { tag: "CONSMONTH", type: "text" }];
  const groups = [{ id: "g3" }, { id: "g4" }, { id: "g9" }];
  let nextId = 1;
  const json = (status, body) => new Response(JSON.stringify(body), { status });
  /** As documented: an unknown merge field is not set, and a text one is cut to 255 bytes. */
  const apply = (one, body) => {
    if (body.status) one.status = body.status;
    Object.assign(one.interests, body.interests ?? {});
    for (const [tag, value] of Object.entries(body.merge_fields ?? {})) {
      if (fields.some((f) => f.tag === tag)) one.merge_fields[tag] = value.slice(0, 255);
    }
  };
  const fetch = async (url, init) => {
    const { pathname, searchParams, host } = new URL(url);
    const body = init.body ? JSON.parse(init.body) : undefined;
    const method = init.method;
    requests.push({ method, path: pathname, body, headers: init.headers, host });
    if (init.headers.authorization !== `Bearer ${SETTINGS.apiKey}`) return json(401, { title: "API Key Invalid" });
    const notFound = () => json(404, { title: "Resource Not Found" });
    if (pathname === "/3.0/lists/aud1") return json(200, { id: "aud1" });
    if (pathname === "/3.0/lists/aud1/interest-categories/cat1/interests") return json(200, { interests: groups });
    if (pathname === "/3.0/lists/aud1/merge-fields") return json(200, { merge_fields: fields });
    if (pathname === "/3.0/lists/aud1/members") {
      const group = searchParams.get("interest_ids");
      const status = searchParams.get("status");
      const found = [...members.values()].filter((one) => one.interests[group] && (!status || one.status === status));
      const from = Number(searchParams.get("offset") ?? 0);
      return json(200, { members: found.slice(from, from + Number(searchParams.get("count"))), total_items: found.length });
    }
    const match = /^\/3\.0\/lists\/aud1\/members\/([^/]+)(\/actions\/delete-permanent)?$/.exec(pathname);
    if (!match) return notFound();
    const key = members.has(match[1]) ? match[1] : [...members].find(([, one]) => one.contact_id === match[1])?.[0];
    let one = members.get(key);
    if (method === "PUT" && !one) {
      one = { contact_id: `c${nextId++}`, email_address: body.email_address, status: body.status_if_new, interests: {}, merge_fields: {} };
      apply(one, body);
      members.set(hashOf(body.email_address), one);
      return json(200, one);
    }
    if (!one) return notFound();
    if (method === "GET") return json(200, one);
    if (match[2]) {
      members.delete(key);
      return new Response(null, { status: 204 });
    }
    if (body.status === "subscribed" && one.compliance) return json(400, { title: "Member In Compliance State", detail: ADA });
    apply(one, body);
    return json(200, one);
  };
  return { members, requests, fields, groups, fetch, held: (address = ADA) => members.get(hashOf(address)) };
}

const setUp = (settings = SETTINGS, fake = fakeMailchimp()) => ({
  fake,
  service: mailchimpContactService(),
  context: { settings, fetch: fake.fetch, signal: new AbortController().signal },
});

contactServiceContract("mailchimp", setUp);

const writes = (fake) => fake.requests.filter(({ method }) => method !== "GET").length;

test("mailchimp: calls the key's own server, with the key in its header", async () => {
  const { service, context, fake } = setUp();
  await service.activate(ADA, proof("weekly"), context);
  for (const { host, headers } of fake.requests) {
    assert.equal(host, "us6.api.mailchimp.com");
    assert.equal(headers.authorization, "Bearer testkey-us6");
  }
});

test("mailchimp: the reference is not worked out from the address", async () => {
  const { service, context } = setUp();
  const { reference } = await service.activate(ADA, proof("weekly"), context);
  assert.ok(reference !== hashOf(ADA) && !reference.includes("ada"));
});

test("mailchimp: a refusal to subscribe again leaves them blocked, and says where to go", async () => {
  const { service, context, fake } = setUp();
  await service.activate(ADA, proof("weekly", "monthly"), context);
  await service.suppress(ADA, context);
  fake.held().compliance = true;
  await assert.rejects(service.activate(ADA, proof("weekly"), context), (error) => {
    assert.deepEqual([error.name, error.resubscribeAtService], ["MailchimpComplianceState", true]);
    assert.doesNotMatch(error.message, /ada/);
    return true;
  });
  assert.equal(fake.held().status, "unsubscribed");
});

test("mailchimp: a failure at any step leaves a blocked contact blocked", async () => {
  const blocked = async () => {
    const set = setUp();
    await set.service.activate(ADA, proof("weekly"), set.context);
    await set.service.suppress(ADA, set.context);
    return set;
  };
  const total = await (async () => {
    const { service, context, fake } = await blocked();
    const before = fake.requests.length;
    await service.activate(ADA, proof("monthly"), context);
    return fake.requests.length - before;
  })();
  // Not the last, which only reads back after the block is lifted.
  for (let failing = 0; failing < total - 1; failing++) {
    const { service, context, fake } = await blocked();
    let count = 0;
    const fetch = async (url, init) => (count++ === failing ? new Response(null, { status: 503 }) : context.fetch(url, init));
    await assert.rejects(service.activate(ADA, proof("monthly"), { ...context, fetch }));
    assert.equal(fake.held().status, "unsubscribed", `request ${failing}`);
  }
});

test("mailchimp: keeps proof of consent or adds no one to a group", async () => {
  const long = proof("weekly");
  long.weekly.policyVersion = "p".repeat(300);
  const { service, context, fake } = setUp();
  await assert.rejects(service.activate(ADA, long, context), { name: "MailchimpConsentNotKept" });
  assert.equal(writes(fake), 0);

  // A proof of the sizes the plugin gives fits.
  const real = {
    weekly: {
      requestedAt: "2027-01-01T10:00:00.000Z",
      confirmedAt: "2027-01-01T10:05:00.000Z",
      source: "form",
      textVersion: "2027-01-01",
      policyVersion: "f".repeat(64),
    },
  };
  assert.deepEqual((await service.activate(ADA, real, context)).consent, real);

  const none = setUp();
  none.fake.fields.length = 0;
  await assert.rejects(none.service.activate(ADA, proof("weekly"), none.context), /consent fields/);
  assert.equal(writes(none.fake), 0);
});

test("mailchimp: leaves groups that are not the site's alone", async () => {
  const { service, context, fake } = setUp();
  const { reference } = await service.activate(ADA, proof("weekly"), context);
  fake.held().interests.g9 = true;
  await service.unsubscribe(reference, null, context);
  assert.equal(fake.held().interests.g9, true);
});

test("mailchimp: does not lift a block that covers groups not the site's", async () => {
  const { service, context, fake } = setUp();
  await service.activate(ADA, proof("weekly"), context);
  fake.held().interests.g9 = true;
  await service.suppress(ADA, context);
  const written = writes(fake);
  await assert.rejects(service.activate(ADA, proof("weekly"), context), {
    name: "MailchimpBlockCoversOtherGroups",
    resubscribeAtService: true,
  });
  assert.equal(writes(fake), written);
  assert.equal(fake.held().status, "unsubscribed");
});

test("mailchimp: lifting a block drops the proof of newsletters not confirmed again", async () => {
  const { service, context, fake } = setUp();
  await service.activate(ADA, proof("weekly", "monthly"), context);
  await service.suppress(ADA, context);
  await service.activate(ADA, proof("weekly"), context);
  assert.equal(fake.held().merge_fields.CONSMONTH, "");
});

test("mailchimp: refuses bad settings without calling Mailchimp", async () => {
  for (const change of [
    { apiKey: "nokey" },
    { apiKey: "key-us6.evil.example" },
    { audienceId: "../aud" },
    { groupCategory: "" },
    { groups: "weekly=g3, monthly=g3" },
    { consentFields: "weekly=CONSWEEK" },
    { consentFields: "weekly=lower, monthly=CONSMONTH" },
  ]) {
    const { service, context, fake } = setUp({ ...SETTINGS, ...change });
    assert.throws(() => service.checkSettings(context.settings), /check these in the plugin's settings/);
    await assert.rejects(service.find(ADA, context), /check these/);
    assert.equal(fake.requests.length, 0);
  }
  // Where someone is to be added or emailed, every newsletter of the site's must be set up.
  const { service: mailchimp, context: set } = setUp(SETTINGS);
  assert.throws(() => mailchimp.checkSettings(set.settings, ["weekly", "not-set-up"]), /group IDs/);
  mailchimp.checkSettings(set.settings, ["weekly", "monthly"]);
  const wrong = setUp({ ...SETTINGS, audienceId: "other" });
  await assert.rejects(wrong.service.find(ADA, wrong.context), /audience ID/);
});

test("mailchimp: failures say whether to try again, and quote nothing", async () => {
  for (const [status, name, retryable] of [
    [401, "MailchimpUnauthorized", true],
    [429, "MailchimpRateLimited", true],
    [503, "MailchimpHttp503", true],
    [400, "MailchimpHttp400", false],
  ]) {
    const { service, context } = setUp();
    const fetch = async () => new Response(`${ADA} is wrong`, { status });
    await assert.rejects(service.find(ADA, { ...context, fetch }), (error) => {
      assert.deepEqual([error.name, error.retryable, error.status], [name, retryable, status]);
      assert.doesNotMatch(error.message, /ada/);
      return true;
    });
  }
  const { service, context } = setUp();
  const answer = async () => new Response("{}", { status: 200 });
  await assert.rejects(service.find(ADA, { ...context, fetch: answer }), { name: "MailchimpUnexpectedAnswer" });
  const fetch = async (url) => {
    throw new TypeError(`fetch failed for ${url}`);
  };
  await assert.rejects(service.find(ADA, { ...context, fetch }), { name: "MailchimpUnreachable (TypeError)" });
});

test("mailchimp: a reference it did not give never reaches a URL", async () => {
  const { service, context, fake } = setUp();
  await service.unsubscribe("../aud", null, context);
  assert.equal(fake.requests.length, 0);
});
