// What any ContactService must do (packages/core/src/contact-service.ts). `setUp` gives a service and
// the context to call it with, over an empty account with lists for "weekly" and "monthly".
import assert from "node:assert/strict";
import { test } from "node:test";

const ADA = "ada+news@example.com";
const BOB = "bob@example.com";

export function contactServiceContract(name, setUp) {
  const contract = (title, run) => test(`${name}: ${title}`, () => run(setUp()));
  const addresses = async (service, context, newsletter = "weekly") =>
    (await service.recipients(newsletter, { limit: 100 }, context)).items.map(({ address }) => address);

  contract("holds nothing until someone is activated, and then lists them", async ({ service, context }) => {
    assert.equal(await service.find(ADA, context), null);
    const contact = await service.activate(ADA, ["weekly"], context);
    assert.match(contact.reference, /^[A-Za-z0-9_-]{1,128}$/);
    assert.deepEqual(contact.newsletters, ["weekly"]);
    assert.equal(contact.blocked, false);
    assert.deepEqual(await service.find(ADA, context), contact);
    assert.deepEqual(await addresses(service, context), [ADA]);
    assert.deepEqual(await addresses(service, context, "monthly"), []);
  });

  contract("activating again keeps the reference and what they had", async ({ service, context }) => {
    const first = await service.activate(ADA, ["weekly"], context);
    const second = await service.activate(ADA, ["monthly"], context);
    assert.equal(second.reference, first.reference);
    assert.deepEqual([...second.newsletters].sort(), ["monthly", "weekly"]);
  });

  contract("ends one newsletter, then the last, safely repeated", async ({ service, context }) => {
    const { reference } = await service.activate(ADA, ["weekly", "monthly"], context);
    assert.equal(await service.unsubscribe(reference, "weekly", context), "unsubscribed");
    assert.equal(await service.unsubscribe(reference, "weekly", context), "unsubscribed");
    assert.deepEqual((await service.find(ADA, context)).newsletters, ["monthly"]);
    assert.equal(await service.unsubscribe(reference, "monthly", context), "unsubscribed-all");
    assert.deepEqual(await addresses(service, context, "monthly"), []);
  });

  contract("unsubscribing from everything blocks them until they confirm again", async ({ service, context }) => {
    const { reference } = await service.activate(ADA, ["weekly", "monthly"], context);
    assert.equal(await service.unsubscribe(reference, null, context), "unsubscribed-all");
    assert.equal(await service.unsubscribe(reference, null, context), "unsubscribed-all");
    assert.deepEqual(await service.find(ADA, context), { reference, newsletters: [], blocked: true });
    assert.deepEqual(await addresses(service, context), []);
    assert.deepEqual((await service.activate(ADA, ["weekly"], context)).newsletters, ["weekly"]);
    assert.deepEqual(await addresses(service, context), [ADA]);
  });

  contract("answers an unsubscribe of someone it does not hold", async ({ service, context }) => {
    assert.equal(await service.unsubscribe("999999", "weekly", context), "unsubscribed");
    assert.equal(await service.unsubscribe("999999", null, context), "unsubscribed-all");
  });

  contract("blocks a reported address, and adds none it did not hold", async ({ service, context }) => {
    await service.suppress(BOB, context);
    assert.equal(await service.find(BOB, context), null);
    await service.activate(ADA, ["weekly"], context);
    await service.suppress(ADA, context);
    await service.suppress(ADA, context);
    assert.equal((await service.find(ADA, context)).blocked, true);
    assert.deepEqual(await addresses(service, context), []);
    assert.deepEqual(await service.counts("weekly", context), { listed: 1, blocked: 1 });
  });

  contract("erases, safely repeated", async ({ service, context }) => {
    await service.activate(ADA, ["weekly"], context);
    await service.erase(ADA, context);
    await service.erase(ADA, context);
    assert.equal(await service.find(ADA, context), null);
    assert.deepEqual(await addresses(service, context), []);
  });

  contract("pages through the recipients", async ({ service, context }) => {
    const all = ["a@example.com", "b@example.com", "c@example.com", "d@example.com", "e@example.com"];
    for (const address of all) await service.activate(address, ["weekly"], context);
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
