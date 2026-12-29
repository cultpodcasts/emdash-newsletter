// What every subscriber provider must do, through the SubscriberProvider interface alone. To test a
// new provider, call this from a *.test.mjs file, as builtin-subscribers.test.mjs does.
//
const CLEAR = { unsubscribed: false, reported: null };
const UNSUBSCRIBED = { unsubscribed: true, reported: null };

// `create({ options, now })` returns, for an empty list:
//   provider        the SubscriberProvider, reading the time from `now`
//   held()          how many addresses the provider holds anywhere, confirmed or not; what is kept only
//                   to stop an unsubscribed address being emailed again does not count
//   consent(email)  the proof of consent kept for an address: a Consent by newsletter id
//
// What this cannot show: that `confirm` is atomic. Through the interface alone the two calls need
// not overlap, so each provider needs a test that forces the overlap, as
// builtin-subscribers.test.mjs does.
import assert from "node:assert/strict";
import { test } from "node:test";
import { resolveOptions } from "../packages/core/dist/options.js";

const MINUTE = 60_000;
const HOUR = 60 * MINUTE;
const DAY = 24 * HOUR;
const EMAIL = "reader@example.org";
const UNKNOWN_TOKEN = "A".repeat(43);

export function subscriberProviderContract(name, create) {
  const contract = (title, body, overrides = {}) =>
    test(`${name}: ${title}`, async () => {
      const clock = { now: Date.parse("2030-01-01T00:00:00Z") };
      const options = resolveOptions({
        newsletters: [
          { id: "weekly", name: "Weekly round-up" },
          { id: "extra", name: "Extra" },
        ],
        ...overrides,
      });
      const { provider, held, consent } = await create({ options, now: () => clock.now });
      const signup = (newsletters = ["weekly"], email = EMAIL, source = "json") =>
        provider.signup({ email, newsletters, source });
      await body({ provider, clock, options, signup, held, consent });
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

  // Not proof of atomicity: see the top of this file.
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

  contract("another newsletter asked for soon after is covered by one new link", async (s) => {
    const first = await link(s.signup());
    s.clock.now += MINUTE;
    const both = await link(s.signup(["extra"]));
    assert.deepEqual(both.newsletters.toSorted(), ["extra", "weekly"]);
    assert.equal(await s.provider.confirm(first.token), "invalid-link");
    await s.provider.confirm(both.token);
    s.clock.now += HOUR;
    assert.equal((await s.signup(["weekly", "extra"])).action, "already-subscribed");
  });

  contract("nothing is sent again within the resend gap, and a resend carries the same link", async (s) => {
    const first = await link(s.signup());
    s.clock.now += s.options.resendMinutes * MINUTE - 1;
    assert.deepEqual(await s.signup(), { action: "none", lastSendFailed: false });
    s.clock.now += 1;
    const again = await link(s.signup());
    assert.equal(again.token, first.token);
    assert.equal(await s.provider.confirm(first.token), "confirmed");
  });

  contract("a failed send is remembered and can be tried again after a minute", async (s) => {
    const first = await link(s.signup());
    await first.sendFailed();
    s.clock.now += MINUTE - 1;
    assert.deepEqual(await s.signup(), { action: "none", lastSendFailed: true });
    s.clock.now += 1;
    const again = await link(s.signup());
    assert.equal(again.token, first.token);
    assert.equal(await s.provider.confirm(first.token), "confirmed", "the email may have arrived");
  });

  contract("held-back answers do not show who is subscribed", async (s) => {
    const emails = ["subscribed@example.org", "waiting@example.org"];
    const [{ token }] = await Promise.all(emails.map((email) => link(s.signup(["weekly"], email))));
    await s.provider.confirm(token);
    s.clock.now += HOUR;
    const sent = [];
    for (const email of emails) sent.push(await s.signup(["weekly"], email));
    assert.deepEqual(sent.map(({ action }) => action), ["already-subscribed", "confirm"]);
    const tooSoon = () => Promise.all(emails.map((email) => s.signup(["weekly"], email)));
    const held = (lastSendFailed) => emails.map(() => ({ action: "none", lastSendFailed }));
    assert.deepEqual(await tooSoon(), held(false));
    for (const decision of sent) await decision.sendFailed();
    assert.deepEqual(await tooSoon(), held(true));
    s.clock.now += MINUTE;
    assert.deepEqual((await tooSoon()).map(({ action }) => action), ["already-subscribed", "confirm"]);
  });

  contract(
    "resending keeps nothing unconfirmed, and no link working, beyond 7 days",
    async (s) => {
      const start = s.clock.now;
      let last;
      for (let day = 0; day < 7; day++) {
        s.clock.now = start + day * DAY;
        last = await link(s.signup());
        assert.ok(last.expiresAt <= start + 7 * DAY, `day ${day}`);
      }
      s.clock.now = start + 7 * DAY;
      assert.equal(await s.provider.confirm(last.token), "invalid-link");
      await s.provider.purge({ budgetMs: 60_000 });
      assert.equal(await s.held(), 0);
    },
    { confirmHours: 168 },
  );

  contract("confirming keeps proof of consent", async (s) => {
    const requestedAt = new Date(s.clock.now).toISOString();
    const { token } = await link(s.signup(["weekly"], EMAIL, "form"));
    s.clock.now += MINUTE;
    await s.provider.confirm(token);
    assert.deepEqual(await s.consent(EMAIL), {
      weekly: {
        requestedAt,
        textVersion: s.options.consent.version,
        source: "form",
        confirmedAt: new Date(s.clock.now).toISOString(),
      },
    });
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

  const stops = {
    "unsubscribing by the link": (s, subscriber) => s.provider.unsubscribe(subscriber, null),
    "unsubscribing at the email service": (s) => s.provider.suppress(EMAIL, "unsubscribe"),
    "a bounce, lifted after unsubscribing": async (s, subscriber) => {
      await s.provider.unsubscribe(subscriber, null);
      await s.provider.suppress(EMAIL, "bounce");
      await s.provider.lift(EMAIL);
    },
  };
  for (const [how, stop] of Object.entries(stops)) {
    contract(`${how} does not start the daily limit again`, async (s) => {
      await s.provider.confirm((await link(s.signup())).token);
      const sentAt = [s.clock.now];
      let subscriber;
      while (sentAt.length < s.options.emailsPerAddressPerDay) {
        s.clock.now += HOUR;
        ({ subscriber } = await s.signup());
        sentAt.push(s.clock.now);
      }
      await stop(s, subscriber);
      await s.provider.unsubscribe(subscriber, null);
      s.clock.now = sentAt[0] + DAY - 1;
      await s.provider.purge({ budgetMs: 60_000 });
      assert.deepEqual(await s.signup(), { action: "none", lastSendFailed: false });
      assert.equal(await s.held(), 0);
      // One more as the oldest email leaves the day, and no more than that.
      s.clock.now = sentAt[0] + DAY;
      await link(s.signup());
      s.clock.now += 11 * MINUTE;
      assert.equal((await s.signup()).action, "none");
    });
  }

  contract("unsubscribing while signing up again does not start the daily limit again", async (s) => {
    const { subscriber } = await departed(s);
    for (let n = 0; n < s.options.emailsPerAddressPerDay; n++) {
      await link(s.signup());
      await s.provider.unsubscribe(subscriber, null);
      s.clock.now += HOUR;
    }
    assert.equal((await s.signup()).action, "none");
    s.clock.now += DAY;
    await link(s.signup());
  });

  contract("of simultaneous signups for one address one sends", async (s) => {
    const made = await Promise.all([s.signup(), s.signup(), s.signup()]);
    assert.deepEqual(made.map(({ action }) => action).sort(), ["confirm", "none", "none"]);
  });

  contract("a suppressed address is forgotten and not emailed again, held or not", async (s) => {
    await s.provider.confirm((await link(s.signup())).token);
    const waiting = await link(s.signup(["weekly"], "waiting@example.org"));
    for (const email of [EMAIL, "waiting@example.org", "never@example.org"]) {
      for (let n = 0; n < 2; n++) await s.provider.suppress(email, "bounce");
      s.clock.now += DAY;
      assert.deepEqual(await s.signup(["weekly"], email), { action: "none", lastSendFailed: false });
    }
    assert.equal(await s.provider.confirm(waiting.token), "invalid-link");
    assert.equal(await s.held(), 0);
  });

  contract("lifting a suppression forgets it, says why it was there, and subscribes nobody", async (s) => {
    for (const reason of ["bounce", "complaint"]) {
      const email = `${reason}@example.org`;
      assert.deepEqual(await s.provider.suppression(email), CLEAR);
      assert.equal(await s.provider.lift(email), null);
      await s.provider.suppress(email, reason);
      assert.deepEqual(await s.provider.suppression(email), { unsubscribed: false, reported: reason });
      assert.equal(await s.provider.lift(email), reason);
      assert.deepEqual(await s.provider.suppression(email), CLEAR);
      assert.equal(await s.provider.lift(email), null);
      assert.equal(await s.held(), 0);
    }
    // As a new address: a link to confirm, not "already subscribed".
    await link(s.signup(["weekly"], "bounce@example.org"));
  });

  contract("an unsubscribe cannot be lifted", async (s) => {
    await s.provider.suppress(EMAIL, "unsubscribe");
    for (let n = 0; n < 2; n++) assert.equal(await s.provider.lift(EMAIL), null);
    assert.deepEqual(await s.provider.suppression(EMAIL), UNSUBSCRIBED);
  });

  for (const reported of ["bounce", "complaint"]) {
    /** Ways to unsubscribe from everything, given the subscriber's reference. */
    const unsubscribes = {
      "by the link for all": (s, subscriber) => s.provider.unsubscribe(subscriber, null),
      "by one newsletter's link": (s, subscriber) => s.provider.unsubscribe(subscriber, "weekly"),
      "at the email service": (s) => s.provider.suppress(EMAIL, "unsubscribe"),
    };
    for (const [how, unsubscribe] of Object.entries(unsubscribes)) {
      // One newsletter's link ends everything only once the report has: before it, the other remains.
      for (const first of how === "by one newsletter's link" ? [reported] : [reported, "unsubscribe"]) {
        const order = first === reported ? `${reported}, then unsubscribed` : `unsubscribed, then ${reported},`;
        contract(`${order} ${how}: it stays unsubscribed`, async (s) => {
          const subscriber = await subscribed(s);
          const steps = [() => s.provider.suppress(EMAIL, reported), () => unsubscribe(s, subscriber)];
          if (first === "unsubscribe") steps.reverse();
          for (const step of steps) await step();
          assert.deepEqual(await s.provider.suppression(EMAIL), { unsubscribed: true, reported });
          s.clock.now += DAY;
          assert.deepEqual(await s.signup(), { action: "none", lastSendFailed: false });
          // An admin may lift the report, which leaves the unsubscribe for the person to undo.
          assert.equal(await s.provider.lift(EMAIL), reported);
          assert.equal(await s.provider.lift(EMAIL), null);
          assert.deepEqual(await s.provider.suppression(EMAIL), UNSUBSCRIBED);
          await s.provider.confirm((await link(s.signup())).token);
          assert.deepEqual(await s.provider.suppression(EMAIL), CLEAR);
        });
      }
    }
  }

  contract("lifting what is not suppressed leaves a subscriber as they are", async (s) => {
    await s.provider.confirm((await link(s.signup())).token);
    const before = await s.consent(EMAIL);
    assert.equal(await s.provider.lift(EMAIL), null);
    assert.deepEqual(await s.consent(EMAIL), before);
    assert.equal(await s.held(), 1);
  });

  /** A subscriber to both newsletters, and the provider's reference to them. */
  const subscribed = async (s) => {
    await s.provider.confirm((await link(s.signup(["weekly", "extra"]))).token);
    s.clock.now += HOUR;
    const decision = await s.signup(["weekly", "extra"]);
    assert.equal(decision.action, "already-subscribed");
    assert.match(decision.subscriber, /^[A-Za-z0-9_-]{1,128}$/);
    assert.ok(!decision.subscriber.includes("reader"));
    return decision.subscriber;
  };

  contract("unsubscribing from one newsletter keeps the others, and can be repeated", async (s) => {
    const subscriber = await subscribed(s);
    for (let n = 0; n < 2; n++) assert.equal(await s.provider.unsubscribe(subscriber, "weekly"), "unsubscribed");
    assert.deepEqual(Object.keys(await s.consent(EMAIL)), ["extra"]);
    assert.equal(await s.held(), 1);
    s.clock.now += HOUR;
    assert.deepEqual((await link(s.signup())).newsletters, ["weekly"], "can be asked for again");
  });

  contract("unsubscribing from everything keeps no subscriber, until they sign up again", async (s) => {
    const subscriber = await subscribed(s);
    for (let n = 0; n < 2; n++) assert.equal(await s.provider.unsubscribe(subscriber, null), "unsubscribed-all");
    assert.equal(await s.provider.unsubscribe(subscriber, "weekly"), "unsubscribed-all");
    assert.equal(await s.held(), 0);
    assert.equal(await s.consent(EMAIL), undefined);
    for (const later of [HOUR, 30 * DAY]) {
      s.clock.now += later;
      await s.provider.purge({ budgetMs: 60_000 });
      assert.deepEqual(await s.provider.suppression(EMAIL), UNSUBSCRIBED);
      assert.equal(await s.held(), 0);
    }
  });

  contract("unsubscribing from the last newsletter is unsubscribing from everything", async (s) => {
    const subscriber = await subscribed(s);
    assert.equal(await s.provider.unsubscribe(subscriber, "weekly"), "unsubscribed");
    assert.equal(await s.provider.unsubscribe(subscriber, "extra"), "unsubscribed-all");
    assert.equal(await s.held(), 0);
    assert.deepEqual(await s.provider.suppression(EMAIL), UNSUBSCRIBED);
  });

  /** Someone who confirmed, asked for more, then unsubscribed from everything; with their old links. */
  const departed = async (s) => {
    const used = await link(s.signup());
    await s.provider.confirm(used.token);
    s.clock.now += HOUR;
    const waiting = await link(s.signup(["extra"]));
    s.clock.now += HOUR;
    const { subscriber } = await s.signup(["weekly"]);
    assert.equal(await s.provider.unsubscribe(subscriber, null), "unsubscribed-all");
    // Past the daily limit on those three emails.
    s.clock.now += DAY;
    return { subscriber, oldTokens: [used.token, waiting.token] };
  };

  contract("someone who unsubscribed may sign up again, and is subscribed only once they confirm", async (s) => {
    const { oldTokens } = await departed(s);
    const again = await link(s.signup(["extra"]));
    assert.deepEqual(again.newsletters, ["extra"]);
    assert.ok(!oldTokens.includes(again.token));
    assert.deepEqual(await s.provider.suppression(EMAIL), UNSUBSCRIBED, "not before the click");
    for (const token of oldTokens) {
      assert.equal(await s.provider.confirm(token), "invalid-link");
      assert.equal(await s.provider.isUsedToken(token), false);
    }
    assert.equal(await s.provider.confirm(again.token), "confirmed");
    assert.equal(await s.provider.confirm(again.token), "already-confirmed");
    assert.deepEqual(await s.provider.suppression(EMAIL), CLEAR);
    assert.deepEqual(Object.keys(await s.consent(EMAIL)), ["extra"], "nothing from before");
    s.clock.now += HOUR;
    assert.equal((await s.signup(["extra"])).action, "already-subscribed");
  });

  contract("signing up again is held to the same limits", async (s) => {
    await departed(s);
    const first = await link(s.signup());
    assert.deepEqual(await s.signup(), { action: "none", lastSendFailed: false });
    await first.sendFailed();
    assert.deepEqual(await s.signup(), { action: "none", lastSendFailed: true });
    const actions = [];
    for (let n = 1; n <= s.options.emailsPerAddressPerDay; n++) {
      s.clock.now += HOUR;
      const made = await s.signup();
      actions.push(made.action);
      if (made.action === "confirm") assert.equal(made.token, first.token);
    }
    assert.deepEqual(actions, [...Array(s.options.emailsPerAddressPerDay - 1).fill("confirm"), "none"]);
    assert.equal((await Promise.all([s.signup(), s.signup()])).filter(({ action }) => action !== "none").length, 0);
  });

  contract("a signup again that is never confirmed leaves them unsubscribed", async (s) => {
    await departed(s);
    const again = await link(s.signup());
    s.clock.now += 7 * DAY;
    assert.equal(await s.provider.confirm(again.token), "invalid-link");
    await s.provider.purge({ budgetMs: 60_000 });
    assert.equal(await s.held(), 0);
    assert.deepEqual(await s.provider.suppression(EMAIL), UNSUBSCRIBED);
    await link(s.signup());
  });

  const ends = {
    "unsubscribing by an old link for all": (s, subscriber) => s.provider.unsubscribe(subscriber, null),
    "unsubscribing by an old link for one newsletter": (s, subscriber) => s.provider.unsubscribe(subscriber, "weekly"),
    "unsubscribing at the email service": (s) => s.provider.suppress(EMAIL, "unsubscribe"),
    "a bounce": (s) => s.provider.suppress(EMAIL, "bounce"),
    "a complaint": (s) => s.provider.suppress(EMAIL, "complaint"),
  };
  for (const [what, end] of Object.entries(ends)) {
    contract(`${what} ends the link of a signup after unsubscribing`, async (s) => {
      const { subscriber } = await departed(s);
      const again = await link(s.signup());
      await end(s, subscriber);
      assert.equal(await s.provider.confirm(again.token), "invalid-link");
      assert.equal(await s.held(), 0);
      assert.equal((await s.provider.suppression(EMAIL)).unsubscribed, true);
    });
  }

  contract("unsubscribing ends a waiting request and a used link", async (s) => {
    const first = await link(s.signup());
    await s.provider.confirm(first.token);
    s.clock.now += HOUR;
    const more = await link(s.signup(["extra"]));
    s.clock.now += HOUR;
    const { subscriber } = await s.signup(["weekly"]);
    assert.equal(await s.provider.unsubscribe(subscriber, "extra"), "unsubscribed");
    assert.equal(await s.provider.confirm(more.token), "invalid-link");
    assert.equal(await s.provider.confirm(first.token), "invalid-link");
    assert.equal(await s.provider.isUsedToken(first.token), false);
    assert.deepEqual(Object.keys(await s.consent(EMAIL)), ["weekly"]);
  });

  contract("unsubscribing what is not held changes nothing", async (s) => {
    assert.equal(await s.provider.unsubscribe("A".repeat(43), "weekly"), "unsubscribed");
    assert.equal(await s.provider.unsubscribe("A".repeat(43), null), "unsubscribed-all");
    assert.equal(await s.held(), 0);
    await link(s.signup());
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

  contract("an admin is given the confirmed and unconfirmed, never one not to be emailed", async (s) => {
    await s.provider.confirm((await link(s.signup())).token);
    await s.signup(["extra"], "waiting@example.org");
    await s.signup(["weekly"], "gone@example.org");
    await s.provider.suppress("gone@example.org", "unsubscribe");
    await s.provider.suppress("bounced@example.org", "bounce");
    await s.signup(["weekly"], "gone@example.org");
    assert.deepEqual(await s.provider.counts(), { confirmed: 1, unconfirmed: 1, notEmailed: 2 });

    const first = await s.provider.list({ limit: 1 });
    const second = await s.provider.list({ limit: 1, cursor: first.cursor });
    assert.equal(second.cursor, null);
    assert.deepEqual([...first.items, ...second.items].map(({ address }) => address).toSorted(), [EMAIL, "waiting@example.org"]);

    const [held] = await s.provider.held(EMAIL);
    assert.equal(held.address, EMAIL);
    assert.deepEqual(Object.keys(held.subscriptions), ["weekly"]);
    // The signup waiting after an unsubscribe is held, though not listed.
    const [waiting] = await s.provider.held("gone@example.org");
    assert.deepEqual([Object.keys(waiting.subscriptions), Object.keys(waiting.pending)], [[], ["weekly"]]);
    assert.deepEqual(await s.provider.held("bounced@example.org"), []);
    assert.deepEqual(await s.provider.held("never@example.org"), []);
  });

}
