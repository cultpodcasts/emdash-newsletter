/**
 * A record, outside the subscriber database, of who unsubscribed, was erased, bounced or complained,
 * so that a restored copy of that database can be told again (cultpodcasts/freedomtimes#357). An entry
 * is a keyed hash, the kind, the newsletter if one, and the date: never an address. It is kept for as
 * long as a backup may be, and then deleted.
 *
 * The site gives the database, in its own code (`restoreRecord`). It must not be the one being
 * restored. Without one nothing is recorded, and a restore loses what happened since its restore point.
 *
 * A restore is noticed by itself. The record holds a mark, changed with each entry, and the list's
 * database a copy of it: a list whose copy differs is older than the record. The whole record is then
 * applied to it, a page at a time by the scheduled tasks, and until that is done nothing is sent or
 * confirmed and no entry is deleted. A restore to a point after the last entry needs nothing.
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
  /** What `setMark` last kept; null if nothing was. */
  mark(): Promise<string | null>;
  setMark(mark: string): Promise<void>;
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

/** The list's copy of the mark, kept with its queued cleanups: it has none of their fields. */
const MARK = "_restore-record";

interface Mark {
  /** "" while the record is being applied, which matches no mark. */
  stamp: string;
  /** Where applying the record has got to. */
  cursor?: string;
}

const copies = (ctx: PluginContext, config: SignupConfig) =>
  config.records(ctx).cleanups as unknown as StorageCollection<Mark>;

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

/**
 * Changes the mark, after an entry. The list's copy is changed with it only if it matched: one that
 * is behind the record stays behind. Throws {@link unavailable} if it cannot.
 */
export async function markChange(ctx: PluginContext, config: SignupConfig): Promise<void> {
  const record = config.restoreRecord;
  if (!record) return;
  await reached(ctx, async () => {
    const before = await record.mark();
    const own = copies(ctx, config);
    const mine = await own.getVersioned(MARK);
    const next = crypto.randomUUID();
    await record.setMark(next);
    if ((mine?.value.stamp ?? null) === before) await own.compareAndSet(MARK, mine?.revision ?? null, { stamp: next });
  });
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
  await markChange(ctx, config);
}

/**
 * Records something about an address, under every key. Throws {@link unavailable} if it cannot.
 * {@link markChange} is to follow, once the list has been changed.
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

/** Applies entries to the list, and queues the delivery records an unsubscribe or erasure deletes. */
async function apply(ctx: PluginContext, config: SignupConfig, entries: RestoreEntry[]): Promise<number> {
  if (!entries.length) return 0;
  const list = config.subscribers(ctx);
  const records = config.records(ctx);
  let changed = 0;
  for (const entry of entries) {
    if (await list.reapply(entry)) changed++;
    const { subscriber, kind, newsletter, at } = entry;
    if (kind === "unsubscribe" || kind === "erase") {
      await queueCleanup(records, subscriber, newsletter, at, config.now(), kind === "erase");
    }
  }
  return changed;
}

/** Applies what the record holds of one address, before it is signed up on a list that may be old. */
export async function applyToAddress(
  ctx: PluginContext,
  config: SignupConfig,
  vaults: Vault[],
  address: string,
): Promise<void> {
  const record = config.restoreRecord;
  if (!record) return;
  const ids = await Promise.all(vaults.map((vault) => vault.idFor(address)));
  await apply(ctx, config, await reached(ctx, () => record.find(ids)));
}

/** Whether the list is older than the record. Changes nothing. */
export async function isBehind(ctx: PluginContext, config: SignupConfig): Promise<boolean> {
  const record = config.restoreRecord;
  if (!record) return false;
  const current = await reached(ctx, () => record.mark());
  return current !== null && (await copies(ctx, config).get(MARK))?.stamp !== current;
}

export interface CaughtUp {
  /** The list is not behind the record: nothing more is to be applied. */
  done: boolean;
  read: number;
  changed: number;
}

/**
 * If the list is older than the record, applies the next page of it: `sendBatchSize` entries, so that
 * it stays within a host's limits. `again` applies it whether or not that seems needed. Safe to repeat.
 */
export async function catchUp(ctx: PluginContext, config: SignupConfig, again = false): Promise<CaughtUp> {
  const record = config.restoreRecord;
  const nothing = { done: true, read: 0, changed: 0 };
  if (!record) return nothing;
  const current = await reached(ctx, () => record.mark());
  if (current === null && !again) return nothing;
  const own = copies(ctx, config);
  const mine = await own.getVersioned(MARK);
  if (!again && mine?.value.stamp === current) return nothing;
  const page = await reached(ctx, () => record.page(config.options.sendBatchSize, mine?.value.cursor));
  const changed = await apply(ctx, config, page.items);
  // At the end, the mark as it is now: what was recorded meanwhile was done to this list at the time.
  const next: Mark = page.cursor
    ? { stamp: "", cursor: page.cursor }
    : { stamp: (await reached(ctx, () => record.mark())) ?? "" };
  await own.compareAndSet(MARK, mine?.revision ?? null, next);
  return { done: !page.cursor, read: page.items.length, changed };
}

/**
 * Applies a page of what is still to be applied, and once nothing is, deletes entries older than any
 * backup. Never throws.
 */
export async function expireRecord(ctx: PluginContext, config: SignupConfig): Promise<void> {
  const record = config.restoreRecord;
  if (!record) return;
  try {
    // One not yet applied to a restored list is kept, however old.
    if (!(await catchUp(ctx, config)).done) return;
    await record.removeBefore(new Date(config.now() - RESTORE_KEPT_DAYS * DAY_MS).toISOString());
  } catch (error) {
    ctx.log.error("newsletter restore record could not be applied or expired", { error: errorName(error) });
  }
}
