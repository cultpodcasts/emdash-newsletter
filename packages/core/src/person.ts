/**
 * One person's data outside the list: the delivery records, kept under the keyed hash of their
 * address. Read for a download, and erased on request.
 *
 * A delivery record is also what stops a round-up being sent to the same person twice (send.ts), so
 * erasing must not let that happen. A send that is "sent" can never run again, and its records are
 * deleted. Any other can still run, or be approved again, and for it the record stays, cut down to
 * which send and how it ended.
 */
import type { PluginContext, StorageCollection } from "emdash";
import { LEASE_MS, type Delivery, type Send } from "./send.js";

const PAGE_SIZE = 50;

async function allSends(ctx: PluginContext) {
  const sends = ctx.storage["sends"] as StorageCollection<Send>;
  const found: { id: string; data: Send }[] = [];
  let cursor: string | undefined;
  do {
    const page = await sends.query({ orderBy: { approvedAt: "asc" }, limit: PAGE_SIZE, ...(cursor ? { cursor } : {}) });
    found.push(...page.items);
    cursor = page.hasMore ? page.cursor : undefined;
  } while (cursor);
  return found;
}

/** Every delivery record of these subscriber references, oldest send first. */
async function deliveriesOf(ctx: PluginContext, subscribers: string[]) {
  const deliveries = ctx.storage["deliveries"] as StorageCollection<Delivery>;
  const found: { key: string; send: Send; revision: string; delivery: Delivery }[] = [];
  const keys = (await allSends(ctx)).flatMap(({ id, data: send }) =>
    subscribers.map((subscriber) => ({ key: `${id}/${subscriber}`, send })),
  );
  // In batches, so that a site with years of sends does not make a query for each.
  for (let start = 0; start < keys.length; start += PAGE_SIZE) {
    const batch = keys.slice(start, start + PAGE_SIZE);
    const held = await deliveries.getMany(batch.map(({ key }) => key));
    for (const { key, send } of batch) {
      if (!held.has(key)) continue;
      const current = await deliveries.getVersioned(key);
      if (current) found.push({ key, send, revision: current.revision, delivery: current.value });
    }
  }
  return found;
}

/** The round-ups recorded as sent, or tried, to one person. */
export async function roundupsSentTo(ctx: PluginContext, subscribers: string[]) {
  return (await deliveriesOf(ctx, subscribers)).map(({ send, delivery: { state, at, error } }) => ({
    newsletter: send.approved.newsletter,
    post: send.approved.post,
    title: send.approved.title,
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
}

/** Erases the delivery records of one person, who must already be off the list. Safe to repeat. */
export async function eraseDeliveries(ctx: PluginContext, subscribers: string[], now: number): Promise<Erased> {
  const deliveries = ctx.storage["deliveries"] as StorageCollection<Delivery>;
  const erased: Erased = { deleted: 0, kept: 0, busy: 0 };
  for (const { key, send, revision, delivery } of await deliveriesOf(ctx, subscribers)) {
    if (send.status === "sent") {
      const { applied } = await deliveries.compareAndDelete(key, revision);
      erased[applied ? "deleted" : "busy"]++;
      continue;
    }
    const { campaign, state, at, error } = delivery;
    // A claim a run may still settle, or has yet to be noticed as abandoned, is read by its time.
    if (state === "sending" && at && (send.leaseUntil !== 0 || now - Date.parse(at) < LEASE_MS)) {
      erased.busy++;
      continue;
    }
    if (!at && !error) {
      erased.kept++;
      continue;
    }
    const { applied } = await deliveries.compareAndSet(key, revision, { campaign, state });
    erased[applied ? "kept" : "busy"]++;
  }
  return erased;
}
