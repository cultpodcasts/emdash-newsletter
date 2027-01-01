/**
 * One person's data outside the list: the delivery records, kept under the keyed hash of their
 * address, where the list is (delivery-records.ts). Read for a download, erased on request, and
 * forgotten when they unsubscribe.
 *
 * A delivery record is also what stops a round-up being sent to the same person twice (send.ts), so
 * removing it must not let that happen. A send that is "sent" or "closed" can never run again, and its
 * records are deleted. Any other can still run, or be approved again, and for it the record stays, cut
 * down to which send and how it ended.
 *
 * Unsubscribing does this for them, without being able to fail: a little is done with the request,
 * and what is left, including an email that may be on its way, is queued for the scheduled task.
 * The request does what it can itself, so that sent records go at once even where the task never
 * runs. Records are found by the subscriber they hold, so only that person's, and the sends they are
 * of, are read: not every send.
 */
import type { PluginContext, StorageCollection } from "emdash";
import type { DeliveryRecords } from "./delivery-records.js";
import { LEASE_MS, neverRunsAgain, type Delivery, type Send } from "./send.js";
import { errorName } from "./signup.js";
import { unavailable, type SubscriberProvider } from "./subscriber-provider.js";

const PAGE_SIZE = 50;
/**
 * Records changed with an unsubscribe request, and in one scheduled run. Each is two queries, and a
 * host may allow one request only about 50 (Cloudflare's free plan).
 */
const REQUEST_RECORDS = 10;
const RUN_RECORDS = 10;
/** Queued cleanups looked at in one run. */
const RUN_CLEANUPS = 3;
const RETRY_MS = 60_000;
const RETRY_AFTER_ERROR_MS = 60 * 60_000;

export const CLEANUP_INDEXES = ["due", "subscriber"];

/** An unsubscribe whose records are still to be dealt with. */
export interface Cleanup {
  subscriber: string;
  /** Null for every newsletter. */
  newsletter: string | null;
  /** When they unsubscribed: later records are from having subscribed again, and are left. */
  before: string;
  due: number;
}

/** What is needed of a send, without the email it holds. */
interface SendRef {
  /** "not held" where this site has no such send, as after its database was restored to before it. */
  status: Send["status"] | "not held";
  leaseUntil: number;
  approvedAt: string;
  newsletter: string;
  post: string;
  title: string;
}

interface Found {
  key: string;
  send: SendRef;
  delivery: Delivery;
}

/**
 * Every delivery record of these subscriber references, or only those of one newsletter's sends,
 * oldest send first. Found by the reference each record holds, never by reading the sends.
 */
async function deliveriesOf(
  ctx: PluginContext,
  { deliveries }: DeliveryRecords,
  subscribers: string[],
  newsletter: string | null = null,
): Promise<Found[]> {
  const records: { id: string; data: Delivery }[] = [];
  for (const subscriber of subscribers) {
    let cursor: string | undefined;
    do {
      // Ordered by the same field: without that EmDash's storage reads along every record there is.
      const page = await deliveries.query({
        where: { subscriber },
        orderBy: { subscriber: "asc" },
        limit: PAGE_SIZE,
        ...(cursor ? { cursor } : {}),
      });
      // A send's id starts with its newsletter's, which has no dot (send.ts).
      records.push(...page.items.filter(({ data }) => newsletter === null || data.campaign.startsWith(`${newsletter}.`)));
      cursor = page.hasMore ? page.cursor : undefined;
    } while (cursor);
  }
  const sends = await sendsNamed(ctx, [...new Set(records.map(({ data }) => data.campaign))]);
  return records
    .map(({ id, data }) => ({ key: id, send: sends.get(data.campaign)!, delivery: data }))
    .sort((a, b) => a.send.approvedAt.localeCompare(b.send.approvedAt));
}

async function sendsNamed(ctx: PluginContext, campaigns: string[]) {
  const sends = ctx.storage["sends"] as StorageCollection<Send>;
  const named = new Map<string, SendRef>();
  for (let start = 0; start < campaigns.length; start += PAGE_SIZE) {
    const batch = campaigns.slice(start, start + PAGE_SIZE);
    const held = await sends.getMany(batch);
    for (const id of batch) {
      const send = held.get(id);
      const dot = id.indexOf(".");
      named.set(
        id,
        send
          ? {
              status: send.status,
              leaseUntil: send.leaseUntil,
              approvedAt: send.approvedAt,
              newsletter: send.approved.newsletter,
              post: send.approved.post,
              title: send.approved.title,
            }
          : // It could be approved again, so its records are kept as an unfinished send's are.
            { status: "not held", leaseUntil: 0, approvedAt: "", newsletter: id.slice(0, dot), post: id.slice(dot + 1), title: "" },
      );
    }
  }
  return named;
}

