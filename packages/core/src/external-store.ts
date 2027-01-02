/**
 * A subscriber store outside the site's database, such as Turso, that the site passes to the plugin
 * in place of its own storage. The built-in provider runs on it unchanged, so it keeps the same
 * rules. Delivery records go with the list (delivery-records.ts). This adds what only applies to a
 * separate database: when it cannot be reached the answer is "unavailable", never the site's own
 * storage instead; and where the list is.
 *
 * A site that already has subscribers keeps them in its own storage, in use, until an admin moves
 * them (move.ts). If both hold records and no move was started, neither is used: acting on one would
 * report done what may still stand in the other.
 */
import type { PluginContext, StorageCollection } from "emdash";
import { separateRecords, type ExternalRecords } from "./delivery-records.js";
import {
  across,
  deleteMarkers,
  moveBatch,
  otherSide,
  readListState,
  SETTLE_MS,
  toCopy,
  writeListState,
  type ListState,
  type Side,
} from "./move.js";
import { ensureSendScheduled, type Send } from "./send.js";
import { errorName } from "./signup.js";
import { unavailable, type SubscriberFacts } from "./subscriber-provider.js";
import { storeFor, type SubscriberStore } from "./subscribers.js";

export interface ExternalSubscriberStore extends SubscriberStore {
  /** Delivery records and the rest that is kept about a subscriber, in the same database. */
  readonly records: ExternalRecords;
  /** What the privacy text says about this database. Each sentence has to be true of it. */
  readonly privacyFacts: {
    /** A whole sentence, in the site's voice. */
    heldIn: string;
    /** Completing "The mailing list database is held in …". Left out if not known. */
    dataLocation?: string;
    /** Completing "Backups of the mailing list database are kept for …". Left out if not known. */
    backupRetention?: string;
  };
}

/** Where the list is; `both` when records are in both databases and no move says which to use. */
export type Location = ListState & { both?: true };

export interface MoveStatus {
  /** Where the list is, or is being moved to. */
  at: Side;
  both?: true;
  move?: {
    switched: boolean;
    deleting: boolean;
    /** Records still to be copied. */
    left: number;
    /** Records in the old copy. */
    copies: number;
  };
}

const MARKERS = ["moved", "reserved", "removed"];
const MOVE_LEASE_MS = 2 * 60_000;
const PAGE_SIZE = 100;

type Where = Parameters<SubscriberStore["count"]>[0];

/** The store's operations, each on the store `target` gives at the time. */
const through = (target: () => Promise<SubscriberStore>): SubscriberStore => ({
  getVersioned: async (id) => (await target()).getVersioned(id),
  compareAndSet: async (id, revision, value) => (await target()).compareAndSet(id, revision, value),
  compareAndDelete: async (id, revision) => (await target()).compareAndDelete(id, revision),
  query: async (options) => (await target()).query(options),
  count: async (where) => (await target()).count(where),
});

/**
 * The list of a site given no separate database: its own storage. Refused while a move has the list
 * elsewhere, or part of it, as what is here would then be out of date.
 */
export function siteList(ctx: PluginContext): SubscriberStore {
  let checked: Promise<SubscriberStore> | undefined;
  const check = async () => {
    const state = (await readListState(ctx))?.value;
    if (state && (state.at === "external" || state.move)) {
      ctx.log.error(
        "newsletter: the list was moved to a separate subscriber database, which the plugin has not been given. Give it subscriberStore again",
      );
      throw unavailable();
    }
    return storeFor(ctx);
  };
  return through(() => (checked ??= check()));
}

