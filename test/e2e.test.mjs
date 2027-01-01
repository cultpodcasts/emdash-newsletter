// Whole journeys through a running site, in the fake email world (email-world.mjs). Each follows a
// person from the signup form, through what arrives in their mailbox, to what the admin does.
import assert from "node:assert/strict";
import { test } from "node:test";
import { CONTACT, DAY, linkIn, POSTAL_ADDRESS, PROVIDERS, SITE, startSite } from "./email-world.mjs";

const READER = "reader@example.org";
const OTHER = "other@example.org";
/** The services that may carry newsletters. Resend's transport sends signup email only. */
const NEWSLETTER_PROVIDERS = ["ses", "postmark"];

const addresses = (messages) => messages.map(({ to }) => to).sort();

for (const provider of NEWSLETTER_PROVIDERS) {
  test(`${provider}: sign up, confirm from the email, receive an approved round-up, unsubscribe in one click`, async () => {
    const s = await startSite({ provider });
    assert.equal(await s.signupForm(READER), "/newsletter?result=check-email");

    const confirmation = s.lastTo(READER);
    assert.equal(confirmation.provider, provider);
    assert.match(confirmation.subject, /Confirm your subscription to Example News/);
    assert.ok(confirmation.text.includes(`Sent by Example News, ${POSTAL_ADDRESS}. Contact: ${CONTACT}`));
    assert.match(confirmation.text, /You can withdraw your consent at any time/);
    assert.equal(await s.press(linkIn(confirmation, "token"), "Confirm"), "/newsletter?result=confirmed");
    assert.match((await s.open(linkIn(confirmation, "token"))).html, /Already confirmed/);

    const delivered = await s.sendRoundup();
    assert.deepEqual(addresses(delivered), [READER]);
    const [roundup] = delivered;
    assert.equal(roundup.provider, provider);
    assert.equal(roundup.subject, "This week");
    assert.ok(roundup.text.includes("The news of the week") && roundup.text.includes(POSTAL_ADDRESS));
    if (provider === "postmark") assert.equal(roundup.stream, "broadcast");

    assert.equal(await s.oneClick(roundup), 200);
    assert.deepEqual(await s.sendRoundup({ title: "Next week" }), []);
  });
}

test("resend: signup email is sent through it, and a round-up cannot be approved", async () => {
  const s = await startSite({ provider: "resend" });
  await s.subscribe(READER);
  assert.equal(s.lastTo(READER).provider, "resend");
  await assert.rejects(s.approveRoundup(), /approval is not offered/);
  assert.equal(s.emails().length, 1);
});

test("unsubscribe from one newsletter by the link, then from all, then rejoin", async () => {
  const s = await startSite();
  await s.subscribe(READER, ["weekly", "extra"]);
  const [first] = await s.sendRoundup();
  const oneLink = linkIn(first, "unsubscribe", "Unsubscribe from Weekly round-up");

  // Opening the link, as a mail scanner does, changes nothing.
  assert.match((await s.open(oneLink)).html, /Press the button/);
  assert.deepEqual(addresses(await s.sendRoundup({ title: "Still here" })), [READER]);

  assert.equal(await s.press(oneLink, "Unsubscribe from Weekly round-up"), "/newsletter?result=unsubscribed&newsletter=weekly");
  assert.deepEqual(await s.sendRoundup({ title: "Weekly again" }), []);
  const [extra] = await s.sendRoundup({ newsletter: "extra", title: "An extra" });
  assert.equal(extra.to, READER);

  assert.equal(
    await s.press(linkIn(extra, "unsubscribe", "all newsletters"), "all newsletters"),
    "/newsletter?result=unsubscribed-all",
  );
  assert.deepEqual(await s.sendRoundup({ newsletter: "extra", title: "Another extra" }), []);

  s.clock.now += DAY;
  assert.equal(await s.signupForm(READER), "/newsletter?result=check-email");
  const confirmation = s.lastTo(READER);
  assert.deepEqual(await s.sendRoundup({ title: "Before confirming" }), [], "nothing until they confirm");
  assert.equal(await s.press(linkIn(confirmation, "token"), "Confirm"), "/newsletter?result=confirmed");
  assert.deepEqual(addresses(await s.sendRoundup({ title: "Back again" })), [READER]);
});

