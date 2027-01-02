/**
 * Moving the list between the site's database and a separate one, either way, while it stays in use
 * (cultpodcasts/freedomtimes#312).
 *
 * Each record is moved on its own. It is first marked in the old database as being moved, which no
 * other write can then get past, then copied, read back, and only then marked as gone. A record that
 * is not marked is read and written where it still is; a marked one, and any new one, in the new
 * database. So signups, unsubscribes and reports carry on throughout, and each is made in one place.
 * Nothing here sends email, and a record is copied as it is: addresses stay encrypted under the same
 * keys, and consent, unsubscribes, bounces and complaints arrive as they were.
 *
 * The old copy is kept until an admin confirms. What is deleted from the new database meanwhile
 * leaves a marker there, so that no copy still on its way can put it back, and the old copy of
 * someone who unsubscribes or is erased is cut down to the marker.
 */
import type { PluginContext, StorageCollection } from "emdash";
import { unavailable } from "./subscriber-provider.js";
import type { SubscriberDocument, SubscriberStore } from "./subscribers.js";

export type Side = "site" | "external";

export const otherSide = (side: Side): Side => (side === "site" ? "external" : "site");

/** Where the list is. Kept in the site's own database once a move has been started. */
export interface ListState {
  /** Where the list is, or is being moved to. */
  at: Side;
  /** Set while there is still a copy on the other side. */
  move?: {
    /** Every record has been copied and checked. The old copy is all that is left there. */
    switched: boolean;
    startedAt: number;
    /** How far the check of the copies has got. */
    checked?: string;
    /** An admin has confirmed that the old copy is to be deleted. */
    deleting?: true;
  };
}

/**
 * No record is taken to have been moved for good sooner than this after the start, which is longer
 * than a request that began before it can go on writing.
 */
export const SETTLE_MS = 2 * 60_000;

const STATE = "list-location";

const states = (ctx: PluginContext) => ctx.storage["counters"] as StorageCollection<ListState>;

export const readListState = (ctx: PluginContext) => states(ctx).getVersioned(STATE);

export const writeListState = (ctx: PluginContext, revision: string | null, state: ListState) =>
  states(ctx).compareAndSet(STATE, revision, state);

/** A document as these operations see it: a record, or one of the markers. */
type Doc = Record<string, unknown>;

const LIVE = ["pending", "active", "unsubscribed"];

/** "moving" is a record marked and not yet known to be copied. It is still whole. */
const isLive = (doc: Doc) => LIVE.includes(doc["status"] as string) || doc["status"] === "moving";

/** The record a document holds, without the mark of being moved. */
function asRecord(doc: Doc): Doc {
  if (doc["status"] !== "moving") return doc;
  const { was, ...record } = doc;
  return { ...record, status: was };
}

const same = (one: unknown, other: unknown): boolean => {
  if (one === other) return true;
  if (!one || !other || typeof one !== "object" || typeof other !== "object") return false;
  const [left, right] = [one as Doc, other as Doc];
  const keys = Object.keys(left);
  return keys.length === Object.keys(right).length && keys.every((key) => same(left[key], right[key]));
};

const read = async (store: SubscriberStore, id: string) => {
  const found = await store.getVersioned(id);
  return found ? { value: found.value as unknown as Doc, revision: found.revision } : null;
};

const write = (store: SubscriberStore, id: string, revision: string | null, doc: Doc) =>
  store.compareAndSet(id, revision, doc as unknown as SubscriberDocument);

/** Moves one record, or finishes moving it. Safe to repeat, and to run twice at once. */
export async function copyRecord(from: SubscriberStore, to: SubscriberStore, id: string): Promise<void> {
  for (let attempt = 0; attempt < 3; attempt++) {
    const source = await read(from, id);
    if (!source || !isLive(source.value)) return;
    let { value, revision } = source;
    if (value["status"] !== "moving") {
      const marked = { ...value, status: "moving", was: value["status"] };
      const written = await write(from, id, revision, marked);
      if (!written.applied) continue;
      [value, revision] = [marked, written.revision];
    }
    const record = asRecord(value);
    const held = await read(to, id);
    // A record or a deletion already there is newer than this copy, and stays.
    if (!held || held.value["status"] === "moved" || held.value["status"] === "reserved") {
      const written = await write(to, id, held?.revision ?? null, record);
      if (!written.applied) continue;
      const copy = await read(to, id);
      if (!copy || (copy.revision === written.revision && !same(copy.value, record))) {
        throw new Error("newsletter: a copied record does not match");
      }
    }
    await write(from, id, revision, { status: "moved", record });
    return;
  }
  throw unavailable();
}

