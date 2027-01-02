/**
 * Where what is kept about a subscriber outside the list lives: delivery records, queued cleanups and
 * a send's place in the list. It goes where the list goes: the plugin's EmDash storage, or the
 * separate subscriber database, so that the site's database then holds nothing about a subscriber.
 *
 * While the list is being moved (move.ts) they stay where they were, and nothing is sent. Once it
 * has moved they follow, and until none is left nothing is sent: a claim not moved yet would be
 * missed, and the email sent a second time. A site whose list is already in a separate database may
 * still have some from an earlier build, which follow in the same way.
 */
import type { PluginContext, StorageCollection } from "emdash";
import type { Location } from "./external-store.js";
import { otherSide } from "./move.js";
import type { Cleanup } from "./person.js";
import type { Delivery, Send } from "./send.js";

type Collection<T> = Pick<
  StorageCollection<T>,
  "getVersioned" | "getMany" | "compareAndSet" | "compareAndDelete" | "deleteMany" | "query" | "count"
>;

/** One kind of record in a separate database, with the meaning EmDash's plugin storage gives each. */
export type RecordCollection = Collection<object> & {
  /** Adds those whose id is not held. One that is held is left as it is. */
  insertMany(items: { id: string; data: object }[]): Promise<void>;
};

export interface ExternalRecords {
  deliveries: RecordCollection;
  cleanups: RecordCollection;
  /** A send's place in the list, which names a subscriber. */
  positions: RecordCollection;
}

export interface DeliveryRecords {
  deliveries: Collection<Delivery> & { get(id: string): Promise<Delivery | null> };
  cleanups: Collection<Cleanup>;
  /**
   * Moves some of what the site's own storage still holds to where the records now live. False while
   * any is left, or if moving failed: until then they are not all to be found. Never throws.
   */
  settled(now: number, pages?: number): Promise<boolean>;
  /** The kind of error that stopped the last `settled`. Absent while records are only still on their way. */
  readonly failure: string | undefined;
  /** Whether the records are in a separate database, not the site's own storage. */
  apart(): Promise<boolean>;
  /**
   * Deletes positions that no send holds, left by a run that stopped before saving its send. Never
   * throws.
   */
  sweepPositions(now: number): Promise<void>;
  /** The place in the list that a send's `cursor` stands for. */
  position(saved: string | null): Promise<string | null>;
  /** Keeps a place in the list, and gives what the send is to hold as its `cursor`. */
  savePosition(position: string | null): Promise<string | null>;
  /** Forgets one that no send holds. Never throws. */
  dropPosition(saved: string | null): Promise<void>;
}

/** What a send holds in place of a position kept in the separate database. It names nobody. */
const REFERENCE = "ref:";
const PAGE_SIZE = 100;
/** Moved to the site's own storage one query each, so few at a time. */
const BACK_PAGE_SIZE = 5;
/** Longer than one mover takes. */
const MOVE_LEASE_MS = 2 * 60_000;

const stored = <T>(ctx: PluginContext, name: string) => ctx.storage[name] as StorageCollection<T>;

/** The site's own storage, when there is no separate database. */
export function siteRecords(ctx: PluginContext): DeliveryRecords {
  return {
    deliveries: stored<Delivery>(ctx, "deliveries"),
    cleanups: stored<Cleanup>(ctx, "cleanups"),
    settled: async () => true,
    failure: undefined,
    apart: async () => false,
    sweepPositions: async () => {},
    // One kept in a separate database that has since been taken away: the send starts the list again,
    // where its delivery records and approval time still decide who is owed it.
    position: async (saved) => (saved?.startsWith(REFERENCE) ? null : saved),
    savePosition: async (position) => position,
    dropPosition: async () => {},
  };
}

/** `operations` of the collection `target` gives at the time. */
function through<T>(target: () => Promise<Collection<T>>): Collection<T> & { get(id: string): Promise<T | null> } {
  return {
    get: async (id) => (await (await target()).getVersioned(id))?.value ?? null,
    getVersioned: async (id) => (await target()).getVersioned(id),
    getMany: async (ids) => (await target()).getMany(ids),
    compareAndSet: async (id, revision, value) => (await target()).compareAndSet(id, revision, value),
    compareAndDelete: async (id, revision) => (await target()).compareAndDelete(id, revision),
    deleteMany: async (ids) => (await target()).deleteMany(ids),
    query: async (options) => (await target()).query(options),
    count: async (where) => (await target()).count(where),
  };
}

