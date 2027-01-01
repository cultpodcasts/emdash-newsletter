/**
 * A record, outside the subscriber database, of who unsubscribed, was erased, bounced or complained,
 * so that a restored copy of that database can be told again (cultpodcasts/freedomtimes#357). An entry
 * is a keyed hash, the kind, the newsletter if one, and the date: never an address. It is kept for as
 * long as a backup may be, and then deleted.
 *
 * The site gives the database, in its own code (`restoreRecord`). It must not be the one being
 * restored. Without one nothing is recorded, and a restore loses what happened since its restore point.
 *
 * A restore is not detected: nothing here has to tell a restored list from a healthy one. Instead the
 * record is gone through again and again, and it is asked about the people concerned before each
 * batch is sent, before a signup and before a confirmation. Applying an entry the list already
 * reflects changes nothing, and nothing asked for since its date is undone.
 */
import type { PluginContext, StorageCollection } from "emdash";
import { queueCleanup } from "./person.js";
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
  /** What the privacy text says of this database. Give only what you have checked. */
  readonly privacyFacts?: {
    /** Completing "That separate database is held in …". */
    dataLocation?: string;
    /** Completing "Backups of it are kept for …". */
    backupRetention?: string;
  };
}

/** The longest a backup of the subscriber database may be kept (cultpodcasts/freedomtimes#301). */
export const RESTORE_KEPT_DAYS = 30;

/** How long after going through the whole record it is gone through again. */
const REST_MS = 60 * 60_000;
const SWEEP = "applying-restore-record";

/** Where going through the record has got to, kept in the site's own database. */
interface Sweep {
  /** When it goes on. */
  due: number;
  cursor?: string;
  /** When this time through began. */
  started?: number;
}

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

/**
 * Records something about an address, under every key. Throws {@link unavailable} if it cannot.
 */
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

/**
 * Applies entries to the list. The delivery records are queued for the send task where the list had
 * to be changed, and for an erasure always, as it can delete records while the list stays as it is.
 */
async function apply(ctx: PluginContext, config: SignupConfig, entries: RestoreEntry[]): Promise<number> {
  if (!entries.length) return 0;
  const list = config.subscribers(ctx);
  const records = config.records(ctx);
  let changed = 0;
  for (const entry of entries) {
    const applied = await list.reapply(entry);
    if (applied) changed++;
    const { subscriber, kind, newsletter, at } = entry;
    if (kind === "erase" || (kind === "unsubscribe" && applied)) {
      await queueCleanup(records, subscriber, newsletter, at, config.now(), kind === "erase");
    }
  }
  return changed;
}

/**
 * Applies what the record holds of these subscribers, so that a restored list is right about them
 * before anything is done with them. One query where it holds nothing. Throws if it cannot be read.
 */
export async function applyTo(ctx: PluginContext, config: SignupConfig, subscribers: string[]): Promise<void> {
  const record = config.restoreRecord;
  if (!record || !subscribers.length) return;
  await apply(ctx, config, await reached(ctx, () => record.find(subscribers)));
}

/** {@link applyTo} for an address, under every key. */
export async function applyToAddress(
  ctx: PluginContext,
  config: SignupConfig,
  vaults: Vault[],
  address: string,
): Promise<void> {
  if (!config.restoreRecord) return;
  await applyTo(ctx, config, await Promise.all(vaults.map((vault) => vault.idFor(address))));
}

/**
 * One page of the record, applied: `sendBatchSize` entries, so that it stays within a host's limits.
 * `cursor` carries on; null once the end is reached. Safe to repeat.
 */
export async function applyPage(
  ctx: PluginContext,
  config: SignupConfig,
  cursor?: string,
): Promise<{ read: number; changed: number; cursor: string | null }> {
  const record = config.restoreRecord!;
  const page = await reached(ctx, () => record.page(config.options.sendBatchSize, cursor));
  const changed = await apply(ctx, config, page.items);
  return { read: page.items.length, changed, cursor: page.cursor };
}

/**
 * The scheduled tasks' turn at going through the record, which brings a restored list up to date
 * without anyone asking. Entries older than any backup are deleted only once a time through is over,
 * and only those old enough when it began, so that each is applied before it goes. Gives how many
 * entries were read. Never throws.
 */
export async function sweepRecord(ctx: PluginContext, config: SignupConfig): Promise<number> {
  const record = config.restoreRecord;
  if (!record) return 0;
  try {
    const counters = ctx.storage["counters"] as StorageCollection<Sweep>;
    const now = config.now();
    const current = await counters.getVersioned(SWEEP);
    const { due = 0, cursor, started = now } = current?.value ?? {};
    if (due > now) return 0;
    const done = await applyPage(ctx, config, cursor);
    if (!done.cursor) {
      await record.removeBefore(new Date(started - RESTORE_KEPT_DAYS * DAY_MS).toISOString());
    }
    const next: Sweep = done.cursor ? { due: now, cursor: done.cursor, started } : { due: now + REST_MS };
    await counters.compareAndSet(SWEEP, current?.revision ?? null, next);
    return done.read;
  } catch (error) {
    ctx.log.error("newsletter restore record could not be applied or expired", { error: errorName(error) });
    return 0;
  }
}
