import type { StorageCollection } from "emdash";
import { HOUR_MS } from "./subscribers.js";

/** A fixed-window counter. */
export interface Counter {
  count: number;
  resetAt: number;
}

export const COUNTER_INDEXES = ["resetAt", "count"];

export type Counters = StorageCollection<Counter>;

export type Hit = "allowed" | "new-window" | "refused";

/** Counts one hit against `key`, refusing it once the hour's `limit` is used up. */
export async function hit(counters: Counters, key: string, limit: number, now: number): Promise<Hit> {
  for (let attempt = 0; attempt < 3; attempt++) {
    const increment = await counters.updateIf(key, {
      where: { resetAt: { gt: now }, count: { lt: limit } },
      delta: { count: { inc: 1 } },
    });
    if (increment.applied) return "allowed";
    const current = await counters.getVersioned(key);
    if (current && current.value.resetAt > now) {
      if (current.value.count >= limit) return "refused";
      continue;
    }
    const fresh = { count: 1, resetAt: now + HOUR_MS };
    const written = await counters.compareAndSet(key, current?.revision ?? null, fresh);
    if (written.applied) return "new-window";
  }
  return "refused";
}