/** The external list as one request or task uses it: where the list is, is looked at once. */
export function externalList(ctx: PluginContext, external: ExternalSubscriberStore) {
  const call = async <T>(work: () => Promise<T>): Promise<T> => {
    try {
      return await work();
    } catch (error) {
      // The kind only: a database client's message can carry its URL or the values sent.
      ctx.log.error("newsletter subscriber database failed", { error: errorName(error) });
      throw unavailable();
    }
  };
  const remote: SubscriberStore = {
    getVersioned: (id) => call(() => external.getVersioned(id)),
    compareAndSet: (id, revision, value) => call(() => external.compareAndSet(id, revision, value)),
    compareAndDelete: (id, revision) => call(() => external.compareAndDelete(id, revision)),
    query: (options) => call(() => external.query(options)),
    count: (where) => call(() => external.count(where)),
  };
  const stores: Record<Side, SubscriberStore> = { site: storeFor(ctx), external: remote };

  let found: Promise<Location> | undefined;
  const look = async (): Promise<Location> => {
    const state = (await readListState(ctx))?.value;
    if (state) return state;
    // No move has been started: the list is wherever records already are.
    if (!(await stores.site.count())) return { at: "external" };
    if (!(await remote.count())) return { at: "site" };
    return { at: "site", both: true };
  };
  const location = () => (found ??= look());

  let chosen: Promise<SubscriberStore> | undefined;
  const choose = async () => {
    const { at, move, both } = await location();
    if (both) {
      ctx.log.error(
        "newsletter: subscriber records are in both this site's own storage and the external database, so neither is used",
      );
      throw unavailable();
    }
    const other = stores[otherSide(at)];
    return move ? across(other, stores[at], true) : across(stores[at], other, false);
  };
  /** Where the list is has changed. */
  const forget = () => {
    found = chosen = undefined;
  };

  const records = () => separateRecords(ctx, external.records, location, call);

  /** One mover at a time. Null while another has the turn, or gives what ends this one. */
  const takeTurn = async (now: number) => {
    const turns = ctx.storage["counters"] as StorageCollection<{ until: number }>;
    const held = await turns.getVersioned("moving-list");
    if (held && held.value.until > now) return null;
    const taken = await turns.compareAndSet("moving-list", held?.revision ?? null, { until: now + MOVE_LEASE_MS });
    if (!taken.applied) return null;
    return async () => {
      try {
        await turns.compareAndDelete("moving-list", taken.revision);
      } catch {
        // It runs out by itself.
      }
    };
  };

  /**
   * Before the list is taken to be moved: a place in the list means nothing in the other database, so
   * each unfinished send starts the list again, where its delivery records and approval time still
   * decide who is owed it. False if a send is being worked, or changed meanwhile.
   */
  const releaseSends = async (to: Side, now: number) => {
    const sends = ctx.storage["sends"] as StorageCollection<Send>;
    let cursor: string | undefined;
    do {
      const page = await sends.query({ limit: PAGE_SIZE, ...(cursor ? { cursor } : {}) });
      for (const { id, data } of page.items) {
        // Delivery records are coming to the site's own storage.
        const back = to === "site" && data.recordsApart;
        if (!data.cursor && !back && data.leaseUntil <= now) continue;
        const current = await sends.getVersioned(id);
        if (!current) continue;
        if (current.value.leaseUntil > now) return false;
        const { recordsApart, ...send } = current.value;
        const next: Send = { ...send, cursor: null, ...(recordsApart && to === "external" ? { recordsApart } : {}) };
        if (!(await sends.compareAndSet(id, current.revision, next)).applied) return false;
      }
      cursor = page.hasMore ? page.cursor : undefined;
    } while (cursor);
    // No send holds a position now.
    const { positions } = external.records;
    for (;;) {
      const page = await call(() => positions.query({ limit: PAGE_SIZE }));
      if (!page.items.length) return true;
      await call(() => positions.deleteMany(page.items.map(({ id }) => id)));
    }
  };

  /** One batch of a move. True if there was anything for it to do. */
  const moveStep = async (now: number, limit: number): Promise<boolean> => {
    const current = await readListState(ctx);
    const move = current?.value.move;
    if (!current || !move || (move.switched && !move.deleting)) return false;
    const done = await takeTurn(now);
    if (!done) return true;
    const { at } = current.value;
    const [from, to] = [stores[otherSide(at)], stores[at]];
    try {
      if (!move.switched) {
        if ((await moveBatch(ctx, from, to, limit)) !== "done") return true;
        if (now < move.startedAt + SETTLE_MS || !(await releaseSends(at, now))) return true;
        const latest = await readListState(ctx);
        if (!latest?.value.move) return true;
        const { checked: _, ...rest } = latest.value.move;
        await writeListState(ctx, latest.revision, { at, move: { ...rest, switched: true } });
        ctx.log.info("newsletter list moved", { to: at, records: await from.count({ status: "moved" } as unknown as Where) });
        return true;
      }
      if (!(await deleteMarkers(from, MARKERS, limit * 4))) return true;
      if (!(await deleteMarkers(to, ["removed"], limit * 4))) return true;
      // Delivery records too must all have left the old database.
      forget();
      if (!(await records().settled(now))) return true;
      await writeListState(ctx, current.revision, { at });
      ctx.log.info("newsletter old copy of the list deleted", { list: at });
      return true;
    } finally {
      forget();
      await done();
    }
  };

  return {
    /** For everything that reads or changes the list, wherever it is. */
    records: through(() => (chosen ??= choose())),
    remote,
    /** Delivery records, queued cleanups and places in the list: wherever the list is. */
    deliveryRecords: records,
    moveStep,

    async moveStatus(): Promise<MoveStatus> {
      const { at, move, both } = await location();
      if (!move) return { at, ...(both ? { both } : {}) };
      const from = stores[otherSide(at)];
      const [left, copies] = await Promise.all([
        from.count(toCopy as unknown as Where),
        from.count({ status: "moved" } as unknown as Where),
      ]);
      return { at, move: { switched: move.switched, deleting: !!move.deleting, left, copies } };
    },

    /** Starts a move to `to`. Gives why it was not started. */
    async startMove(to: Side, now: number): Promise<string | null> {
      const current = await readListState(ctx);
      forget();
      const { at, move, both } = await location();
      if (move) return "A move is already under way, or its old copy has yet to be deleted.";
      if (both) return "Subscriber records are in both databases, so neither can be moved. See the plugin's README.";
      if (at === to) return "The list is already there.";
      const target = stores[to];
      // What an earlier move may have left behind.
      for (let n = 0; !(await deleteMarkers(target, MARKERS, PAGE_SIZE)); n++) {
        if (n === 5) return "The database to move to is still being cleared of an earlier move. Try again.";
      }
      if (await target.count(toCopy as unknown as Where)) return "The database to move to already holds subscriber records.";
      // Where it was must be reachable, or signups and unsubscribes would fail from here on.
      await stores[at].count();
      if (!(await ensureSendScheduled(ctx))) return "The task that moves the list could not be scheduled.";
      const written = await writeListState(ctx, current?.revision ?? null, {
        at: to,
        move: { switched: false, startedAt: now },
      });
      forget();
      return written.applied ? null : "Where the list is changed meanwhile. Try again.";
    },

    /** An admin's confirmation that the old copy is to be deleted. Gives why it was not taken. */
    async deleteOldCopy(): Promise<string | null> {
      const current = await readListState(ctx);
      const move = current?.value.move;
      if (!current || !move?.switched) return "There is no old copy that can be deleted yet.";
      const written = await writeListState(ctx, current.revision, { ...current.value, move: { ...move, deleting: true } });
      forget();
      return written.applied ? null : "Where the list is changed meanwhile. Try again.";
    },

    /** What the privacy text says of where the list is. `builtIn` is what is said of the site's own. */
    async privacyFacts(builtIn: SubscriberFacts): Promise<SubscriberFacts> {
      const { heldIn, ...separate } = external.privacyFacts;
      try {
        const { at, move, both } = await location();
        if (!move && !both) return at === "site" ? builtIn : { heldIn, separate: { ...separate, holdsRecords: true } };
      } catch {
        // Where it is is not known.
      }
      return {
        heldIn: `${builtIn.heldIn} Some of it may also be in a separate database that we connect to for that purpose.`,
        separate,
      };
    },
  };
}