/** The round-ups recorded as sent, or tried, to one person. */
export async function roundupsSentTo(ctx: PluginContext, records: DeliveryRecords, subscribers: string[]) {
  const found = await deliveriesOf(ctx, records, subscribers);
  return found.map(({ send, delivery: { state, at, error } }) => ({
    newsletter: send.newsletter,
    post: send.post,
    title: send.title,
    approvedAt: send.approvedAt,
    sendStatus: send.status,
    outcome: state === "sending" ? "not known" : state,
    ...(at ? { at } : {}),
    ...(error ? { error } : {}),
  }));
}

export interface Erased {
  /** Records deleted. */
  deleted: number;
  /** Records of unfinished sends, now holding only the send and the outcome. */
  kept: number;
  /** Records left as they were because the email may be on its way: erase again later. */
  busy: number;
  /** The limit on changes was reached with records still to do. */
  more: boolean;
  /** Records are still being moved to the subscriber database, so none was looked at. */
  moving?: true;
}

/** What is to be done with one record. */
function fate(send: SendRef, { state, at, error }: Delivery, now: number): "delete" | "cut" | "busy" | "done" {
  if (send.status !== "not held" && neverRunsAgain(send.status)) return "delete";
  // A claim a run may still settle, or has yet to be noticed as abandoned, is read by its time.
  if (state === "sending" && at && (send.leaseUntil !== 0 || now - Date.parse(at) < LEASE_MS)) return "busy";
  return at || error ? "cut" : "done";
}

interface Scope {
  /** Only this newsletter's records; left out or null for every one. */
  newsletter?: string | null;
  /** Records timed after this are left. */
  before?: number;
  /** Changes still allowed, shared between calls. */
  allowed?: { records: number };
}

/** Erases the delivery records of one person, who must already be off the list. Safe to repeat. */
export async function eraseDeliveries(
  ctx: PluginContext,
  records: DeliveryRecords,
  subscribers: string[],
  now: number,
  { newsletter = null, before = Infinity, allowed = { records: Infinity } }: Scope = {},
): Promise<Erased> {
  const { deliveries } = records;
  const erased: Erased = { deleted: 0, kept: 0, busy: 0, more: false };
  const later = ({ at }: Delivery) => !!at && Date.parse(at) > before;
  const cut: { key: string; campaign: string }[] = [];
  for (const { key, send, delivery } of await deliveriesOf(ctx, records, subscribers, newsletter)) {
    if (later(delivery)) continue;
    const planned = fate(send, delivery, now);
    if (planned === "busy") erased.busy++;
    else if (planned === "done") erased.kept++;
    else if (allowed.records <= 0) erased.more = true;
    else {
      allowed.records--;
      const current = await deliveries.getVersioned(key);
      if (!current || later(current.value)) continue;
      const action = fate(send, current.value, now);
      if (action === "delete") {
        const { applied } = await deliveries.compareAndDelete(key, current.revision);
        erased[applied ? "deleted" : "busy"]++;
      } else if (action === "cut") {
        const { campaign, subscriber, state } = current.value;
        const { applied } = await deliveries.compareAndSet(key, current.revision, { campaign, subscriber, state, cut: true });
        erased[applied ? "kept" : "busy"]++;
        if (applied) cut.push({ key, campaign });
      } else erased[action === "busy" ? "busy" : "kept"]++;
    }
  }
  const gone = await deleteIfSent(ctx, records, cut);
  erased.kept -= gone;
  erased.deleted += gone;
  return erased;
}

/**
 * A send can finish, or be closed, while its record is being cut down, after it has deleted the cut records it
 * found (send.ts), so it is looked at again. Returns how many were deleted.
 */
async function deleteIfSent(
  ctx: PluginContext,
  records: DeliveryRecords,
  cut: { key: string; campaign: string }[],
): Promise<number> {
  const sends = ctx.storage["sends"] as StorageCollection<Send>;
  let gone = 0;
  for (let start = 0; start < cut.length; start += PAGE_SIZE) {
    const batch = cut.slice(start, start + PAGE_SIZE);
    const now = await sends.getMany([...new Set(batch.map(({ campaign }) => campaign))]);
    const keys = batch
      .filter(({ campaign }) => {
        const status = now.get(campaign)?.status;
        return status && neverRunsAgain(status);
      })
      .map(({ key }) => key);
    // It can never run again, so there is nothing a delete could undo.
    if (keys.length) await records.deliveries.deleteMany(keys);
    gone += keys.length;
  }
  return gone;
}

/** What is queued for these subscriber references. */
async function queuedFor({ cleanups }: DeliveryRecords, subscribers: string[]) {
  const found: { id: string; data: Cleanup }[] = [];
  for (const subscriber of subscribers) {
    // At most one for each newsletter, and one for all of them.
    found.push(...(await cleanups.query({ where: { subscriber }, limit: 100 })).items);
  }
  return found;
}

/** For the download: the unsubscribes whose records have not all been dealt with. */
export async function cleanupsWaiting(records: DeliveryRecords, subscribers: string[]) {
  const found = await queuedFor(records, subscribers);
  return found.map(({ data: { newsletter, before } }) => ({ newsletter: newsletter ?? "all", unsubscribedAt: before }));
}

