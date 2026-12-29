/** The built-in subscriber provider: the list is one document per address in a `SubscriberStore`. */
import { createToken, sha256, TOKEN_PATTERN } from "./crypto.js";
import type { ResolvedOptions } from "./options.js";
import { unavailable, type SignupDecision, type SubscriberProvider, type SuppressionReason } from "./subscriber-provider.js";
import {
  DAY_MS,
  HOUR_MS,
  MAX_PENDING_MS,
  NO_PENDING,
  NO_USED,
  purgeExpiredSignups,
  type ConsentRequest,
  type Subscriber,
  type SubscriberDocument,
  type SubscriberStore,
  type Suppression,
} from "./subscribers.js";
import type { Vault } from "./vault.js";

/** How soon a send that failed may be tried again. */
const RETRY_AFTER_FAILURE_MS = 60_000;

/** The address's document, looked for under every key so that adding a key does not duplicate it. */
async function findRecord(subscribers: SubscriberStore, vaults: Vault[], email: string) {
  for (const vault of vaults) {
    const id = await vault.idFor(email);
    const current = await subscribers.getVersioned(id);
    if (current) return { vault, id, current };
  }
  const vault = vaults[0]!;
  return { vault, id: await vault.idFor(email), current: null };
}

/** Whether this token has already confirmed something, and its link would not yet have expired. */
const usedBy = (record: SubscriberDocument, tokenHash: string, now: number) =>
  record.status !== "unsubscribed" && record.usedTokenHash === tokenHash && (record.usedTokenExpiresAt ?? 0) > now;

/**
 * Which reason counts if records under different keys give different ones. An unsubscribe comes
 * first, so that it is never lifted.
 */
const REASONS: SuppressionReason[] = ["unsubscribe", "complaint", "bounce"];
const mostSerious = (found: SuppressionReason[]) => REASONS.find((reason) => found.includes(reason)) ?? null;

export interface BuiltinContext {
  now: () => number;
  /** The site's keys, the one for new records first. Only what is given an address needs them. */
  vaults?: Vault[];
}