type Query = Parameters<SubscriberStore["query"]>[0];
type Page = Awaited<ReturnType<SubscriberStore["query"]>>;

const records = (page: Page) =>
  page.items
    .filter(({ data }) => isLive(data as unknown as Doc))
    .map(({ id, data }) => ({ id, data: asRecord(data as unknown as Doc) as unknown as SubscriberDocument }));

/**
 * The list as the built-in provider sees it, over two databases. `from` is the one records may be
 * leaving. With `moving`, new records are made in `to`; without, in `from`, and `to` is only looked
 * at for a record marked as gone there, such as by a move started after this request began.
 */
export function across(from: SubscriberStore, to: SubscriberStore, moving: boolean): SubscriberStore {
  /** Which database a revision belongs to. */
  const tag = (side: "f" | "t", result: { applied: boolean; revision?: string }) =>
    (result.applied ? { applied: true, revision: `${side}:${result.revision}` } : { applied: false }) as Awaited<
      ReturnType<SubscriberStore["compareAndSet"]>
    >;
  const sideOf = (revision: string) => (revision.startsWith("f:") ? ([from, "f"] as const) : ([to, "t"] as const));

  /** The old copy of someone of whom nothing is held any more is cut down to its marker. */
  const cutDown = async (id: string) => {
    if (!moving) return;
    const old = await read(from, id);
    if (old?.value["status"] === "moved" && old.value["record"]) await write(from, id, old.revision, { status: "moved" });
  };

  const inNew = async (id: string) => {
    const found = await read(to, id);
    return found && isLive(found.value)
      ? { value: asRecord(found.value) as unknown as SubscriberDocument, revision: `t:${found.revision}` }
      : null;
  };

  /** A new record, in the database that records are now made in. */
  const insert = async (id: string, doc: Doc) => {
    if (!moving) {
      const made = await write(from, id, null, doc);
      if (made.applied) return tag("f", made);
    }
    let old = await read(from, id);
    if (old && isLive(old.value)) return { applied: false } as const;
    // A marker of a deletion, left from an earlier move: nothing is held here.
    if (!moving && (!old || old.value["status"] === "removed")) {
      return tag("f", await write(from, id, old?.revision ?? null, doc));
    }
    // Marked in the old one first, so that a request which began before the move cannot make a
    // second record there.
    if (!old || old.value["status"] === "removed") {
      if (!(await write(from, id, old?.revision ?? null, { status: "reserved" })).applied) return { applied: false } as const;
      old = null;
    }
    const held = await read(to, id);
    if (held && isLive(held.value)) return { applied: false } as const;
    return tag("t", await write(to, id, held?.revision ?? null, doc));
  };

  return {
    async getVersioned(id) {
      const old = await read(from, id);
      if (old && old.value["status"] !== "moving" && isLive(old.value)) {
        return { value: old.value as unknown as SubscriberDocument, revision: `f:${old.revision}` };
      }
      if (old?.value["status"] === "moving") await copyRecord(from, to, id);
      else if (!moving && (!old || old.value["status"] === "removed")) return null;
      return inNew(id);
    },

    async compareAndSet(id, revision, value) {
      if (revision === null) return insert(id, value as unknown as Doc);
      const [store, side] = sideOf(revision);
      const written = tag(side, await write(store, id, revision.slice(2), value as unknown as Doc));
      // Nothing left of them but that they are not to be emailed.
      if (written.applied && side === "t" && !(value as { email?: unknown }).email) await cutDown(id);
      return written;
    },

    async compareAndDelete(id, revision) {
      const [store, side] = sideOf(revision);
      if (side === "f") return store.compareAndDelete(id, revision.slice(2));
      const { applied } = await write(store, id, revision.slice(2), { status: "removed" });
      if (applied) await cutDown(id);
      return { applied };
    },

    // One database's records and then the other's, so an ordered list is in two parts while moving.
    async query(options: Query = {}) {
      const { cursor, ...rest } = options;
      if (!moving) {
        // A place saved while a move was on may outlast it, such as by a send part done. One after "t:"
        // is a place in what is now the list; one after "f:" was in the database since deleted, so the
        // list is read again from the start, where delivery records keep anyone from a second email.
        const place = cursor?.startsWith("t:") ? cursor.slice(2) : cursor?.startsWith("f:") ? "" : cursor;
        const page = await from.query({ ...rest, ...(place ? { cursor: place } : {}) });
        return { ...page, items: records(page) };
      }
      if (!cursor?.startsWith("t:")) {
        const page = await from.query({ ...rest, ...(cursor ? { cursor: cursor.slice(2) } : {}) });
        const items = records(page);
        if (page.hasMore) return { items, hasMore: true, cursor: `f:${page.cursor}` };
        if (items.length) return { items, hasMore: true, cursor: "t:" };
      }
      const after = cursor?.startsWith("t:") ? cursor.slice(2) : "";
      const page = await to.query({ ...rest, ...(after ? { cursor: after } : {}) });
      return { items: records(page), hasMore: page.hasMore, ...(page.hasMore ? { cursor: `t:${page.cursor}` } : {}) };
    },

    async count(where) {
      if (!moving) return from.count(where);
      const [old, now] = await Promise.all([from.count(where), to.count(where)]);
      return old + now;
    },
  };
}