for (const [from, type] of PROVIDERS.flatMap((from) => [
  [from, "bounce"],
  [from, "complaint"],
])) {
  test(`${from}: a ${type} report stops all email to the address, until an admin lifts it`, async () => {
    const s = await startSite();
    await s.subscribe(READER);
    await s.subscribe(OTHER);

    assert.equal(await s.report(from, type, READER, { forged: true }), 403);
    assert.equal((await s.exportData(READER)).notEmailed.reported, null);
    assert.equal(await s.report(from, type, READER), 200);
    assert.equal((await s.exportData(READER)).notEmailed.reported, type);

    assert.deepEqual(addresses(await s.sendRoundup()), [OTHER]);
    const before = s.emails(READER).length;
    s.clock.now += DAY;
    assert.equal(await s.signupForm(READER), "/newsletter?result=check-email");
    assert.equal(s.emails(READER).length, before, "not even a confirmation email");

    const lifted = await s.admin("/suppressions", "lift", { address: READER });
    assert.equal(lifted.toast.type, "success");
    assert.deepEqual(await s.sendRoundup({ title: "After lifting" }).then(addresses), [OTHER], "lifting subscribes nobody");
    await s.subscribe(READER);
  });
}

test("postmark: an unsubscribe made at the service is honoured, and an admin cannot lift it", async () => {
  const s = await startSite({ provider: "postmark" });
  await s.subscribe(READER);
  assert.equal(await s.report("postmark", "unsubscribe", READER), 200);
  assert.deepEqual(await s.sendRoundup(), []);
  assert.equal((await s.admin("/suppressions", "lift", { address: READER })).toast.type, "error");
  assert.equal((await s.exportData(READER)).notEmailed.unsubscribed, true);
});

test("the admin sees one person's data, erases it, and nothing about them is emailed after", async () => {
  const s = await startSite();
  await s.subscribe(READER, ["weekly", "extra"]);
  await s.sendRoundup();

  const held = await s.exportData(READER);
  assert.equal(held.address, READER);
  assert.deepEqual(Object.keys(held.list[0].subscriptions).sort(), ["extra", "weekly"]);
  assert.deepEqual(
    held.roundups.map(({ title, outcome }) => [title, outcome]),
    [["This week", "sent"]],
  );

  const erased = await s.admin("/subscribers", "erase", { address: READER });
  assert.equal(erased.toast.type, "success");
  const after = await s.exportData(READER);
  assert.deepEqual(after.roundups, []);
  assert.deepEqual(Object.keys(after.list[0]).sort(), ["keyId", "status"]);
  assert.equal(after.notEmailed.unsubscribed, true);
  assert.deepEqual(await s.sendRoundup({ title: "After erasing" }), []);
  assert.ok(!(await s.dump()).includes(READER));
});

test("the links in every email are the site's own", async () => {
  const s = await startSite();
  await s.subscribe(READER);
  await s.signupForm(READER, ["extra"]);
  await s.sendRoundup();
  for (const message of s.emails()) {
    for (const [, link] of message.html.matchAll(/href="([^"]+)"/g)) assert.ok(link.startsWith(`${SITE}/`), link);
  }
});

test("(freedomtimes#325) the one newsletter chosen in the email is all that is asked about, and is named", async () => {
  const s = await startSite();
  await s.subscribe(READER);
  s.clock.now += DAY;
  await s.signupForm(READER); // Signing up again sends the "already subscribed" email.
  const link = linkIn(s.lastTo(READER), "unsubscribe", "Unsubscribe from Weekly round-up");

  const page = await s.open(link);
  assert.deepEqual(page.buttons.map(({ label }) => label), ["Unsubscribe from Weekly round-up"]);
  assert.equal((await s.exportData(READER)).notEmailed.unsubscribed, false, "opening it changes nothing");

  // It was their only newsletter, so everything ends, but the page says what they chose.
  const location = await page.buttons[0].press();
  assert.equal(location, "/newsletter?result=unsubscribed-all&newsletter=weekly");
  assert.equal((await s.exportData(READER)).notEmailed.unsubscribed, true);
  const said = (await s.open(SITE + location)).html;
  assert.match(said, /You are unsubscribed from Weekly round-up\./);
  assert.doesNotMatch(said, /all newsletters/);

  // A newsletter no longer configured has no name, and nothing typed into the address is shown.
  const gone = (await s.open(`${SITE}/newsletter?result=unsubscribed-all&newsletter=gone`)).html;
  assert.match(gone, /You are unsubscribed from that newsletter\./);
  const typed = (await s.open(`${SITE}/newsletter?result=unsubscribed&newsletter=%3Cb%3E`)).html;
  assert.match(typed, /You are unsubscribed from that newsletter\./);
  assert.doesNotMatch(typed, /<b>/);
});
