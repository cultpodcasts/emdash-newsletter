/**
 * A record, outside the subscriber database, of who unsubscribed, was erased, bounced or complained,
 * so that a restored copy of that database can be told again (cultpodcasts/freedomtimes#357). An entry
 * is a keyed hash, the kind, the newsletter if one, and the date: never an address. It is kept for as
 * long as a backup may be, and then deleted.
 *
 * The site gives the database, in its own code (`restoreRecord`). It must not be the one being
 * restored. Without one nothing is recorded, and a restore loses what happened since its restore point.
 */
import type { PluginContext } from "emdash";
import { forgetDeliveries } from "./person.js";
import { errorName, type SignupConfig } from "./signup.js";
import { unavailable, type SubscriberProvider } from "./subscriber-provider.js";
import { DAY_MS } from "./subscribers.js";
import type { Vault } from "./vault.js";

export type RestoreKind = "unsubscribe" | "erase" | "bounce" | "complaint";

export interface RestoreEntry {
  /** The keyed hash of the address, as the list keeps it. */
  subscriber: string;
  /** Which key made the hash; "" if not known. */
  keyId: string;
  kind: RestoreKind;
  /** The one newsletter left, or null for all of them. */
  newsletter: string | null;
  /** When, ISO 8601. */
  at: string;
}

/** Such as from `@cultpodcasts/emdash-newsletter-sql`. */
export interface RestoreRecord {
  /** One entry for each subscriber, kind and newsletter: adding it again keeps the later date. */
  add(entry: RestoreEntry): Promise<void>;
  /** Every entry of these subscribers, at most 100 of them. */
  find(subscribers: string[]): Promise<RestoreEntry[]>;
  /** Oldest first. `cursor` is what the page before gave; null when there are no more. */
  page(limit: number, cursor?: string): Promise<{ items: RestoreEntry[]; cursor: string | null }>;
  /** Deletes these subscribers' entries of these kinds. */
  remove(subscribers: string[], kinds: RestoreKind[]): Promise<void>;
  /** Deletes entries dated before this. */
  removeBefore(at: string): Promise<void>;
}

/** The longest a backup of the subscriber database may be kept (cultpodcasts/freedomtimes#301). */
export const RESTORE_KEPT_DAYS = 30;

/** Fewest entries applied by one press of the admin's button; `sendBatchSize` can raise it. */
const APPLIED_AT_ONCE = 10;

/** A subscriber's id. A test email's links name none. */
const SUBSCRIBER_ID = /^[0-9a-f]{64}$/;

/** The kind only is logged: a database client's message can carry its URL or the values sent. */
async function reached<T>(ctx: PluginContext, work: () => Promise<T>): Promise<T> {
  try {
    return await work();
  } catch (error) {
    ctx.log.error("newsletter restore record failed", { error: errorName(error) });
    throw unavailable();
  }
}

/** Records what someone did with a link of theirs. Throws {@link unavailable} if it cannot. */
export async function recordUnsubscribe(
  ctx: PluginContext,
  config: SignupConfig,
  list: SubscriberProvider,
  subscriber: string,
  newsletter: string | null,
): Promise<void> {
  const record = config.restoreRecord;
  if (!record || !SUBSCRIBER_ID.test(subscriber)) return;
  const keyId = (await list.keyIdOf(subscriber)) ?? "";
  const at = new Date(config.now()).toISOString();
  await reached(ctx, () => record.add({ subscriber, keyId, kind: "unsubscribe", newsletter, at }));
}

/** Records something about an address, under every key. Throws {@link unavailable} if it cannot. */
export async function recordAddress(
  ctx: PluginContext,
  config: SignupConfig,
  vaults: Vault[],
  address: string,
  kind: RestoreKind,
): Promise<void> {
  const record = config.restoreRecord;
  if (!record) return;
  const at = new Date(config.now()).toISOString();
  for (const vault of vaults) {
    const subscriber = await vault.idFor(address);
    await reached(ctx, () => record.add({ subscriber, keyId: vault.keyId, kind, newsletter: null, at }));
  }
}

/** For a bounce or complaint an admin has lifted: a restore must not bring it back. */
export async function forgetReports(
  ctx: PluginContext,
  config: SignupConfig,
  vaults: Vault[],
  address: string,
): Promise<void> {
  const record = config.restoreRecord;
  if (!record) return;
  const ids = await Promise.all(vaults.map((vault) => vault.idFor(address)));
  await reached(ctx, () => record.remove(ids, ["bounce", "complaint"]));
}

/** Deletes the delivery records an entry's unsubscribe or erasure deleted, up to its date. */
async function forget(ctx: PluginContext, config: SignupConfig, { subscriber, kind, newsletter, at }: RestoreEntry) {
  if (kind !== "unsubscribe" && kind !== "erase") return;
  await forgetDeliveries(ctx, config.records(ctx), [subscriber], newsletter, Date.parse(at), kind === "erase");
}

/**
 * Before a batch is sent: whoever in it the record names is taken off the list again first, so a
 * restored database cannot email them, whether or not anyone has re-applied the record. One query
 * for a batch where nothing is to be done. Throws if the record cannot be read.
 */
export async function applyToBatch(ctx: PluginContext, config: SignupConfig, subscribers: string[]): Promise<void> {
  const record = config.restoreRecord;
  if (!record || !subscribers.length) return;
  const entries = await reached(ctx, () => record.find(subscribers));
  const list = config.subscribers(ctx);
  for (const entry of entries) {
    if (await list.reapply(entry)) await forget(ctx, config, entry);
  }
}

/**
 * For the admin, after a restore: one page of the record, applied to the list and the delivery
 * records. Safe to repeat. `cursor` carries on; null once the end is reached.
 */
export async function reapplyRecord(
  ctx: PluginContext,
  config: SignupConfig,
  cursor?: string,
): Promise<{ read: number; changed: number; cursor: string | null }> {
  const record = config.restoreRecord!;
  const limit = Math.max(APPLIED_AT_ONCE, config.options.sendBatchSize);
  const page = await reached(ctx, () => record.page(limit, cursor));
  const list = config.subscribers(ctx);
  let changed = 0;
  for (const entry of page.items) {
    if (await list.reapply(entry)) changed++;
    await forget(ctx, config, entry);
  }
  return { read: page.items.length, changed, cursor: page.cursor };
}

/** Deletes entries older than any backup. Never throws. */
export async function expireRecord(ctx: PluginContext, config: SignupConfig): Promise<void> {
  const record = config.restoreRecord;
  if (!record) return;
  try {
    await record.removeBefore(new Date(config.now() - RESTORE_KEPT_DAYS * DAY_MS).toISOString());
  } catch (error) {
    ctx.log.error("newsletter restore record could not be expired", { error: errorName(error) });
  }
}
