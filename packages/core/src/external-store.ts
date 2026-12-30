/**
 * A subscriber store outside the site's database, such as Turso, that the site passes to the plugin
 * in place of its own storage. The built-in provider runs on it unchanged, so it keeps the same
 * rules. This adds the two that only apply to a separate database: when it cannot be reached the
 * answer is "unavailable", never the site's own storage instead; and it is not used while that
 * storage still holds subscribers, whose unsubscribes and reports would otherwise be forgotten.
 */
import type { PluginContext } from "emdash";
import { errorName } from "./signup.js";
import { unavailable } from "./subscriber-provider.js";
import { storeFor, type SubscriberStore } from "./subscribers.js";

export interface ExternalSubscriberStore extends SubscriberStore {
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

export function guardedStore(ctx: PluginContext, external: ExternalSubscriberStore): SubscriberStore {
  let empty: Promise<boolean> | undefined;
  const use = async <T>(work: () => Promise<T>): Promise<T> => {
    empty ??= storeFor(ctx)
      .count()
      .then((held) => held === 0);
    if (!(await empty)) {
      ctx.log.error(
        "newsletter: the external subscriber database is not used while this site's own storage holds subscriber records; moving them is not built yet",
      );
      throw unavailable();
    }
    try {
      return await work();
    } catch (error) {
      // The kind only: a database client's message can carry its URL or the values sent.
      ctx.log.error("newsletter subscriber database failed", { error: errorName(error) });
      throw unavailable();
    }
  };
  return {
    getVersioned: (id) => use(() => external.getVersioned(id)),
    compareAndSet: (id, revision, value) => use(() => external.compareAndSet(id, revision, value)),
    compareAndDelete: (id, revision) => use(() => external.compareAndDelete(id, revision)),
    query: (options) => use(() => external.query(options)),
    count: (where) => use(() => external.count(where)),
  };
}