/** Every call to the separate database, so that a failure is reported as the list's is. */
function guarded(collection: RecordCollection, call: <T>(work: () => Promise<T>) => Promise<T>): RecordCollection {
  return {
    getVersioned: (id) => call(() => collection.getVersioned(id)),
    getMany: (ids) => call(() => collection.getMany(ids)),
    compareAndSet: (id, revision, value) => call(() => collection.compareAndSet(id, revision, value)),
    compareAndDelete: (id, revision) => call(() => collection.compareAndDelete(id, revision)),
    insertMany: (items) => call(() => collection.insertMany(items)),
    deleteMany: (ids) => call(() => collection.deleteMany(ids)),
    query: (options) => call(() => collection.query(options)),
    count: (where) => call(() => collection.count(where)),
  };
}

/** The records of a site with a separate database. `location` says where the list is (external-store.ts). */
export function separateRecords(
  ctx: PluginContext,
  external: ExternalRecords,
  location: () => Promise<Location>,
  call: <T>(work: () => Promise<T>) => Promise<T>,
): DeliveryRecords {
  const deliveries = guarded(external.deliveries, call);
  const cleanups = guarded(external.cleanups, call);
  const positions = guarded(external.positions, call);
  const own = siteRecords(ctx);

  /** Whether the records are in the site's own storage: with the list, or where it is moving from. */
  const inSite = async () => {
    const { at, move, both } = await location();
    if (both) return true;
    return (move && !move.switched ? otherSide(at) : at) === "site";
  };

  const savePosition = async (position: string | null) => {
    if (position === null || (await inSite())) return position;
    const id = crypto.randomUUID();
    await positions.compareAndSet(id, null, { position });
    return REFERENCE + id;
  };

  /** Sends that still hold a position of their own, which names a subscriber. */
  const movePositions = async (now: number) => {
    const sends = stored<Send>(ctx, "sends");
    let cursor: string | undefined;
    do {
      const where = { status: { in: ["sending", "paused", "cancelled"] } };
      const page = await sends.query({ where, limit: PAGE_SIZE, ...(cursor ? { cursor } : {}) });
      for (const { id, data } of page.items) {
        // One being worked is left: writing to it would lose the runner its own write.
        if (!data.cursor || data.cursor.startsWith(REFERENCE) || data.leaseUntil > now) continue;
        const current = await sends.getVersioned(id);
        if (!current?.value.cursor || current.value.cursor.startsWith(REFERENCE)) continue;
        await sends.compareAndSet(id, current.revision, { ...current.value, cursor: await savePosition(current.value.cursor) });
      }
      cursor = page.hasMore ? page.cursor : undefined;
    } while (cursor);
  };

  /**
   * One mover at a time: a second one, holding a page it read before the first finished, would put
   * back a record erased since. Null while another has the turn, or gives what ends this one.
   */
  const takeTurn = async (now: number) => {
    const turns = stored<{ until: number }>(ctx, "counters");
    const held = await turns.getVersioned("moving-records");
    if (held && held.value.until > now) return null;
    const taken = await turns.compareAndSet("moving-records", held?.revision ?? null, { until: now + MOVE_LEASE_MS });
    if (!taken.applied) return null;
    return async () => {
      try {
        await turns.compareAndDelete("moving-records", taken.revision);
      } catch {
        // It runs out by itself.
      }
    };
  };

  /**
   * Marks the sends whose records are about to move, so that they are not expired from the site's
   * storage should the separate database be taken away. False if one is being worked.
   */
  const markApart = async (campaigns: string[], now: number) => {
    const sends = stored<Send>(ctx, "sends");
    for (const [id, send] of await sends.getMany(campaigns)) {
      if (send.recordsApart) continue;
      const current = await sends.getVersioned(id);
      if (!current || current.value.recordsApart) continue;
      if (current.value.leaseUntil > now) return false;
      if (!(await sends.compareAndSet(id, current.revision, { ...current.value, recordsApart: true })).applied) return false;
    }
    return true;
  };

  const move = async (now: number, pages: number) => {
    let left = pages;
    for (const [name, target] of [["deliveries", deliveries], ["cleanups", cleanups]] as const) {
      const mine = stored<object>(ctx, name);
      let more = true;
      while (more) {
        const page = await mine.query({ limit: PAGE_SIZE });
        if (!page.items.length) break;
        if (left-- <= 0) return false;
        if (name === "deliveries") {
          const campaigns = new Set(page.items.map(({ data }) => (data as Delivery).campaign));
          if (!(await markApart([...campaigns], now))) return false;
        }
        // Copied before it is deleted, so that it is always in one of them.
        await target.insertMany(page.items);
        await mine.deleteMany(page.items.map(({ id }) => id));
        more = page.hasMore;
      }
    }
    return true;
  };

  /** The other way, once the list has moved to the site's own storage. */
  const moveBack = async (pages: number) => {
    let left = pages;
    for (const [name, source] of [["deliveries", deliveries], ["cleanups", cleanups]] as const) {
      const mine = stored<object>(ctx, name);
      let more = true;
      while (more) {
        const page = await source.query({ limit: BACK_PAGE_SIZE });
        if (!page.items.length) break;
        if (left-- <= 0) return false;
        // Added only where absent, and before it is deleted.
        for (const { id, data } of page.items) await mine.compareAndSet(id, null, data);
        await source.deleteMany(page.items.map(({ id }) => id));
        more = page.hasMore;
      }
    }
    return true;
  };

  /** Runs one move of records in its turn. */
  const inTurn = async (now: number, work: () => Promise<boolean>) => {
    const done = await takeTurn(now);
    if (!done) return false;
    try {
      return await work();
    } finally {
      await done();
    }
  };

  let failure: string | undefined;

  return {
    deliveries: through<Delivery>(async () =>
      (await inSite()) ? own.deliveries : (deliveries as unknown as Collection<Delivery>),
    ),
    cleanups: through<Cleanup>(async () => ((await inSite()) ? own.cleanups : (cleanups as unknown as Collection<Cleanup>))),

    async settled(now, pages = 1) {
      failure = undefined;
      try {
        const { at, move: moving, both } = await location();
        // Nothing is to be sent while the list is in two places.
        if (moving && !moving.switched) return false;
        if (both) return true;
        if (at === "site") {
          // Left behind only by a move back, which is over once the old copy is deleted.
          if (!moving) return true;
          const counts = [deliveries.count(), cleanups.count()];
          if ((await Promise.all(counts)).every((count) => !count)) return true;
          return await inTurn(now, () => moveBack(pages));
        }
        await movePositions(now);
        const counts = [stored(ctx, "deliveries").count(), stored(ctx, "cleanups").count()];
        if ((await Promise.all(counts)).every((count) => !count)) return true;
        return await inTurn(now, () => move(now, pages));
      } catch (error) {
        failure = error instanceof Error ? error.name : "unknown";
        ctx.log.error("newsletter delivery records could not be moved", { error: failure });
        return false;
      }
    },

    get failure() {
      return failure;
    },

    apart: async () => !(await inSite()),

    async sweepPositions(now) {
      try {
        if (await inSite()) return;
        const ids: string[] = [];
        let cursor: string | undefined;
        do {
          const page = await positions.query({ limit: PAGE_SIZE, ...(cursor ? { cursor } : {}) });
          ids.push(...page.items.map(({ id }) => id));
          cursor = page.hasMore ? page.cursor : undefined;
        } while (cursor);
        if (!ids.length) return;
        // The sends are read after the positions: one being saved by a run is then seen as that run's lease.
        const held = new Set<string | null>();
        do {
          const page = await stored<Send>(ctx, "sends").query({ limit: PAGE_SIZE, ...(cursor ? { cursor } : {}) });
          for (const { data } of page.items) {
            if (data.leaseUntil > now) return;
            held.add(data.cursor);
          }
          cursor = page.hasMore ? page.cursor : undefined;
        } while (cursor);
        const orphans = ids.filter((id) => !held.has(REFERENCE + id));
        for (let start = 0; start < orphans.length; start += PAGE_SIZE) {
          await positions.deleteMany(orphans.slice(start, start + PAGE_SIZE));
        }
      } catch (error) {
        ctx.log.error("newsletter send positions could not be cleared", {
          error: error instanceof Error ? error.name : "unknown",
        });
      }
    },

    async position(saved) {
      if (!saved?.startsWith(REFERENCE)) return saved;
      // A list moved back to the site's own storage is started again.
      const { at, move: moving } = await location();
      if (moving?.switched && at === "site") return null;
      const found = await positions.getVersioned(saved.slice(REFERENCE.length));
      return (found?.value as { position?: string } | undefined)?.position ?? null;
    },

    savePosition,

    async dropPosition(saved) {
      if (!saved?.startsWith(REFERENCE)) return;
      try {
        await positions.deleteMany([saved.slice(REFERENCE.length)]);
      } catch {
        // Left in the subscriber database; nothing reads it.
      }
    },
  };
}
