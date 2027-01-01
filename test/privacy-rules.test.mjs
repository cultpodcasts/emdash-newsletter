// The written privacy and email rules, each as a test named after it, against a running site in the
// fake email world (email-world.mjs). docs/compliance-matrix.md says which regulation asks for what,
// and what no test here can check. A rule's number in that document starts the test's name.
import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { join } from "node:path";
import { test } from "node:test";
import { libsqlSubscriberStore } from "@cultpodcasts/emdash-newsletter-sql";
import { createClient } from "@libsql/client";
import { openVaults } from "../packages/core/dist/vault.js";
import {
  ADMIN_EMAIL,
  closeAfter,
  CONTACT,
  DAY,
  linkIn,
  PLUGIN_ID,
  POSTAL_ADDRESS,
  SITE,
  startSite,
  temporaryDirectory,
  TEST_ADDRESS,
} from "./email-world.mjs";

const READER = "reader@example.org";
const OTHER = "other@example.org";
const addressId = async (email) => (await openVaults())[0].idFor(email);
const deliveriesFor = async (s, email) => {
  const id = await addressId(email);
  return (await s.documents("deliveries")).filter((d) => d.id.endsWith(`/${id}`)).map((d) => d.data);
};
const recordFor = async (s, email) => {
  const id = await addressId(email);
  return (await s.documents("subscribers")).find((d) => d.id === id)?.data;
};
const policyText = ({ sections }) =>
  sections.flatMap((section) => [section.heading, ...section.blocks.flatMap((b) => b.text ?? b.items)]).join("\n");
const privacyPolicy = async (s) => {
  const response = await s.request("privacy-policy", { method: "GET" });
  assert.equal(response.status, 200);
  return (await response.json()).data;
};

// Consent ---------------------------------------------------------------------------------------

test("C1 no newsletter is sent to an address before it has confirmed", async () => {
  const s = await startSite();
  await s.signupForm(READER);
  assert.equal(s.emails(READER).length, 1);
  assert.deepEqual(await s.sendRoundup(), []);
  assert.equal(s.emails(READER).length, 1, "only the request to confirm");
});

test("C2 opening a link from an email changes nothing: confirming and unsubscribing take a button press", async () => {
  const s = await startSite();
  await s.signupForm(READER);
  const confirm = linkIn(s.lastTo(READER), "token");
  await s.open(confirm);
  await s.open(confirm);
  assert.equal((await recordFor(s, READER)).status, "pending");

  await s.press(confirm, "Confirm");
  const [roundup] = await s.sendRoundup();
  await s.open(linkIn(roundup, "unsubscribe", "all newsletters"));
  // A scanner opening the one-click address itself, with a GET.
  const oneClick = new URL(roundup.headers["List-Unsubscribe"].slice(1, -1));
  const opened = await s.request(`unsubscribe${oneClick.search}`, { method: "GET" });
  assert.equal(opened.status, 303);
  assert.equal((await recordFor(s, READER)).status, "active");
});

test("C3 consent is never assumed: nothing is pre-ticked, and a signup naming no newsletter is refused", async () => {
  const s = await startSite();
  assert.equal(await s.signupForm(READER, []), "/newsletter?result=invalid-signup");
  assert.equal(s.emails().length, 0);
  assert.deepEqual(await s.documents("subscribers"), []);

  await s.signupForm(READER);
  const page = await s.open(linkIn(s.lastTo(READER), "token"));
  assert.doesNotMatch(page.html, /checked/i);
  // The plugin has no signup form of its own; the one it tells sites to use.
  const readme = await readFile(new URL("../README.md", import.meta.url), "utf8");
  const form = readme.match(/<form method="post"[\s\S]*?<\/form>/)[0];
  assert.match(form, /type="checkbox"[^>]*required/);
  assert.doesNotMatch(form, /checked/i);
});

test("C4 proof of consent is kept: when, which wording, which privacy text, and by which route", async () => {
  const s = await startSite();
  await s.signupForm(READER);
  assert.match(s.lastTo(READER).text, /I want to receive the newsletters named in this email/);
  const requestedAt = new Date(s.clock.now).toISOString();
  s.clock.now += 60_000;
  await s.press(linkIn(s.lastTo(READER), "token"), "Confirm");
  const { version } = await privacyPolicy(s);
  assert.deepEqual((await recordFor(s, READER)).subscriptions.weekly, {
    requestedAt,
    textVersion: "1",
    source: "form",
    confirmedAt: new Date(s.clock.now).toISOString(),
    policyVersion: version,
  });
});

