/**
 * A subscriber store outside the site's database, such as Turso, that the site passes to the plugin
 * in place of its own storage. The built-in provider runs on it unchanged, so it keeps the same
 * rules. Delivery records go with the list (delivery-records.ts). This adds what only applies to a separate database: when it cannot be reached the answer is
 * "unavailable", never the site's own storage instead; and while that storage still holds
 * subscribers it is not used, so that their unsubscribes and reports are not forgotten.
 *
 * In that state the list is still the site's own, if the external database is empty: people can
 * unsubscribe, reports are recorded and an admin can act, all there. No one is signed up, confirmed
 * or sent a newsletter. If both hold records, neither is used: acting on one would report done what
 * may still stand in the other.
 */
import type { PluginContext } from "emdash";
import { separateRecords, type ExternalRecords } from "./delivery-records.js";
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

/** The store's operations, each on the store `target` gives at the time. */
const through = (target: () => Promise<SubscriberStore>): SubscriberStore => ({
  getVersioned: async (id) => (await target()).getVersioned(id),
  compareAndSet: async (id, revision, value) => (await target()).compareAndSet(id, revision, value),
  compareAndDelete: async (id, revision) => (await target()).compareAndDelete(id, revision),
  query: async (options) => (await target()).query(options),
  count: async (where) => (await target()).count(where),
});

/** The external list as one request or task uses it: what each store holds is looked at once. */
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

  let own: Promise<boolean> | undefined;
  const heldHere = () =>
    (own ??= storeFor(ctx)
      .count()
      .then((held) => held > 0));
  const refuse = (why: string) => {
    ctx.log.error(`newsletter: ${why}; moving them is not built yet`);
    return unavailable();
  };
  /** For what adds someone or emails the list. */
  const requireExternal = async () => {
    if (await heldHere()) {
      throw refuse("the external subscriber database is not used while this site's own storage holds subscriber records");
    }
  };

  let chosen: Promise<SubscriberStore> | undefined;
  const choose = async () => {
    if (!(await heldHere())) return remote;
    if ((await remote.count()) === 0) return storeFor(ctx);
    throw refuse("subscriber records are in both this site's own storage and the external database, so neither is used");
  };

  return {
    remote,
    requireExternal,
    /** Delivery records, queued cleanups and places in the list: wherever the list is. */
    deliveryRecords: () => separateRecords(ctx, external.records, heldHere, call),
    /** For unsubscribing, reports, the admin and the purge: wherever the list is. */
    records: through(() => (chosen ??= choose())),
    /** For the send. */
    sending: through(async () => {
      await requireExternal();
      return remote;
    }),
    /** What the privacy text says of where the list is. `builtIn` is what is said of the site's own. */
    async privacyFacts(builtIn: SubscriberFacts): Promise<SubscriberFacts> {
      const { heldIn, ...separate } = external.privacyFacts;
      if (!(await heldHere())) return { heldIn, separate: { ...separate, holdsRecords: true } };
      try {
        if ((await external.count()) === 0) return builtIn;
      } catch {
        // What it holds is not known.
      }
      return {
        heldIn: `${builtIn.heldIn} Some of it may also be in a separate database that we connect to for that purpose.`,
        separate,
      };
    },
  };
}