/** Records still to be copied. */
export const toCopy = { status: { in: [...LIVE, "moving"] } };

const whereStatus = (status: unknown) => ({ status }) as NonNullable<NonNullable<Query>["where"]>;

/**
 * Copies a batch, or, with none left, checks a batch of what was copied. "done" once every record is
 * copied and found in the new database.
 */
export async function moveBatch(
  ctx: PluginContext,
  from: SubscriberStore,
  to: SubscriberStore,
  limit: number,
): Promise<"working" | "done"> {
  const found = await from.query({ where: whereStatus(toCopy.status), limit });
  if (found.items.length) {
    for (const { id } of found.items) await copyRecord(from, to, id);
    return "working";
  }
  const current = await readListState(ctx);
  const move = current?.value.move;
  if (!current || !move) return "done";
  // A record is a query each, so more of them than are copied in a run.
  const page = await from.query({
    where: whereStatus("moved"),
    limit: limit * 4,
    ...(move.checked ? { cursor: move.checked } : {}),
  });
  for (const { id, data } of page.items) {
    const record = (data as unknown as Doc)["record"] as Doc | undefined;
    // Nothing was kept of one unsubscribed or erased since.
    if (!record) continue;
    if (!(await read(to, id))) await write(to, id, null, record);
  }
  const checked = page.hasMore ? page.cursor : undefined;
  const { checked: _, ...rest } = move;
  await writeListState(ctx, current.revision, { ...current.value, move: { ...rest, ...(checked ? { checked } : {}) } });
  if (checked) return "working";
  // Totals too. Every record marked as gone has a document there, if only of its removal since. The
  // old database is counted first, as the new one only gains documents while the move is on.
  const gone = await from.count(whereStatus("moved"));
  const there = await to.count(whereStatus({ in: [...LIVE, "removed"] }));
  if (there >= gone) return "done";
  ctx.log.error("newsletter: the new database holds fewer records than were copied, so the move is not finished", {
    copied: gone,
    held: there,
  });
  return "working";
}

/** Deletes up to `limit` documents of these statuses, which are all markers. True if none is left. */
export async function deleteMarkers(store: SubscriberStore, statuses: string[], limit: number): Promise<boolean> {
  const page = await store.query({ where: whereStatus({ in: statuses }), limit });
  for (const { id } of page.items) {
    const found = await read(store, id);
    if (found && statuses.includes(found.value["status"] as string)) await store.compareAndDelete(id, found.revision);
  }
  return !page.items.length;
}
