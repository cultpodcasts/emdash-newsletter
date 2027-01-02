// What any ContactService must do (packages/core/src/contact-service.ts). `setUp` gives a service and
// the context to call it with, over an empty account with lists for "weekly" and "monthly".
// `resubscribes: false` is for a service whose API cannot lift its block, and `deletes: false` for one
// that cannot delete: each must say so, and still leave no one mailable.
import assert from "node:assert/strict";
import { test } from "node:test";

const ADA = "ada+news@example.com";
const BOB = "bob@example.com";

/** Proof of consent for each of these newsletters, as the plugin would give it. */
export const proof = (...newsletters) =>
  Object.fromEntries(
    newsletters.map((newsletter) => [
      newsletter,
      {
        requestedAt: "2027-01-01T10:00:00.000Z",
        confirmedAt: "2027-01-01T10:05:00.000Z",
        textVersion: "1",
        source: "form",
        policyVersion: newsletter,
      },
    ]),
  );

export function contactServiceContract(name, setUp, { resubscribes = true, deletes = true } = {}) {
  const contract = (title, run) => test(`${name}: ${title}`, () => run(setUp()));
  const addresses = async (service, context, newsletter = "weekly") =>
    (await service.recipients(newsletter, { limit: 100 }, context)).items.map(({ address }) => address);

  contract("holds nothing until someone is activated, and then lists them", async ({ service, context }) => {
    assert.equal(await service.find(ADA, context), null);
    const contact = await service.activate(ADA, proof("weekly"), context);
    assert.match(contact.reference, /^[A-Za-z0-9_-]{1,128}$/);
    assert.deepEqual(contact.newsletters, ["weekly"]);
    assert.equal(contact.blocked, false);
    assert.deepEqual(await service.find(ADA, context), contact);
    assert.deepEqual(await addresses(service, context), [ADA]);
    assert.deepEqual(await addresses(service, context, "monthly"), []);
  });

  contract("activating again keeps the reference and what they had", async ({ service, context }) => {
    const first = await service.activate(ADA, proof("weekly"), context);
    const second = await service.activate(ADA, proof("monthly"), context);
    assert.equal(second.reference, first.reference);
    assert.deepEqual([...second.newsletters].sort(), ["monthly", "weekly"]);
  });

  contract("ends one newsletter, then the last, safely repeated", async ({ service, context }) => {
    const { reference } = await service.activate(ADA, proof("weekly", "monthly"), context);
    assert.equal(await service.unsubscribe(reference, "weekly", context), "unsubscribed");
    assert.equal(await service.unsubscribe(reference, "weekly", context), "unsubscribed");
    assert.deepEqual((await service.find(ADA, context)).newsletters, ["monthly"]);
    assert.equal(await service.unsubscribe(reference, "monthly", context), "unsubscribed-all");
    assert.deepEqual(await addresses(service, context, "monthly"), []);
  });

  contract("unsubscribing from everything blocks them until they confirm again", async ({ service, context }) => {
    const { reference } = await service.activate(ADA, proof("weekly", "monthly"), context);
    assert.equal(await service.unsubscribe(reference, null, context), "unsubscribed-all");
    assert.equal(await service.unsubscribe(reference, null, context), "unsubscribed-all");
    assert.deepEqual(await service.find(ADA, context), { reference, newsletters: [], blocked: true, consent: {} });
    assert.deepEqual(await addresses(service, context), []);
    if (!resubscribes) {
      await assert.rejects(service.activate(ADA, proof("weekly"), context), { resubscribeAtService: true });
      assert.deepEqual(await addresses(service, context), []);
      return;
    }
    assert.deepEqual((await service.activate(ADA, proof("weekly"), context)).newsletters, ["weekly"]);
    assert.deepEqual(await addresses(service, context), [ADA]);
  });

  // Keeping them blocked is provisional (cultpodcasts/freedomtimes#351).
  contract("ending the newsletters one at a time blocks them just the same", async ({ service, context }) => {
    const { reference } = await service.activate(ADA, proof("weekly", "monthly"), context);
    await service.unsubscribe(reference, "weekly", context);
    assert.equal((await service.find(ADA, context)).blocked, false);
    await service.unsubscribe(reference, "monthly", context);
    assert.deepEqual(await service.find(ADA, context), { reference, newsletters: [], blocked: true, consent: {} });
  });

  contract("confirming after a report brings back only what was confirmed", async ({ service, context }) => {
    await service.activate(ADA, proof("weekly", "monthly"), context);
    await service.suppress(ADA, context);
    if (!resubscribes) {
      await assert.rejects(service.activate(ADA, proof("weekly"), context), { resubscribeAtService: true });
      assert.deepEqual(await addresses(service, context), []);
      assert.deepEqual(await addresses(service, context, "monthly"), []);
      return;
    }
    const contact = await service.activate(ADA, proof("weekly"), context);
    assert.deepEqual(contact.newsletters, ["weekly"]);
    assert.deepEqual(contact.consent, proof("weekly"));
    assert.deepEqual(await addresses(service, context, "monthly"), []);
  });

  contract("keeps each newsletter's proof of consent while it lasts", async ({ service, context }) => {
    await service.activate(ADA, proof("weekly"), context);
    const { reference } = await service.activate(ADA, proof("monthly"), context);
    assert.deepEqual((await service.find(ADA, context)).consent, proof("weekly", "monthly"));
    const { items } = await service.recipients("monthly", { limit: 10 }, context);
    assert.deepEqual(items[0].consent, proof("monthly").monthly);
    assert.ok(JSON.stringify(await service.exportData(ADA, context)).includes("2027-01-01T10:05:00.000Z"));
    await service.unsubscribe(reference, "weekly", context);
    assert.deepEqual((await service.find(ADA, context)).consent, proof("monthly"));
    assert.ok(!JSON.stringify(await service.exportData(ADA, context)).includes('policyVersion\\":\\"weekly'));
    assert.equal(await service.exportData(BOB, context), null);
  });

  contract("answers an unsubscribe of someone it does not hold", async ({ service, context }) => {
    assert.equal(await service.unsubscribe("999999", "weekly", context), "unsubscribed");
    assert.equal(await service.unsubscribe("999999", null, context), "unsubscribed-all");
  });

  contract("blocks a reported address, and adds none it did not hold", async ({ service, context }) => {
    await service.suppress(BOB, context);
    assert.equal(await service.find(BOB, context), null);
    await service.activate(ADA, proof("weekly"), context);
    await service.suppress(ADA, context);
    await service.suppress(ADA, context);
    assert.equal((await service.find(ADA, context)).blocked, true);
    assert.deepEqual(await addresses(service, context), []);
    assert.deepEqual(await service.counts("weekly", context), { listed: 1, blocked: 1 });
  });

  contract("erases, safely repeated", async ({ service, context }) => {
    const { reference } = await service.activate(ADA, proof("weekly"), context);
    if (deletes) {
      await service.erase(BOB, context);
      await service.erase(ADA, context);
      await service.erase(ADA, context);
      assert.equal(await service.find(ADA, context), null);
    } else {
      // One that cannot delete cannot tell either that it holds nothing, so neither is reported done.
      await assert.rejects(service.erase(BOB, context), { retryable: false });
      await assert.rejects(service.erase(ADA, context), { retryable: false });
      await assert.rejects(service.erase(ADA, context), { retryable: false });
      assert.deepEqual(await service.find(ADA, context), { reference, newsletters: [], blocked: true, consent: {} });
      assert.ok(!JSON.stringify(await service.exportData(ADA, context)).includes("policyVersion"));
    }
    assert.deepEqual(await addresses(service, context), []);
  });

  contract("pages through the recipients", async ({ service, context }) => {
    const all = ["a@example.com", "b@example.com", "c@example.com", "d@example.com", "e@example.com"];
    for (const address of all) await service.activate(address, proof("weekly"), context);
    const seen = [];
    let cursor;
    for (let pages = 0; cursor !== null; pages++) {
      assert.ok(pages < 5);
      const page = await service.recipients("weekly", { limit: 2, ...(cursor ? { cursor } : {}) }, context);
      seen.push(...page.items.map((item) => item.address));
      cursor = page.cursor;
    }
    assert.deepEqual(seen, all);
    assert.deepEqual(await service.counts("weekly", context), { listed: 5, blocked: 0 });
  });
}
