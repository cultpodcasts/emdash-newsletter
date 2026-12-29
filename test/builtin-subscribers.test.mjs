// The built-in provider against the subscriber provider contract, on EmDash plugin storage in an
// in-memory database. The package does not export the provider, so it is read from dist/.
import { runMigrations } from "emdash/db";
import { createDialect } from "emdash/db/sqlite";
import { PluginStorageRepository } from "emdash/internal/plugins/host";
import { Kysely } from "kysely";
import { builtinSubscribers } from "../packages/core/dist/builtin-subscribers.js";
import { SUBSCRIBER_INDEXES } from "../packages/core/dist/subscribers.js";
import { openVaults } from "../packages/core/dist/vault.js";
import { subscriberProviderContract } from "./subscriber-provider-contract.mjs";

// A throwaway key, made for this run.
process.env.EMDASH_ENCRYPTION_KEY = `emdash_enc_v1_${Buffer.from(crypto.getRandomValues(new Uint8Array(32))).toString("base64url")}`;

subscriberProviderContract("built-in", async ({ options, now }) => {
  const db = new Kysely({ dialect: createDialect({ url: ":memory:" }) });
  await runMigrations(db);
  const store = new PluginStorageRepository(db, "emdash-newsletter", "subscribers", SUBSCRIBER_INDEXES);
  return {
    provider: builtinSubscribers(store, options, now),
    vaults: await openVaults(),
    held: async () => (await store.query({ limit: 100 })).items.length,
  };
});