test("C5 (#296) someone who unsubscribed may rejoin, and only by confirming again", async () => {
  const s = await startSite();
  await s.subscribe(READER);
  const [roundup] = await s.sendRoundup();
  await s.oneClick(roundup);
  s.clock.now += DAY;
  await s.signupForm(READER);
  assert.equal((await recordFor(s, READER)).status, "unsubscribed");
  assert.deepEqual(await s.sendRoundup({ title: "Not yet" }), []);
  await s.press(linkIn(s.lastTo(READER), "token"), "Confirm");
  assert.equal((await s.sendRoundup({ title: "Again" })).length, 1);
});

// Withdrawal ------------------------------------------------------------------------------------

test("W1 newsletters and the already-subscribed email can be unsubscribed from, by link or in one click, without signing in", async () => {
  const s = await startSite();
  await s.subscribe(READER);
  const [roundup] = await s.sendRoundup();
  for (const part of [roundup.text, roundup.html]) {
    assert.match(part, /\?unsubscribe=u1\.[0-9a-f]+\.weekly\./);
    assert.match(part, /\?unsubscribe=u1\.[0-9a-f]+\._all\./);
  }
  assert.match(roundup.headers["List-Unsubscribe"], /^<https:\/\/news\.example\.com\/.+>$/);
  assert.equal(await s.oneClick(roundup), 200);
  assert.deepEqual(await s.sendRoundup({ title: "Next" }), [], "honoured at once");

  // Signing up again once confirmed: the email saying so offers the same ways out.
  await s.subscribe(OTHER);
  s.clock.now += DAY;
  await s.signupForm(OTHER);
  const already = s.lastTo(OTHER);
  assert.doesNotMatch(already.text, /\?token=/, "not a request to confirm");
  for (const part of [already.text, already.html]) {
    assert.match(part, /\?unsubscribe=u1\.[0-9a-f]+\.weekly\./);
    assert.match(part, /\?unsubscribe=u1\.[0-9a-f]+\._all\./);
  }
  assert.equal(await s.oneClick(already), 200);
  assert.deepEqual(await s.sendRoundup({ title: "Later" }), []);
});

test("W2 an unsubscribe link still works years later", async () => {
  const s = await startSite();
  await s.subscribe(READER);
  const [roundup] = await s.sendRoundup();
  s.clock.now += 3 * 365 * DAY;
  assert.equal(
    await s.press(linkIn(roundup, "unsubscribe", "all newsletters"), "all newsletters"),
    "/newsletter?result=unsubscribed-all",
  );
});

test("W3 (#293) an admin may lift any bounce or complaint, but never a person's own unsubscribe", async () => {
  const s = await startSite();
  await s.subscribe(READER);
  await s.subscribe(OTHER);
  const roundups = await s.sendRoundup();
  await s.oneClick(roundups.find((m) => m.to === OTHER));
  await s.report("ses", "complaint", READER);
  await s.report("ses", "bounce", OTHER);

  assert.equal((await s.admin("/suppressions", "lift", { address: READER })).toast.type, "success");
  assert.equal((await s.admin("/suppressions", "lift", { address: OTHER })).toast.type, "success");
  assert.equal((await s.admin("/suppressions", "lift", { address: OTHER })).toast.type, "error");
  assert.deepEqual((await s.exportData(OTHER)).notEmailed, { unsubscribed: true, reported: null });
  assert.deepEqual((await s.exportData(READER)).notEmailed, { unsubscribed: false, reported: null });
});

// Data minimisation and security ----------------------------------------------------------------

test("M1 only the address, chosen newsletters and proof of consent are kept: no names or IP addresses", async () => {
  const s = await startSite();
  await s.request("signup-form", {
    headers: {
      "content-type": "application/x-www-form-urlencoded",
      origin: SITE,
      "x-forwarded-for": "203.0.113.77",
      "cf-connecting-ip": "203.0.113.77",
      "user-agent": "ExampleBrowser/1.0",
    },
    body: new URLSearchParams([["email", READER], ["newsletter", "weekly"], ["name", "Ada Example"], ["phone", "0100"]]).toString(),
  });
  await s.press(linkIn(s.lastTo(READER), "token"), "Confirm");
  const dump = await s.dump();
  for (const extra of ["Ada Example", "203.0.113.77", "ExampleBrowser"]) assert.ok(!dump.includes(extra), extra);
  assert.deepEqual(
    Object.keys(await recordFor(s, READER)).sort(),
    [
      "asked", "createdAt", "email", "emailTimes", "keyId", "pending", "pendingSince", "sendFailed", "status",
      "subscriptions", "token", "tokenExpiresAt", "tokenHash", "updatedAt", "usedTokenExpiresAt", "usedTokenHash",
    ],
  );
});

