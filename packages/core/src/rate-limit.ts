import type { StorageCollection } from "emdash";
import { sha256 } from "./crypto.js";

/** A fixed-window counter. */
export interface Counter {
  count: number;
  resetAt: number;
}

export const COUNTER_INDEXES = ["resetAt", "count"];

export type Counters = StorageCollection<Counter>;

export type Hit = "allowed" | "new-window" | "refused";

const HOUR_MS = 60 * 60 * 1000;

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

export async function purgeExpiredCounters(counters: Counters, now: number): Promise<void> {
  const { items } = await counters.query({ where: { resetAt: { lte: now } }, limit: 100 });
  if (items.length) await counters.deleteMany(items.map(({ id }) => id));
}

/** The counter for one client. An IPv6 client usually holds a whole /64, so that counts as one. */
export async function ipKey(ip: string): Promise<string> {
  let subject = ip.toLowerCase();
  if (subject.includes(":") && !subject.includes(".")) {
    const [head = "", tail] = subject.split("::");
    const left = head ? head.split(":") : [];
    const right = tail ? tail.split(":") : [];
    const zeros = tail === undefined ? 0 : Math.max(0, 8 - left.length - right.length);
    const groups = [...left, ...Array<string>(zeros).fill("0"), ...right];
    subject = groups.slice(0, 4).map((group) => group.replace(/^0+(?=.)/, "")).join(":");
  }
  return `ip:${await sha256(subject)}`;
}
