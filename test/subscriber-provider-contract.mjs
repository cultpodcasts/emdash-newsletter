// What every subscriber provider must do, through the SubscriberProvider interface alone. To test a
// new provider, call this from a *.test.mjs file, as builtin-subscribers.test.mjs does.
//
// `create({ options, now })` returns, for an empty list:
//   provider  the SubscriberProvider, reading the time from `now`
//   vaults    what to pass to signup
//   held()    how many addresses the provider holds anywhere, confirmed or not
import assert from "node:assert/strict";
import { test } from "node:test";
import { resolveOptions } from "../packages/core/dist/options.js";

const MINUTE = 60_000;
const HOUR = 60 * MINUTE;
const DAY = 24 * HOUR;
const EMAIL = "reader@example.org";
const UNKNOWN_TOKEN = "A".repeat(43);

export function subscriberProviderContract(name, create) {
  const contract = (title, body) =>
    test(`${name}: ${title}`, async () => {
      const clock = { now: Date.parse("2030-01-01T00:00:00Z") };
      const options = resolveOptions({
        newsletters: [
          { id: "weekly", name: "Weekly round-up" },
          { id: "extra", name: "Extra" },
        ],
      });
      const { provider, vaults, held } = await create({ options, now: () => clock.now });
      const signup = (newsletters = ["weekly"], email = EMAIL) =>
        provider.signup({ email, newsletters, source: "json", now: clock.now, vaults });
      await body({ provider, clock, options, signup, held });
    });

  /** A decision to send a confirmation link. */
  const link = async (decision) => {
    const made = await decision;
    assert.equal(made.action, "confirm");
    // The confirmation page refuses anything else.
    assert.match(made.token, /^[A-Za-z0-9_-]{43}$/);
    return made;
  };

  contract("a signup gets a link that confirms once, then says it was used until it expires", async (s) => {
    const made = await link(s.signup());
    assert.deepEqual(made.newsletters, ["weekly"]);
    assert.equal(made.expiresAt, s.clock.now + s.options.confirmHours * HOUR);
    assert.equal(await s.provider.isUsedToken(made.token), false);
    assert.equal(await s.provider.confirm(made.token), "confirmed");
    assert.equal(await s.provider.confirm(made.token), "already-confirmed");
    assert.equal(await s.provider.isUsedToken(made.token), true);
    s.clock.now = made.expiresAt;
    assert.equal(await s.provider.confirm(made.token), "invalid-link");
    assert.equal(await s.provider.isUsedToken(made.token), false);
  });

  contract("unknown, malformed and expired links confirm nothing", async (s) => {
    const made = await link(s.signup());
    for (const token of ["", "nonsense", UNKNOWN_TOKEN]) {
      assert.equal(await s.provider.confirm(token), "invalid-link");
      assert.equal(await s.provider.isUsedToken(token), false);
    }
    s.clock.now = made.expiresAt;
    assert.equal(await s.provider.confirm(made.token), "invalid-link");
  });

  contract("of simultaneous confirms one succeeds", async (s) => {
    const { token } = await link(s.signup());
    const results = await Promise.all([s.provider.confirm(token), s.provider.confirm(token)]);
    assert.deepEqual(results.sort(), ["already-confirmed", "confirmed"]);
  });

  contract("subscriptions are per newsletter, and a subscriber is told so", async (s) => {
    await s.provider.confirm((await link(s.signup())).token);
    s.clock.now += HOUR;
    const more = await link(s.signup(["weekly", "extra"]));
    assert.deepEqual(more.newsletters, ["extra"]);
    await s.provider.confirm(more.token);
    s.clock.now += HOUR;
    assert.equal((await s.signup(["weekly", "extra"])).action, "already-subscribed");
  });

  contract("another newsletter asked for soon after is covered by the same confirmation", async (s) => {
    await link(s.signup());
    s.clock.now += MINUTE;
    const both = await link(s.signup(["extra"]));
    assert.deepEqual(both.newsletters.toSorted(), ["extra", "weekly"]);
    await s.provider.confirm(both.token);
    s.clock.now += HOUR;
    assert.equal((await s.signup(["weekly", "extra"])).action, "already-subscribed");
  });

  contract("a repeat too soon sends nothing, and remembers a failed send", async (s) => {
    const first = await link(s.signup());
    assert.deepEqual(await s.signup(), { action: "none", lastSendFailed: false });
    await first.sendFailed();
    assert.deepEqual(await s.signup(), { action: "none", lastSendFailed: true });
    assert.equal(await s.provider.confirm(first.token), "confirmed", "the email may have arrived");
  });

  contract("emails to one address are limited per day", async (s) => {
    const actions = [];
    for (let n = 0; n <= s.options.emailsPerAddressPerDay; n++) {
      actions.push((await s.signup()).action);
      s.clock.now += HOUR;
    }
    assert.deepEqual(actions, [...Array(s.options.emailsPerAddressPerDay).fill("confirm"), "none"]);
    s.clock.now += DAY;
    await link(s.signup());
  });

  contract("of simultaneous signups for one address one sends", async (s) => {
    const made = await Promise.all([s.signup(), s.signup(), s.signup()]);
    assert.deepEqual(made.map(({ action }) => action).sort(), ["confirm", "none", "none"]);
  });

  contract("the purge removes what was never confirmed and keeps subscribers", async (s) => {
    const never = await link(s.signup(["weekly"], "never@example.org"));
    await s.provider.confirm((await link(s.signup())).token);
    s.clock.now += 7 * DAY;
    await s.provider.purge({ budgetMs: 60_000 });
    assert.equal(await s.held(), 1);
    assert.equal(await s.provider.confirm(never.token), "invalid-link");
    assert.equal((await s.signup()).action, "already-subscribed");
  });
}
