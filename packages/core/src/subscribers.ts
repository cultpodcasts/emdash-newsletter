import type { StorageCollection } from "emdash";

/**
 * One document per address, stored under the SHA-256 of the address, so one compare-and-set
 * changes everything about a subscriber and no address can be stored twice.
 */
export interface Subscriber {
  email: string;
  /** "active" once any subscription is confirmed. */
  status: "pending" | "active";
  createdAt: string;
  updatedAt: string;
  /** Confirmed subscriptions: newsletter id to the time it was confirmed. */
  subscriptions: Record<string, string>;
  /** SHA-256 of the outstanding confirmation token; the token itself is only ever in the email. */
  tokenHash: string | null;
  /** What that token confirms. */
  tokenNewsletters: string[];
  tokenExpiresAt: number | null;
  /** When emails were sent to this address in the last 24 hours, for the resend limits. */
  emailTimes: number[];
}

export const SUBSCRIBER_INDEXES = ["status", "createdAt", "tokenHash", "tokenExpiresAt"];

export type Subscribers = StorageCollection<Subscriber>;

export const DAY_MS = 24 * 60 * 60 * 1000;

/** Deletes a batch of signups that were never confirmed, so their addresses are not kept. */
export async function purgeExpiredSignups(subscribers: Subscribers, now: number): Promise<void> {
  const { items } = await subscribers.query({
    where: { status: "pending", tokenExpiresAt: { lt: now } },
    limit: 100,
  });
  for (const { id } of items) {
    const current = await subscribers.getVersioned(id);
    if (!current) continue;
    const { status, tokenExpiresAt, emailTimes } = current.value;
    // Kept while its emails still count towards the daily limit.
    if (status !== "pending" || (tokenExpiresAt ?? now) >= now || emailTimes.some((t) => t > now - DAY_MS)) continue;
    await subscribers.compareAndDelete(id, current.revision);
  }
}