test("M2 newsletters and signup emails carry no open or click tracking", async () => {
  for (const provider of ["ses", "postmark"]) {
    const s = await startSite({ provider });
    await s.subscribe(READER);
    await s.sendRoundup();
    for (const message of s.emails()) {
      assert.deepEqual(
        message.tracking,
        provider === "ses"
          ? { ClickTrackingEnabled: "DISABLED", OpenTrackingEnabled: "DISABLED" }
          : { TrackOpens: false, TrackLinks: "None" },
      );
      assert.doesNotMatch(message.html, /<img|<script/i);
    }
  }
});

test("S1 subscriber addresses are encrypted at rest: no table of the site's database holds one", async () => {
  const s = await startSite();
  const absent = async (when) => {
    const dump = await s.dump();
    for (const address of [READER, OTHER]) assert.ok(!dump.toLowerCase().includes(address), `${when}: ${address}`);
  };
  await s.signupForm(READER);
  await absent("waiting");
  await s.press(linkIn(s.lastTo(READER), "token"), "Confirm");
  await s.subscribe(OTHER);
  const roundups = await s.sendRoundup();
  await absent("sent");
  await s.signupForm(READER);
  await s.oneClick(roundups.find((m) => m.to === READER));
  s.clock.now += DAY;
  await s.signupForm(READER);
  await s.report("postmark", "bounce", OTHER);
  await s.admin("/subscribers", "download", { address: READER });
  await absent("after unsubscribing, rejoining, a bounce and an export");
});

test("S2 logs hold no address and no link token", async () => {
  const s = await startSite();
  await s.subscribe(READER);
  const token = linkIn(s.lastTo(READER), "token").split("token=")[1];
  const [roundup] = await s.sendRoundup();
  const unsubscribe = linkIn(roundup, "unsubscribe", "all newsletters").split("unsubscribe=")[1];
  await s.report("resend", "bounce", READER, { forged: true });
  await s.report("resend", "bounce", READER);
  await s.admin("/suppressions", "lift", { address: READER });
  await s.admin("/subscribers", "erase", { address: READER });
  const logs = s.logs();
  assert.match(logs, /newsletter address suppressed/, "the logs were captured");
  for (const secret of [READER, token, unsubscribe]) assert.ok(!logs.includes(secret), secret);
});

test("S3 only a signed-in admin reaches the list: anyone else, signed in or not, is refused", async () => {
  const s = await startSite();
  await s.subscribe(READER);
  for (const [who, signedIn, status] of [["anonymous", false, 401], ["an editor", "editor", 403]]) {
    for (const path of ["admin", "mcp-prepare", "mcp-preview", "mcp-test-send"]) {
      const response = await s.request(path, {
        signedIn,
        headers: { "content-type": "application/json", "x-emdash-request": "1" },
        body: JSON.stringify({ page: "/subscribers", type: "block_action", action_id: "download", value: { address: READER } }),
      });
      assert.equal(response.status, status, `${who}: ${path}`);
      assert.ok(!(await response.text()).includes(READER), `${who}: ${path}`);
    }
  }
});

test("S4 (#299) an admin-scoped API token gets counts only, and can neither read nor change anyone", async () => {
  const s = await startSite();
  await s.subscribe(READER);
  const token = await s.token(["admin"]);
  const before = JSON.stringify(await s.documents("subscribers"));
  for (const page of ["/subscribers", "/suppressions"]) {
    for (const action_id of ["page", "view", "download", "erase", "remove", "lift", "lookup"]) {
      const response = await s.request("admin", {
        headers: { authorization: `Bearer ${token}`, "content-type": "application/json", "x-emdash-request": "1" },
        body: JSON.stringify({ page, type: "block_action", action_id, value: { address: READER }, values: { address: READER } }),
      });
      const text = await response.text();
      assert.equal(response.status, 200, text);
      assert.ok(!text.includes(READER), `${page} ${action_id}`);
    }
  }
  assert.equal(JSON.stringify(await s.documents("subscribers")), before);
});