export function builtinSubscribers(
  subscribers: SubscriberStore,
  options: ResolvedOptions,
  { now, vaults = [] }: BuiltinContext,
): SubscriberProvider {
  const isUsedToken = async (token: string) => {
    if (!TOKEN_PATTERN.test(token)) return false;
    const usedTokenHash = await sha256(token);
    const [match] = (await subscribers.query({ where: { usedTokenHash }, limit: 1 })).items;
    return !!match && usedBy(match.data, usedTokenHash, now());
  };

  /**
   * Replaces a record with its suppression, or with `insert` makes one. False if there is none.
   * A suppression is left as it is, except that an unsubscribe takes the place of a reported one, so
   * that no one can lift it.
   */
  const suppressAt = async (id: string, suppression: Suppression, insert: boolean) => {
    for (let attempt = 0; attempt < 3; attempt++) {
      const current = await subscribers.getVersioned(id);
      if (!current && !insert) return false;
      if (current?.value.status === "unsubscribed" && (suppression.reason || !current.value.reason)) return true;
      if ((await subscribers.compareAndSet(id, current?.revision ?? null, suppression)).applied) return true;
    }
    throw unavailable();
  };

  /** The suppressions of an address, under every key. */
  const suppressionsOf = async (address: string) => {
    if (!vaults.length) throw unavailable();
    const found: { id: string; revision: string; reason: SuppressionReason }[] = [];
    for (const vault of vaults) {
      const id = await vault.idFor(address);
      const current = await subscribers.getVersioned(id);
      if (current?.value.status !== "unsubscribed") continue;
      found.push({ id, revision: current.revision, reason: current.value.reason ?? "unsubscribe" });
    }
    return found;
  };

  return {
    isUsedToken,

    async suppression(address) {
      return mostSerious((await suppressionsOf(address)).map(({ reason }) => reason));
    },

    async lift(address) {
      const lifted: SuppressionReason[] = [];
      for (let attempt = 0; attempt < 3; attempt++) {
        const found = await suppressionsOf(address);
        if (!found.length) return mostSerious(lifted);
        // The person's own, under any key: nothing is deleted.
        if (found.some(({ reason }) => reason === "unsubscribe")) return "unsubscribe";
        for (const { id, revision, reason } of found) {
          if ((await subscribers.compareAndDelete(id, revision)).applied) lifted.push(reason);
        }
      }
      throw unavailable();
    },

    async suppress(address, reason) {
      if (!vaults.length) throw unavailable();
      const suppression = (keyId: string): Suppression => ({
        status: "unsubscribed",
        keyId,
        ...(reason === "unsubscribe" ? {} : { reason }),
      });
      // Every key: instances that disagreed about the first one may each have made a record.
      let held = false;
      for (const vault of vaults) {
        held = (await suppressAt(await vault.idFor(address), suppression(vault.keyId), false)) || held;
      }
      if (!held) await suppressAt(await vaults[0]!.idFor(address), suppression(vaults[0]!.keyId), true);
    },

    async signup({ email, newsletters: requested, source }) {
      if (!vaults.length) throw unavailable();
      const asOf = now();
      const at = new Date(asOf).toISOString();
      for (let attempt = 0; attempt < 3; attempt++) {
        const { vault, id, current } = await findRecord(subscribers, vaults, email);
        // Someone who unsubscribed from everything is not emailed again.
        if (current?.value.status === "unsubscribed") return { action: "none", lastSendFailed: false };
        const stored: Subscriber = current?.value ?? {
          email: await vault.seal(email, id),
          keyId: vault.keyId,
          status: "pending",
          createdAt: at,
          updatedAt: at,
          subscriptions: {},
          ...NO_PENDING,
          ...NO_USED,
          emailTimes: [],
          asked: [],
          sendFailed: false,
        };
        const recent = stored.emailTimes.filter((time) => time > asOf - DAY_MS);
        const gap = stored.sendFailed ? RETRY_AFTER_FAILURE_MS : options.resendMinutes * 60_000;
        const cooling = recent.some((time) => time > asOf - gap);
        // A newsletter not mentioned yet is worth an email even this soon; otherwise it would be lost.
        if (
          recent.length >= options.emailsPerAddressPerDay ||
          (cooling && requested.every((newsletter) => stored.asked.includes(newsletter)))
        ) {
          return { action: "none", lastSendFailed: stored.sendFailed };
        }

        const next: Subscriber = {
          ...stored,
          updatedAt: at,
          emailTimes: [...recent, asOf],
          asked: cooling ? [...new Set([...stored.asked, ...requested])] : requested,
          sendFailed: false,
        };
        let send: { action: "already-subscribed"; subscriber: string } | { action: "confirm"; token: string; newsletters: string[]; expiresAt: number };
        const wanted = requested.filter((newsletter) => !stored.subscriptions[newsletter]);
        if (wanted.length === 0) {
          send = { action: "already-subscribed", subscriber: id };
        } else {
          // A request with under a minute left counts as over.
          const since =
            stored.pendingSince !== null && asOf < stored.pendingSince + MAX_PENDING_MS - 60_000 ? stored.pendingSince : asOf;
          // What an unexpired link would have confirmed stays in the next one.
          const live = since === stored.pendingSince && (stored.tokenExpiresAt ?? 0) > asOf ? stored.pending : {};
          const { version } = options.consent;
          // This email lists everything waiting and shows the current wording, so each entry records that.
          const pending: Record<string, ConsentRequest> = {};
          for (const [newsletter, earlier] of Object.entries(live)) {
            pending[newsletter] = { ...earlier, requestedAt: at, textVersion: version };
          }
          for (const newsletter of wanted) pending[newsletter] = { requestedAt: at, textVersion: version, source };
          // The same link again, unless it would now confirm more, or under other wording.
          const reuse =
            stored.token !== null &&
            wanted.every((newsletter) => newsletter in live) &&
            Object.values(live).every(({ textVersion }) => textVersion === version);
          const token = reuse ? await vault.open(stored.token!, `${id}:token`) : createToken();
          const expiresAt = Math.min(asOf + options.confirmHours * HOUR_MS, since + MAX_PENDING_MS);
          next.pending = pending;
          next.pendingSince = since;
          next.tokenHash = await sha256(token);
          next.token = await vault.seal(token, `${id}:token`);
          next.tokenExpiresAt = expiresAt;
          send = { action: "confirm", token, newsletters: Object.keys(pending), expiresAt };
        }
        // Saved before sending, so that of several simultaneous requests only one sends.
        const written = await subscribers.compareAndSet(id, current?.revision ?? null, next);
        if (!written.applied) continue;

        const decision: SignupDecision = {
          ...send,
          // The message may still arrive, so its link and the attempt stay; only the retry comes sooner.
          async sendFailed() {
            await subscribers.compareAndSet(id, written.revision, { ...next, sendFailed: true });
          },
        };
        return decision;
      }
      throw unavailable();
    },

    async confirm(token) {
      if (!TOKEN_PATTERN.test(token)) return "invalid-link";
      const tokenHash = await sha256(token);
      const [match] = (await subscribers.query({ where: { tokenHash }, limit: 1 })).items;
      if (!match) return (await isUsedToken(token)) ? "already-confirmed" : "invalid-link";

      for (let attempt = 0; attempt < 3; attempt++) {
        const current = await subscribers.getVersioned(match.id);
        const asOf = now();
        if (!current || current.value.status === "unsubscribed") return "invalid-link";
        // Another request may have used it since the query above.
        if (usedBy(current.value, tokenHash, asOf)) return "already-confirmed";
        if (current.value.tokenHash !== tokenHash || (current.value.tokenExpiresAt ?? 0) <= asOf) return "invalid-link";
        const confirmedAt = new Date(asOf).toISOString();
        const subscriptions = { ...current.value.subscriptions };
        for (const [newsletter, request] of Object.entries(current.value.pending)) {
          subscriptions[newsletter] = { ...request, confirmedAt };
        }
        const written = await subscribers.compareAndSet(match.id, current.revision, {
          ...current.value,
          ...NO_PENDING,
          usedTokenHash: tokenHash,
          usedTokenExpiresAt: current.value.tokenExpiresAt,
          status: "active",
          updatedAt: confirmedAt,
          subscriptions,
        });
        if (written.applied) return "confirmed";
      }
      throw unavailable();
    },

    async unsubscribe(id, newsletter) {
      for (let attempt = 0; attempt < 3; attempt++) {
        const current = await subscribers.getVersioned(id);
        const done = newsletter === null ? "unsubscribed-all" : "unsubscribed";
        // Nothing is held, so there is nothing to end.
        if (!current) return done;
        const record = current.value;
        if (record.status === "unsubscribed") {
          // Whichever link it was, they have now asked too: drop the reason, which could be lifted.
          if (!record.reason) return "unsubscribed-all";
          const own: Suppression = { status: "unsubscribed", keyId: record.keyId };
          if ((await subscribers.compareAndSet(id, current.revision, own)).applied) return "unsubscribed-all";
          continue;
        }
        let next: SubscriberDocument = { status: "unsubscribed", keyId: record.keyId };
        if (newsletter !== null) {
          const { [newsletter]: confirmed, ...subscriptions } = record.subscriptions;
          const { [newsletter]: waiting, ...pending } = record.pending;
          if (!confirmed && !waiting) return done;
          const stillWaiting = Object.keys(pending).length > 0;
          const stillSubscribed = Object.keys(subscriptions).length > 0;
          if (stillSubscribed || stillWaiting) {
            next = {
              ...record,
              ...(stillWaiting ? { pending } : NO_PENDING),
              // A used link must no longer answer "you are subscribed".
              ...NO_USED,
              subscriptions,
              status: stillSubscribed ? "active" : "pending",
              updatedAt: new Date(now()).toISOString(),
            };
          }
        }
        const written = await subscribers.compareAndSet(id, current.revision, next);
        if (written.applied) return next.status === "unsubscribed" ? "unsubscribed-all" : "unsubscribed";
      }
      throw unavailable();
    },

    async purge(limits) {
      await purgeExpiredSignups(subscribers, now(), limits);
    },
  };
}