/** Erases everything of one person's, for the admin's "Erase their data". */
export async function eraseAll(
  ctx: PluginContext,
  records: DeliveryRecords,
  subscribers: string[],
  now: number,
): Promise<Erased> {
  if (!(await records.settled(now))) {
    // Queued, so that the task erases them once they have all arrived.
    await forgetDeliveries(ctx, records, subscribers, null, now);
    return { deleted: 0, kept: 0, busy: 0, more: false, moving: true };
  }
  // A position no send holds may name them.
  await records.sweepPositions(now);
  const erased = await eraseDeliveries(ctx, records, subscribers, now);
  // What is on its way is also taken up by the scheduled task.
  if (erased.busy) await forgetDeliveries(ctx, records, subscribers, null, now);
  else {
    // Nothing is left that an earlier unsubscribe queued.
    const queued = await queuedFor(records, subscribers);
    if (queued.length) await records.cleanups.deleteMany(queued.map(({ id }) => id));
  }
  return erased;
}

/** Never the subscriber's reference. */
const failed = (ctx: PluginContext, error: unknown) =>
  ctx.log.error("newsletter delivery record cleanup failed", { error: errorName(error) });

/**
 * For someone who has just unsubscribed from one newsletter, or with null from all, which is also
 * what an erase leaves to be done. Never throws: they are off the list, whatever becomes of this.
 */
export async function forgetDeliveries(
  ctx: PluginContext,
  records: DeliveryRecords,
  subscribers: string[],
  newsletter: string | null,
  now: number,
): Promise<void> {
  const allowed = { records: REQUEST_RECORDS };
  for (const subscriber of subscribers) {
    const key = `${subscriber}/${newsletter ?? "_all"}`;
    let queued: string | undefined;
    try {
      // Before the work, so that whatever stops the request, it is taken up again.
      const current = await records.cleanups.getVersioned(key);
      const cleanup: Cleanup = { subscriber, newsletter, before: new Date(now).toISOString(), due: now };
      const written = await records.cleanups.compareAndSet(key, current?.revision ?? null, cleanup);
      if (written.applied) queued = written.revision;
    } catch (error) {
      failed(ctx, error);
    }
    try {
      // Left queued while some are still to be moved, or they would be missed.
      if (!(await records.settled(now))) continue;
      const { busy, more } = await eraseDeliveries(ctx, records, [subscriber], now, { newsletter, before: now, allowed });
      if (queued && !busy && !more) await records.cleanups.compareAndDelete(key, queued);
    } catch (error) {
      failed(ctx, error);
    }
  }
}

/**
 * Queues what {@link forgetDeliveries} does, for the send task to do within its own limits: two
 * queries, whatever there is to delete. Records timed after `before` are left.
 */
export async function queueCleanup(
  { cleanups }: DeliveryRecords,
  subscriber: string,
  newsletter: string | null,
  before: string,
  now: number,
): Promise<void> {
  const key = `${subscriber}/${newsletter ?? "_all"}`;
  for (let attempt = 0; attempt < 3; attempt++) {
    const current = await cleanups.getVersioned(key);
    const held = current?.value;
    const cleanup: Cleanup = { subscriber, newsletter, before: held && held.before > before ? held.before : before, due: now };
    if ((await cleanups.compareAndSet(key, current?.revision ?? null, cleanup)).applied) return;
  }
  throw unavailable();
}

/** {@link forgetDeliveries} for every reference an address can have, from all newsletters. */
export async function forgetAddress(
  ctx: PluginContext,
  records: DeliveryRecords,
  list: SubscriberProvider,
  address: string,
  now: number,
): Promise<void> {
  try {
    const references = (await list.stored(address)).map(({ subscriber }) => subscriber);
    await forgetDeliveries(ctx, records, references, null, now);
  } catch (error) {
    failed(ctx, error);
  }
}

/** Takes up what unsubscribe requests left. Never throws. True if there was any to take up. */
export async function runCleanups(ctx: PluginContext, records: DeliveryRecords, now: number): Promise<boolean> {
  try {
    const { cleanups } = records;
    const { items } = await cleanups.query({ where: { due: { lte: now } }, orderBy: { due: "asc" }, limit: RUN_CLEANUPS });
    const allowed = { records: RUN_RECORDS };
    for (const { id } of items) {
      const current = await cleanups.getVersioned(id);
      if (!current) continue;
      const { subscriber, newsletter, before } = current.value;
      try {
        const scope = { newsletter, before: Date.parse(before), allowed };
        const { busy, more } = await eraseDeliveries(ctx, records, [subscriber], now, scope);
        if (busy || more) await cleanups.compareAndSet(id, current.revision, { ...current.value, due: now + RETRY_MS });
        else await cleanups.compareAndDelete(id, current.revision);
      } catch (error) {
        failed(ctx, error);
        // Put back, so that one that keeps failing does not hold up the others.
        await cleanups.compareAndSet(id, current.revision, { ...current.value, due: now + RETRY_AFTER_ERROR_MS });
      }
    }
    return items.length > 0;
  } catch (error) {
    failed(ctx, error);
    return false;
  }
}