test("S5 (#299, #43) the MCP tools give counts, never an address, and test only to the test address", async () => {
  const s = await startSite();
  await s.subscribe(READER);
  const { post } = await s.approveRoundup();
  await s.enableMcpTools();
  const token = await s.token([`mcp:tools:${PLUGIN_ID}`]);
  const listed = await s.mcp(token, "tools/list");
  assert.deepEqual(
    [...new Set(listed.text.match(new RegExp(`${PLUGIN_ID}__[a-z_]+`, "g")))].sort(),
    ["roundup_prepare", "roundup_preview", "roundup_test_send"].map((tool) => `${PLUGIN_ID}__${tool}`),
  );
  const before = s.emails().length;
  for (const [tool, args] of [
    ["roundup_prepare", {}],
    ["roundup_preview", { post, newsletter: "weekly" }],
    ["roundup_test_send", { post, newsletter: "weekly" }],
  ]) {
    const { status, text } = await s.mcp(token, "tools/call", { name: `${PLUGIN_ID}__${tool}`, arguments: args });
    assert.equal(status, 200, text);
    assert.doesNotMatch(text, /isError\\?":\s*true/);
    for (const address of [READER, TEST_ADDRESS, ADMIN_EMAIL]) assert.ok(!text.includes(address), `${tool}: ${address}`);
  }
  assert.deepEqual(s.emails().slice(before).map(({ to }) => to), [TEST_ADDRESS]);
});

test("S6 (#295) reports are taken from an anonymous caller only when the service's own proof holds", async () => {
  const s = await startSite();
  await s.subscribe(READER);
  for (const provider of ["ses", "postmark", "resend"]) {
    assert.equal(await s.report(provider, "bounce", READER, { forged: true }), 403, provider);
  }
  assert.equal((await recordFor(s, READER)).status, "active");
  assert.equal(await s.report("ses", "bounce", READER), 200);
});

// Deletion and retention ------------------------------------------------------------------------

test("R1 a signup never confirmed is deleted within 7 days", async () => {
  const s = await startSite();
  await s.signupForm(READER);
  s.clock.now += 7 * DAY;
  await s.purge();
  assert.deepEqual(await s.documents("subscribers"), []);
});

test("R2 the hash of a used confirmation link is removed once the link has expired", async () => {
  const s = await startSite();
  await s.subscribe(READER);
  assert.ok((await recordFor(s, READER)).usedTokenHash);
  s.clock.now += 2 * DAY;
  await s.purge();
  assert.equal((await recordFor(s, READER)).usedTokenHash, null);
});

test("R3 (#303) unsubscribing deletes that person's records of finished round-ups, however it is done", async () => {
  const ways = {
    link: (s, roundup) => s.oneClick(roundup),
    "the email service": (s) => s.report("postmark", "unsubscribe", READER),
    "an admin": (s) => s.admin("/subscribers", "remove", { address: READER }),
  };
  for (const [way, unsubscribe] of Object.entries(ways)) {
    const s = await startSite();
    await s.subscribe(READER);
    await s.subscribe(OTHER);
    const roundups = await s.sendRoundup();
    assert.equal((await deliveriesFor(s, READER)).length, 1);
    await unsubscribe(s, roundups.find((m) => m.to === READER));
    assert.deepEqual(await deliveriesFor(s, READER), [], way);
    assert.equal((await deliveriesFor(s, OTHER)).length, 1, "nobody else's");
  }
});

test("R4 (#297, #301) after unsubscribing from everything or erasure only the keyed hash is kept: no address, consent or send times", async () => {
  for (const leave of [
    (s, roundup) => s.oneClick(roundup),
    (s) => s.admin("/subscribers", "erase", { address: READER }),
  ]) {
    const s = await startSite();
    await s.subscribe(READER);
    const [roundup] = await s.sendRoundup();
    await leave(s, roundup);
    const record = await recordFor(s, READER);
    assert.deepEqual(record, { status: "unsubscribed", keyId: record.keyId });
    assert.deepEqual(await deliveriesFor(s, READER), []);
    assert.deepEqual(await s.documents("cleanups"), []);
  }
});

test("R5 (#301) erasure keeps the note of a bounce or complaint with the keyed hash, so they stay unemailed", async () => {
  const s = await startSite();
  await s.subscribe(READER);
  await s.report("ses", "complaint", READER);
  await s.admin("/subscribers", "erase", { address: READER });
  const record = await recordFor(s, READER);
  assert.deepEqual(record, { status: "unsubscribed", keyId: record.keyId, reason: "complaint" });
  assert.equal(await s.signupForm(READER), "/newsletter?result=check-email");
  assert.equal(s.emails(READER).length, 1, "nothing more is sent to them");
});

test("R6 (#303, #301) for a round-up still going, only which one and how it ended is kept, and it is not sent twice", async () => {
  const s = await startSite({ options: { sendBatchSize: 1 } });
  await s.subscribe(READER);
  await s.subscribe(OTHER);
  const { id } = await s.approveRoundup();
  await s.sendBatch();
  const [first] = s.emails().filter((m) => m.subject === "This week");
  await s.oneClick(first);
  const [kept, ...more] = await deliveriesFor(s, first.to);
  const { subscriber, ...rest } = kept;
  assert.deepEqual([rest, more], [{ campaign: id, state: "sent", cut: true }, []]);
  assert.match(subscriber, /^[0-9a-f]{64}$/);
  s.clock.now += DAY;
  await s.subscribe(first.to);
  for (let i = 0; i < 5 && (await s.sendStatus(id)) === "sending"; i++) await s.sendBatch();
  assert.equal(await s.sendStatus(id), "sent");
  assert.equal(s.emails(first.to).filter((m) => m.subject === "This week").length, 1);
  assert.deepEqual(await deliveriesFor(s, first.to), [], "deleted once the send has finished");
});

test("R7 (#301) delivery records are deleted 30 days after a send finishes, and nobody is sent it again", async () => {
  const s = await startSite();
  await s.subscribe(READER);
  const { post, id } = await s.approveRoundup();
  await s.sendBatch();
  assert.equal(await s.sendStatus(id), "sent");
  // Both of the plugin's tasks, more than once, as they would have run many times by then.
  const tasks = async () => {
    for (let i = 0; i < 3; i++) {
      await s.purge();
      await s.sendBatch();
    }
  };
  s.clock.now += 30 * DAY - 1;
  await tasks();
  assert.equal((await deliveriesFor(s, READER)).length, 1, "not before");
  s.clock.now += 1;
  await tasks();
  assert.deepEqual(await s.documents("deliveries"), []);

  assert.equal((await s.admin("/roundup", "approve", { post, newsletter: "weekly" })).toast.type, "error");
  await s.sendBatch();
  assert.equal(s.emails(READER).filter((m) => m.subject === "This week").length, 1);
});

test("R8 (#301, #243, #317) with a separate subscriber database, the site's database holds nothing about a subscriber", async () => {
  const directory = await temporaryDirectory("newsletter-list-");
  const client = createClient({ url: `file:${join(directory, "list.db").replaceAll("\\", "/")}` });
  closeAfter(() => client.close());
  const s = await startSite({ store: libsqlSubscriberStore(client), options: { sendBatchSize: 1 } });
  const ids = [await addressId(READER), await addressId(OTHER)];
  const rows = async (table) => (await client.execute(`SELECT id FROM ${table}`)).rows.map(({ id }) => id);
  const nothingHere = async (when) => {
    for (const name of ["subscribers", "deliveries", "cleanups"]) assert.deepEqual(await s.documents(name), [], `${when}: ${name}`);
    const dump = await s.dump();
    for (const id of ids) assert.ok(!dump.includes(id), `${when}: the site's database names a subscriber`);
    // A position in the list is an encoded subscriber reference, so it may not be here either.
    for (const { data } of await s.documents("sends")) assert.match(data.cursor ?? "ref:", /^ref:/, when);
  };
  await s.subscribe(READER);
  await s.subscribe(OTHER);
  const { id } = await s.approveRoundup();
  await s.sendBatch();
  assert.equal(await s.sendStatus(id), "sending");
  assert.equal((await rows("newsletter_deliveries")).length, 1, "the record is in the other database");
  assert.equal((await rows("newsletter_send_positions")).length, 1);
  await nothingHere("part way through a send");

  const [first] = s.emails().filter((m) => m.subject === "This week");
  await s.oneClick(first);
  await nothingHere("after an unsubscribe");
  for (let i = 0; i < 5 && (await s.sendStatus(id)) === "sending"; i++) await s.sendBatch();
  assert.equal(await s.sendStatus(id), "sent");
  assert.deepEqual(await rows("newsletter_send_positions"), [], "no position outlives the send");
  assert.equal(s.emails().filter((m) => m.subject === "This week").length, 2);
  await nothingHere("after the send");

  const other = first.to === READER ? OTHER : READER;
  assert.equal((await s.exportData(other)).roundups.length, 1);
  await s.admin("/subscribers", "erase", { address: other });
  assert.deepEqual(await rows("newsletter_deliveries"), [], "erasure reaches them there");
  await nothingHere("after erasure");
});

test("R9 (#316, #317) records in a separate subscriber database are deleted 30 days after a send finishes", async () => {
  const directory = await temporaryDirectory("newsletter-list-");
  const client = createClient({ url: `file:${join(directory, "list.db").replaceAll("\\", "/")}` });
  closeAfter(() => client.close());
  const s = await startSite({ store: libsqlSubscriberStore(client) });
  const count = async () => (await client.execute("SELECT COUNT(*) AS total FROM newsletter_deliveries")).rows[0].total;
  await s.subscribe(READER);
  const { id } = await s.approveRoundup();
  await s.sendBatch();
  assert.equal(await s.sendStatus(id), "sent");
  s.clock.now += 30 * DAY - 1;
  await s.sendBatch();
  assert.equal(Number(await count()), 1);
  s.clock.now += 1;
  await s.sendBatch();
  assert.equal(Number(await count()), 0);
  assert.equal((await s.documents("sends"))[0].data.counts.sent, 1);
});

test("R10 (#324) a cancelled send's records are deleted after 30 days, and it can then never be sent again", async () => {
  const s = await startSite({ options: { sendBatchSize: 1 } });
  await s.subscribe(READER);
  await s.subscribe(OTHER);
  const { post, id } = await s.approveRoundup();
  await s.sendBatch();
  await s.admin("/roundup", "cancel", { id });
  s.clock.now += 30 * DAY;
  await s.sendBatch();
  assert.deepEqual(await s.documents("deliveries"), []);
  const preview = await s.admin("/roundup", "preview", { post, newsletter: "weekly" }, { type: "form_submit" });
  assert.match(JSON.stringify(preview.blocks), /cancelled more than 30 days ago/);
  assert.doesNotMatch(JSON.stringify(preview.blocks), /"action_id":"approve"/);
  assert.equal(s.emails().filter((m) => m.subject === "This week").length, 1);
});

// Rights ----------------------------------------------------------------------------------------

test("A1 one person's data can be exported: consent, what was sent and whether they are emailed, and no secrets", async () => {
  const s = await startSite();
  await s.subscribe(READER);
  await s.sendRoundup();
  const data = await s.exportData(READER);
  assert.deepEqual(Object.keys(data).sort(), ["address", "deletionsWaiting", "exportedAt", "list", "notEmailed", "retention", "roundups"]);
  // How long it is kept goes with the copy (Swiss FADP art. 25, #318), as the privacy text says it.
  const { sections } = await privacyPolicy(s);
  const { blocks } = sections.find(({ id }) => id === "newsletter-retention");
  assert.deepEqual(data.retention, blocks.flatMap((b) => b.text ?? b.items));
  assert.match(data.retention.join("\n"), /30 days after it has finished sending/);
  assert.ok(data.list[0].subscriptions.weekly.confirmedAt);
  assert.equal(data.roundups.length, 1);
  // Not the link's token or its hashes, which would work as the link.
  assert.doesNotMatch(JSON.stringify(data), /"(token|tokenHash|usedTokenHash|email)":/);
});

// What people are told --------------------------------------------------------------------------

test("N1 (CAN-SPAM) each newsletter says who sent it and from where, why, and has the post's title as subject", async () => {
  const s = await startSite();
  await s.subscribe(READER);
  const [roundup] = await s.sendRoundup({ title: "The real title" });
  assert.match(roundup.from, /"Example News" <news@example\.com>/);
  assert.equal(roundup.subject, "The real title");
  for (const part of [roundup.text, roundup.html]) {
    assert.ok(part.includes(POSTAL_ADDRESS));
    assert.ok(part.includes(`Sent by Example News, ${POSTAL_ADDRESS}. Contact: ${CONTACT}`), part);
    assert.match(part, /You are receiving this because you subscribed/);
  }
});

test("N2 (CAN-SPAM, CASL) a newsletter cannot be approved without a postal address and a contact", async () => {
  for (const key of ["postalAddress", "contactDetails"]) {
    const s = await startSite();
    await s.subscribe(READER);
    // Taken away after the signup, which needs them too (N8).
    await s.access.set(key, "");
    await assert.rejects(s.approveRoundup(), /approval is not offered/);
    assert.equal(s.emails(READER).length, 1);
  }
});

test("N3 every email to a subscriber links the privacy notice", async () => {
  const s = await startSite();
  await s.subscribe(READER);
  await s.signupForm(READER, ["extra"]);
  s.clock.now += DAY;
  await s.signupForm(READER);
  await s.sendRoundup();
  assert.equal(s.emails(READER).length, 4, "two requests to confirm, one already subscribed, one newsletter");
  for (const message of s.emails(READER)) {
    for (const part of [message.text, message.html]) assert.ok(part.includes(`${SITE}/privacy`), message.subject);
  }
});

test("N4 (#43, #301) the public privacy text names the email service and says what is kept, how long, and what erasure leaves", async () => {
  const s = await startSite({ options: { privacy: { contact: "privacy@example.org", backupRetention: "at most 30 days" } } });
  const text = policyText(await privacyPolicy(s));
  for (const fact of [
    /sent through Amazon SES/,
    /eu-west-1 region/,
    /stored encrypted/,
    /do not track/,
    /deleted within 7 days/,
    /keep the code calculated from your address/,
    /Backups are kept for at most 30 days/,
    /ask us to erase it\. To ask, contact privacy@example\.org/,
  ]) {
    assert.match(text, fact);
  }
});

const WITHDRAWAL = /You can withdraw your consent at any time/;
const SENDER_LINE = `Sent by Example News, ${POSTAL_ADDRESS}. Contact: ${CONTACT}`;

test("N6 (#321, CASL) the signup form is given who is asking, a postal address, a contact and the right to withdraw", async () => {
  const s = await startSite();
  // Anyone can read it, as the form's page is public.
  const response = await s.request("signup-notice", { method: "GET" });
  assert.equal(response.status, 200);
  const { sender, text } = (await response.json()).data;
  assert.deepEqual(sender, { name: "Example News", postalAddress: POSTAL_ADDRESS, contact: CONTACT });
  assert.equal(text[0], SENDER_LINE);
  assert.match(text[1], WITHDRAWAL);
  assert.deepEqual(await s.signupNotice(), { sender, text }, "what a page of the site is given");
  // The plugin has no form of its own; the one it tells sites to use shows these.
  const readme = await readFile(new URL("../README.md", import.meta.url), "utf8");
  assert.match(readme.match(/<form method="post"[\s\S]*?<\/form>/)[0], /notice\.text\.map/);
});

test("N7 (#321, CASL) the confirmation and already-subscribed emails say the same", async () => {
  const s = await startSite();
  await s.subscribe(READER);
  s.clock.now += DAY;
  await s.signupForm(READER);
  assert.equal(s.emails(READER).length, 2);
  for (const message of s.emails(READER)) {
    for (const part of [message.text, message.html]) {
      assert.ok(part.includes(SENDER_LINE), message.subject);
      assert.match(part, WITHDRAWAL);
    }
  }
});

test("N8 (#321, CASL) nobody is asked for consent while the postal address or contact is missing", async () => {
  for (const key of ["postalAddress", "contactDetails"]) {
    const s = await startSite({ settings: { [key]: undefined } });
    assert.equal((await s.request("signup-notice", { method: "GET" })).status, 503);
    assert.equal(await s.signupForm(READER), "/newsletter?result=unavailable");
    assert.equal(s.emails().length, 0);
    assert.deepEqual(await s.documents("subscribers"), []);
  }
});

test("N9 (#321) with CASL switched off, signup and approval need no contact, and CAN-SPAM and withdrawal still hold", async () => {
  const s = await startSite({ settings: { casl: false, contactDetails: undefined, postalAddress: undefined } });
  assert.deepEqual((await s.signupNotice()).text, []);
  await s.subscribe(READER);
  for (const part of [s.lastTo(READER).text, s.lastTo(READER).html]) assert.doesNotMatch(part, /Sent by|withdraw your consent/);
  // CAN-SPAM, still on, asks for the postal address.
  await assert.rejects(s.approveRoundup(), /approval is not offered/);
  await s.access.set("postalAddress", POSTAL_ADDRESS);
  const [roundup] = await s.sendRoundup();
  for (const part of [roundup.text, roundup.html]) {
    assert.ok(part.includes(`Sent by Example News, ${POSTAL_ADDRESS}.`), part);
    assert.ok(!part.includes("Contact:"));
  }
  assert.equal(await s.oneClick(roundup), 200);
  assert.deepEqual(await s.sendRoundup({ title: "After leaving" }), []);
});

test("N10 (CAN-SPAM) a From name of spaces does not leave a newsletter without its sender's name", async () => {
  const s = await startSite();
  await s.subscribe(READER);
  await s.access.set("fromName", "   ");
  const [roundup] = await s.sendRoundup();
  for (const part of [roundup.text, roundup.html]) assert.ok(part.includes(SENDER_LINE), part);
});

for (const casl of [true, false]) {
  for (const canSpam of [true, false]) {
    const state = `CASL ${casl ? "on" : "off"}, CAN-SPAM ${canSpam ? "on" : "off"}`;
    test(`N11 (#321) ${state}: a postal address is needed only by a law that is on; name and unsubscribe stay`, async () => {
      const s = await startSite({ settings: { casl, canSpam } });
      await s.subscribe(READER);
      await s.access.set("postalAddress", "");

      const footer = async (title, line) => {
        const [roundup] = await s.sendRoundup({ title });
        for (const part of [roundup.text, roundup.html]) {
          assert.ok(part.includes(line), part);
          assert.equal(part.includes("Contact:"), casl);
          assert.ok(part.includes("?unsubscribe="));
        }
      };
      const contact = casl ? ` Contact: ${CONTACT}` : "";
      if (casl || canSpam) await assert.rejects(s.approveRoundup(), /approval is not offered/);
      else await footer("No address", `Sent by Example News.${contact}`);

      await s.access.set("postalAddress", POSTAL_ADDRESS);
      await footer("With address", `Sent by Example News, ${POSTAL_ADDRESS}.${contact}`);
    });
  }
}

test("N5 (#301) the privacy text says delivery records go after 30 days, and how a requester is checked", async () => {
  const s = await startSite({ options: { privacy: { contact: "privacy@example.org" } } });
  const text = policyText(await privacyPolicy(s));
  assert.match(text, /We delete the records of who a newsletter was sent to 30 days after it has finished sending/);
  assert.match(
    text,
    /To ask, contact privacy@example\.org\. Make your request by email from the address you signed up with: we use that address to check that the request is yours\./,
  );
});

test("N5 (#301) a request is not said to be by email where the site gives no email address", async () => {
  for (const contact of [undefined, "us through the form at https://example.org/contact", "https://example.org/@newsroom"]) {
    const s = await startSite({ options: { privacy: { contact } } });
    const text = policyText(await privacyPolicy(s));
    assert.match(text, /We use the address you signed up with to check that a request is yours\./, contact);
    assert.doesNotMatch(text, /by email/, contact);
  }
});

test("N12 (#318) an unsubscribed or erased address is said to be kept as a minimal suppression record, linking the ICO", async () => {
  const s = await startSite();
  const { sections } = await privacyPolicy(s);
  const block = sections.flatMap(({ blocks }) => blocks).find(({ link }) => link);
  assert.match(block.text, /unsubscribed from all newsletters, or been erased or removed, .* is a minimal suppression record/);
  assert.match(block.text, /not the address itself, unless that address is signed up again: then we keep it too until/);
  assert.equal(
    block.link.url,
    "https://ico.org.uk/for-organisations/direct-marketing-and-privacy-and-electronic-communications/direct-marketing-guidance/respect-peoples-preferences",
  );
});

test("N12 (#318) the address is kept after leaving one of two newsletters, or signing up again, as the text allows", async () => {
  const s = await startSite();
  await s.subscribe(READER, ["weekly", "extra"]);
  await s.subscribe(OTHER);
  const roundups = await s.sendRoundup();
  const to = (email) => roundups.find((message) => message.to === email);

  await s.oneClick(to(READER));
  assert.ok((await recordFor(s, READER)).email, "one of two left: still subscribed, so not a suppression record");

  await s.oneClick(to(OTHER));
  assert.equal((await recordFor(s, OTHER)).email, undefined, "all left: the address has gone");
  s.clock.now += DAY;
  await s.signupForm(OTHER);
  const waiting = await recordFor(s, OTHER);
  assert.equal(waiting.status, "unsubscribed");
  assert.ok(waiting.email, "signed up again and not confirmed: the address is held with the record");
  s.clock.now += 8 * DAY;
  await s.purge();
  assert.equal((await recordFor(s, OTHER)).email, undefined, "and gone once the request is deleted");
});

test("N13 (#318, Swiss FADP art. 19(4)) the countries data is sent to and the safeguard are named as the site gives them", async () => {
  const bare = await startSite();
  assert.doesNotMatch(policyText(await privacyPolicy(bare)), /is sent to Exampleland|protected there/);
  const s = await startSite({
    options: { privacy: { transferCountries: "Exampleland and Otherland", transferSafeguards: "standard clauses" } },
  });
  assert.match(
    policyText(await privacyPolicy(s)),
    /Your personal information is sent to Exampleland and Otherland\. It is protected there by standard clauses\./,
  );
});
