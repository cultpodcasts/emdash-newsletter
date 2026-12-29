// The built-in provider against the subscriber provider contract, on EmDash plugin storage in an
// in-memory database. The package does not export the provider, so it is read from dist/.
import assert from "node:assert/strict";
import { test } from "node:test";
import { runMigrations } from "emdash/db";
import { createDialect } from "emdash/db/sqlite";
import { PluginStorageRepository } from "emdash/internal/plugins/host";
import { Kysely } from "kysely";
import { builtinSubscribers } from "../packages/core/dist/builtin-subscribers.js";
import { resolveOptions } from "../packages/core/dist/options.js";
import { SUBSCRIBER_INDEXES } from "../packages/core/dist/subscribers.js";
import { openVaults } from "../packages/core/dist/vault.js";
import { subscriberProviderContract } from "./subscriber-provider-contract.mjs";

// A throwaway key, made for this run.
process.env.EMDASH_ENCRYPTION_KEY = `emdash_enc_v1_${Buffer.from(crypto.getRandomValues(new Uint8Array(32))).toString("base64url")}`;

async function emptyStore() {
  const db = new Kysely({ dialect: createDialect({ url: ":memory:" }) });
  await runMigrations(db);
  return new PluginStorageRepository(db, "emdash-newsletter", "subscribers", SUBSCRIBER_INDEXES);
}

subscriberProviderContract("built-in", async ({ options, now }) => {
  const store = await emptyStore();
  const vaults = await openVaults();
  return {
    provider: builtinSubscribers(store, options, { now, vaults }),
    held: async () =>
      // A suppression counts only while a signup is waiting on it, which holds the address.
      (await store.query({ limit: 100 })).items.filter(({ data }) => data.status !== "unsubscribed" || data.email).length,
    consent: async (email) => (await store.getVersioned(await vaults[0].idFor(email)))?.value.subscriptions,
  };
});

test("built-in: two confirms that both read before either writes succeed once", async () => {
  const store = await emptyStore();
  // Holds the first two reads of a record until both have been made.
  let waiting = 0;
  let release;
  let bothRead;
  const overlapping = {
    query: (...args) => store.query(...args),
    compareAndSet: (...args) => store.compareAndSet(...args),
    compareAndDelete: (...args) => store.compareAndDelete(...args),
    async getVersioned(id) {
      const read = await store.getVersioned(id);
      if (bothRead) {
        if (++waiting === 2) release();
        await bothRead;
      }
      return read;
    },
  };
  const provider = builtinSubscribers(overlapping, resolveOptions(), { now: Date.now, vaults: await openVaults() });
  const { token } = await provider.signup({ email: "reader@example.org", newsletters: ["weekly"], source: "json" });
  bothRead = new Promise((resolve) => (release = resolve));
  const results = await Promise.all([provider.confirm(token), provider.confirm(token)]);
  assert.deepEqual(results.sort(), ["already-confirmed", "confirmed"]);
});

test("built-in: an unsubscribed address keeps only its send times, and the purge removes them after a day", async () => {
  const store = await emptyStore();
  const vaults = await openVaults();
  let now = Date.parse("2030-01-01T00:00:00Z");
  const provider = builtinSubscribers(store, resolveOptions(), { now: () => now, vaults });
  const email = "reader@example.org";
  const id = await vaults[0].idFor(email);
  const kept = async () => (await store.getVersioned(id)).value;
  const { keyId } = vaults[0];
  const bare = { status: "unsubscribed", keyId };

  const sentAt = now;
  await provider.signup({ email, newsletters: ["weekly"], source: "json" });
  await provider.unsubscribe(id, null);
  assert.deepEqual(await kept(), { ...bare, emailTimes: [sentAt], emailTimesExpireAt: sentAt + 86_400_000 });

  now = sentAt + 86_400_000 - 1;
  await provider.purge({ budgetMs: 60_000 });
  assert.deepEqual((await kept()).emailTimes, [sentAt]);
  now += 1;
  await provider.purge({ budgetMs: 60_000 });
  assert.deepEqual(await kept(), bare);
});
