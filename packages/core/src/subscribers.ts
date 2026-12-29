import type { PluginContext, StorageCollection } from "emdash";
type WhereClause = NonNullable<NonNullable<Parameters<SubscriberStore["query"]>[0]>["where"]>;
import type { Sealed } from "./vault.js";

/** Which way a signup arrived. */
export type SignupSource = "form" | "json";

/** A request for one newsletter that has not been confirmed yet. */
export interface ConsentRequest {
  /** When the latest email asking to confirm it was sent. */
  requestedAt: string;
  /** Version of the consent wording shown in that email. */
  textVersion: string;
  source: SignupSource;
}

/** Proof that the person agreed to one newsletter. */
export interface Consent extends ConsentRequest {
  confirmedAt: string;
}

/**
 * One document per address, stored under a keyed hash of the address, so one compare-and-set
 * changes everything about a subscriber and no address can be stored twice.
 */
export interface Subscriber {
  /** The address, encrypted with the document id as context. */
  email: Sealed;
  keyId: string;
  /** "active" once any subscription is confirmed. */
  status: "pending" | "active";
  createdAt: string;
  updatedAt: string;
  /** Confirmed subscriptions by newsletter id. */
  subscriptions: Record<string, Consent>;
  /** What the outstanding token confirms, by newsletter id. */
  pending: Record<string, ConsentRequest>;
  /** When the oldest unconfirmed request was made; it is deleted within 7 days of this. */
  pendingSince: number | null;
  /** SHA-256 of the outstanding confirmation token. */
  tokenHash: string | null;
  /** The token encrypted, so that a resend carries the same link as the earlier email. */
  token: Sealed | null;
  tokenExpiresAt: number | null;
  /**
   * SHA-256 of the last token that confirmed something, so that opening its link again says so.
   * Absent on records written before this was kept. Kept only while the link would have worked.
   * Anything that unsubscribes must clear it with {@link NO_USED}, or delete the record.
   */
  usedTokenHash?: string | null;
  usedTokenExpiresAt?: number | null;
  /** When emails were sent, or tried, in the last 24 hours, for the resend limits. */
  emailTimes: number[];
  /** Newsletters named by signups emailed within the current resend gap. */
  asked: string[];
  sendFailed: boolean;
}

/**
 * What is left of someone who unsubscribed from everything: the document id, a keyed hash of the
 * address, so that the address is not emailed again, and which key made it.
 */
export interface Suppression {
  status: "unsubscribed";
  keyId: string;
  /** Set when the email service reported it, rather than the person asking. */
  reason?: "bounce" | "complaint";
}

export type SubscriberDocument = Subscriber | Suppression;

export const SUBSCRIBER_INDEXES = ["status", "createdAt", "tokenHash", "tokenExpiresAt", "pendingSince", "usedTokenHash", "usedTokenExpiresAt"];

/**
 * The record store underneath the built-in subscriber provider: all the plugin needs from wherever subscriber
 * records are kept. A null revision in `compareAndSet` means insert if absent.
 */
export type SubscriberStore = Pick<
  StorageCollection<SubscriberDocument>,
  "getVersioned" | "compareAndSet" | "compareAndDelete" | "query"
>;

/** The store for this site: the plugin's own EmDash storage. */
export const storeFor = (ctx: PluginContext): SubscriberStore => ctx.storage["subscribers"] as StorageCollection<SubscriberDocument>;

export const HOUR_MS = 60 * 60 * 1000;
export const DAY_MS = 24 * HOUR_MS;

/** How often the scheduled purge runs. */
export const PURGE_EVERY_MS = HOUR_MS / 4;
/**
 * An unconfirmed request is due for deletion this long after it was made: 7 days, less an hour, which
 * is several purge runs.
 */
export const MAX_PENDING_MS = 7 * DAY_MS - HOUR_MS;

export const NO_PENDING = { pending: {}, pendingSince: null, tokenHash: null, token: null, tokenExpiresAt: null };
export const NO_USED = { usedTokenHash: null, usedTokenExpiresAt: null };

/**
 * Deletes signups that were never confirmed, drops unconfirmed requests from subscribers, and
 * forgets used tokens once their links would have expired.
 * Needs no key. A run stops cleanly once `budgetMs` has passed, and the next one carries on. Signups
 * past the age limit go first. `maxBatches` further bounds the work done as part of a request.
 */
export async function purgeExpiredSignups(
  subscribers: SubscriberStore,
  now: number,
  { budgetMs, maxBatches = Infinity }: { budgetMs: number; maxBatches?: number },
): Promise<void> {
  const deadline = Date.now() + budgetMs;
  const tooOld = { lte: now - MAX_PENDING_MS };
  const expired = { lte: now };
  const clauses: WhereClause[] = [{ pendingSince: tooOld }, { tokenExpiresAt: expired }, { usedTokenExpiresAt: expired }];
  for (const where of clauses) {
    let cursor: string | undefined;
    for (let batch = 0; batch < maxBatches; batch++) {
      const page = await subscribers.query({ where, limit: 100, ...(cursor ? { cursor } : {}) });
      for (const { id } of page.items) {
        await purgeOne(subscribers, id, now);
        // Checked after the work, so that every run makes progress.
        if (Date.now() >= deadline) break;
      }
      if (Date.now() >= deadline) break;
      cursor = page.hasMore ? page.cursor : undefined;
      if (!cursor) break;
    }
  }
}

async function purgeOne(subscribers: SubscriberStore, id: string, now: number): Promise<void> {
  const current = await subscribers.getVersioned(id);
  if (!current || current.value.status === "unsubscribed") return;
  const record = current.value;
  const tooOld = record.pendingSince !== null && record.pendingSince <= now - MAX_PENDING_MS;
  const expired = record.tokenExpiresAt !== null && record.tokenExpiresAt <= now;
  const forget = typeof record.usedTokenExpiresAt === "number" && record.usedTokenExpiresAt <= now;
  if (!tooOld && !expired && !forget) return;
  if (record.status === "active") {
    await subscribers.compareAndSet(id, current.revision, {
      ...record,
      ...(tooOld || expired ? NO_PENDING : {}),
      ...(forget ? NO_USED : {}),
    });
  } else if (tooOld || !record.emailTimes.some((time) => time > now - DAY_MS)) {
    // An expired signup is otherwise kept while its emails still count towards the daily limit.
    await subscribers.compareAndDelete(id, current.revision);
  }
}
