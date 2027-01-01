/** The built-in subscriber provider: the list is one document per address in a `SubscriberStore`. */
import { createToken, sha256, TOKEN_PATTERN } from "./crypto.js";
import type { ResolvedOptions } from "./options.js";
import { unavailable, type Held, type SignupDecision, type Stored, type SubscriberProvider, type SuppressionReason } from "./subscriber-provider.js";
import {
  DAY_MS,
  HOUR_MS,
  MAX_PENDING_MS,
  NO_PENDING,
  NO_USED,
  purgeExpiredSignups,
  type ConsentRequest,
  type Report,
  type Subscriber,
  type SubscriberDocument,
  type SubscriberStore,
  type Suppression,
} from "./subscribers.js";
import type { Vault } from "./vault.js";

/**
 * How soon a send that failed may be tried again. Also how long one not yet known to have been sent
 * is taken to be on its way, which is well beyond the time allowed for sending it.
 */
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

/** A record once its latest email is known to have gone. */
const asSent = <T extends SubscriberDocument>(record: T): T => {
  const copy = { ...record };
  delete copy.unsent;
  return copy;
};

/** Which report counts if records under different keys give different ones. */
const REPORTS: Report[] = ["complaint", "bounce"];
const mostSerious = (found: (Report | undefined)[]) => REPORTS.find((reason) => found.includes(reason)) ?? null;

/** Whether the person unsubscribed themselves, whatever else was reported. */
const optedOut = (record: Suppression) => !record.reason || record.optedOut === true;

/** A suppression with no signup waiting: all that is kept. */
const bare = (keyId: string, reason: Report | undefined, own: boolean): Suppression => ({
  status: "unsubscribed",
  keyId,
  ...(reason ? { reason } : {}),
  ...(reason && own ? { optedOut: true } : {}),
});

/** The signup waiting on a suppression, as a record not yet confirmed. */
const waitingOn = (record: Suppression) =>
  ({ ...record, status: "pending", subscriptions: {}, ...NO_USED }) as unknown as Subscriber;

export interface BuiltinContext {
  now: () => number;
  /** The site's keys, the one for new records first. Only what reads or is given an address needs them. */
  vaults?: Vault[];
  /**
   * The version of the privacy text that applies, recorded with what is confirmed. Asked for only
   * once a token matches a record, so that a made-up one costs no more than the lookup.
   */
  policyVersion?: () => Promise<string | undefined>;
}

export function builtinSubscribers(
  subscribers: SubscriberStore,
  options: ResolvedOptions,
  { now, vaults = [], policyVersion }: BuiltinContext,
): SubscriberProvider {
  const isUsedToken = async (token: string) => {
    if (!TOKEN_PATTERN.test(token)) return false;
    const usedTokenHash = await sha256(token);
    const [match] = (await subscribers.query({ where: { usedTokenHash }, limit: 1 })).items;
    return !!match && usedBy(match.data, usedTokenHash, now());
  };

  /**
   * Replaces a record with its suppression, or with `insert` makes one. False if there is none.
   * `report` is null for the person's own unsubscribe. A suppression keeps the first report and any
   * unsubscribe already recorded, and loses any signup waiting on it, whose link stops working.
   */
  const suppressAt = async (id: string, keyId: string, report: Report | null, insert: boolean) => {
    for (let attempt = 0; attempt < 3; attempt++) {
      const current = await subscribers.getVersioned(id);
      if (!current && !insert) return false;
      const held = current?.value.status === "unsubscribed" ? current.value : null;
      const reason = held?.reason ?? report ?? undefined;
      const own = report === null || (!!held && optedOut(held));
      if (held && held.email === undefined && held.reason === reason && optedOut(held) === own) return true;
      if ((await subscribers.compareAndSet(id, current?.revision ?? null, bare(keyId, reason, own))).applied) return true;
    }
    throw unavailable();
  };

  /** The suppressions of an address, under every key. */
  const suppressionsOf = async (address: string) => {
    if (!vaults.length) throw unavailable();
    const found: { id: string; revision: string; record: Suppression }[] = [];
    for (const vault of vaults) {
      const id = await vault.idFor(address);
      const current = await subscribers.getVersioned(id);
      if (current?.value.status !== "unsubscribed") continue;
      found.push({ id, revision: current.revision, record: current.value });
    }
    return found;
  };

  const heldIn = (record: SubscriberDocument, address: string | null): Held => ({
    address,
    createdAt: record.createdAt!,
    subscriptions: record.status === "unsubscribed" ? {} : record.subscriptions,
    pending: record.pending ?? {},
  });

  /** The address of a record, or null if none of the configured keys can read it. */
  const addressOf = async (id: string, record: Subscriber) => {
    try {
      return (await vaults.find(({ keyId }) => keyId === record.keyId)?.open(record.email, id)) ?? null;
    } catch {
      return null;
    }
  };

  /** Of one subscriber's newsletters, which were asked for or confirmed no later than `at`. */
  const heldBefore = ({ subscriptions, pending }: Subscriber, at: string) => {
    const ids = [...new Set([...Object.keys(subscriptions), ...Object.keys(pending)])];
    const older = ids.filter((id) => (subscriptions[id]?.confirmedAt ?? pending[id]!.requestedAt) <= at);
    return { older, all: older.length === ids.length };
  };

  const provider: SubscriberProvider = {
    privacyFacts: { heldIn: "We keep the mailing list ourselves, in this website's own database." },

    isUsedToken,

    async list({ limit, cursor }) {
      if (!vaults.length) throw unavailable();
      // By status, so that no suppression is read, even one holding the address of a waiting signup.
      const found = await subscribers.query({
        where: { status: { in: ["active", "pending"] } },
        orderBy: { createdAt: "desc" },
        limit,
        ...(cursor ? { cursor } : {}),
      });
      const items = await Promise.all(
        found.items.map(async ({ id, data }) => heldIn(data, await addressOf(id, data as Subscriber))),
      );
      return { items, cursor: (found.hasMore && found.cursor) || null };
    },

    async counts() {
      const [confirmed, unconfirmed, notEmailed] = await Promise.all(
        ["active", "pending", "unsubscribed"].map((status) => subscribers.count({ status })),
      );
      return { confirmed: confirmed!, unconfirmed: unconfirmed!, notEmailed: notEmailed! };
    },

    async held(address) {
      if (!vaults.length) throw unavailable();
      const found: Held[] = [];
      for (const vault of vaults) {
        const current = await subscribers.getVersioned(await vault.idFor(address));
        // Without an address there is only the hash of one, and nothing about them.
        if (current?.value.email) found.push(heldIn(current.value, address));
      }
      return found;
    },

    async stored(address) {
      if (!vaults.length) throw unavailable();
      const found: Stored[] = [];
      for (const vault of vaults) {
        const id = await vault.idFor(address);
        const current = await subscribers.getVersioned(id);
        let record: Stored["record"] = null;
        if (current) {
          // The address is the one asked for; the token and its hashes would work as the link.
          const { email, token, tokenHash, usedTokenHash, ...rest } = current.value as Partial<Subscriber>;
          record = rest;
        }
        found.push({ subscriber: id, record });
      }
      return found;
    },

    async suppression(address) {
      const records = (await suppressionsOf(address)).map(({ record }) => record);
      return { unsubscribed: records.some(optedOut), reported: mostSerious(records.map(({ reason }) => reason)) };
    },

    async lift(address) {
      const lifted: Report[] = [];
      for (let attempt = 0; attempt < 3; attempt++) {
        const found = (await suppressionsOf(address)).filter(({ record }) => record.reason);
        if (!found.length) return mostSerious(lifted);
        for (const { id, revision, record } of found) {
          // Their own unsubscribe stays; a report alone leaves nothing to keep.
          const written = optedOut(record)
            ? await subscribers.compareAndSet(id, revision, bare(record.keyId, undefined, true))
            : await subscribers.compareAndDelete(id, revision);
          if (written.applied) lifted.push(record.reason!);
        }
      }
      throw unavailable();
    },

    async suppress(address, reason) {
      if (!vaults.length) throw unavailable();
      const report = reason === "unsubscribe" ? null : reason;
      // Every key: instances that disagreed about the first one may each have made a record.
      let held = false;
      for (const vault of vaults) {
        held = (await suppressAt(await vault.idFor(address), vault.keyId, report, false)) || held;
      }
      if (!held) await suppressAt(await vaults[0]!.idFor(address), vaults[0]!.keyId, report, true);
    },

    async signup({ email, newsletters: requested, source }) {
      if (!vaults.length) throw unavailable();
      const asOf = now();
      const at = new Date(asOf).toISOString();
      for (let attempt = 0; attempt < 3; attempt++) {
        const { vault, id, current } = await findRecord(subscribers, vaults, email);
        const record = current?.value;
        // Someone who unsubscribed may sign up again, and stays unsubscribed until they confirm. A
        // bounce or complaint, under any key, is for an admin to lift.
        const suppressed = record?.status === "unsubscribed";
        if (suppressed && (await suppressionsOf(email)).some((found) => found.record.reason)) {
          return { action: "none", lastSendFailed: false };
        }
        const held = record?.status === "unsubscribed" ? (record.email ? waitingOn(record) : undefined) : record;
        const stored: Subscriber = held ?? {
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
        // Still marked unsent: on its way to another request, or lost, such as when this record was
        // written after that request had given up on the database. After a while, treated as failed.
        const onItsWay = !!stored.unsent && recent.some((time) => time > asOf - RETRY_AFTER_FAILURE_MS);
        const failed = stored.sendFailed || (!!stored.unsent && !onItsWay);
        const gap = failed || onItsWay ? RETRY_AFTER_FAILURE_MS : options.resendMinutes * 60_000;
        const cooling = recent.some((time) => time > asOf - gap);
        // A newsletter not mentioned yet is worth an email even this soon; otherwise it would be lost.
        if (
          recent.length >= options.emailsPerAddressPerDay ||
          (cooling && requested.every((newsletter) => stored.asked.includes(newsletter)))
        ) {
          return { action: "none", lastSendFailed: failed };
        }

        const next: Subscriber = {
          ...stored,
          updatedAt: at,
          emailTimes: [...recent, asOf],
          asked: cooling ? [...new Set([...stored.asked, ...requested])] : requested,
          sendFailed: false,
          unsent: true,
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
        // Until it is confirmed, a signup after unsubscribing is held on the suppression itself.
        let document: SubscriberDocument = next;
        if (suppressed) {
          const { subscriptions, usedTokenHash, usedTokenExpiresAt, ...waiting } = next;
          document = { ...waiting, status: "unsubscribed" };
        }
        // Saved before sending, so that of several simultaneous requests only one sends.
        const written = await subscribers.compareAndSet(id, current?.revision ?? null, document);
        if (!written.applied) continue;

        const decision: SignupDecision = {
          ...send,
          // The message may still arrive, so its link and the attempt stay; only the retry comes sooner.
          async sendFailed() {
            await subscribers.compareAndSet(id, written.revision, { ...asSent(document), sendFailed: true });
          },
          // A record changed since is left alone: whatever changed it has its own say.
          async sent() {
            await subscribers.compareAndSet(id, written.revision, asSent(document));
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

      const version = await policyVersion?.();
      for (let attempt = 0; attempt < 3; attempt++) {
        const current = await subscribers.getVersioned(match.id);
        const asOf = now();
        if (!current) return "invalid-link";
        // Another request may have used it since the query above.
        if (usedBy(current.value, tokenHash, asOf)) return "already-confirmed";
        // A suppression written since the link was made has no token, so the link does nothing.
        if (current.value.tokenHash !== tokenHash || (current.value.tokenExpiresAt ?? 0) <= asOf) return "invalid-link";
        // Confirming is what ends an unsubscribe: nothing before this has.
        const record = current.value.status === "unsubscribed" ? waitingOn(current.value) : current.value;
        const confirmedAt = new Date(asOf).toISOString();
        const subscriptions = { ...record.subscriptions };
        for (const [newsletter, request] of Object.entries(record.pending)) {
          subscriptions[newsletter] = { ...request, confirmedAt, ...(version ? { policyVersion: version } : {}) };
        }
        const written = await subscribers.compareAndSet(match.id, current.revision, {
          // The link was opened, so its email arrived.
          ...asSent(record),
          ...NO_PENDING,
          usedTokenHash: tokenHash,
          usedTokenExpiresAt: record.tokenExpiresAt,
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
          // Whichever link it was, they have now asked too: record that, and end any waiting signup.
          if (record.email === undefined && optedOut(record)) return "unsubscribed-all";
          const own = bare(record.keyId, record.reason, true);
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

    async holderOf(token) {
      if (!TOKEN_PATTERN.test(token)) return undefined;
      return (await subscribers.query({ where: { tokenHash: await sha256(token) }, limit: 1 })).items[0]?.id;
    },

    async keyIdOf(id) {
      return (await subscribers.getVersioned(id))?.value.keyId;
    },

    async reapply({ subscriber: id, keyId, kind, newsletter, at }) {
      const current = await subscribers.getVersioned(id);
      const record = current?.value;
      // Someone who asked for a signup after unsubscribing or being erased keeps it.
      const askedSince = (pending: Record<string, ConsentRequest> = {}) =>
        Object.values(pending).some(({ requestedAt }) => requestedAt > at);
      if (kind === "bounce" || kind === "complaint") {
        // A signup or confirmation since can only be after an admin lifted it.
        const confirmed = record && record.status !== "unsubscribed" ? Object.values(record.subscriptions) : [];
        if (askedSince(record?.pending) || confirmed.some(({ confirmedAt }) => confirmedAt > at)) return false;
        // Without its key there is no record to make.
        if (!record && !keyId) return false;
        if (record?.status === "unsubscribed" && record.reason && record.email === undefined) return false;
        await suppressAt(id, record?.keyId ?? keyId, kind, true);
        return true;
      }
      if (!record) {
        // Not to be emailed, as it was left. An erasure of someone not held records nothing.
        if (kind !== "unsubscribe" || newsletter !== null || !keyId) return false;
        return (await subscribers.compareAndSet(id, null, bare(keyId, undefined, true))).applied;
      }
      if (record.status === "unsubscribed") {
        if (newsletter !== null || record.email === undefined || askedSince(record.pending)) return false;
        await provider.unsubscribe(id, null);
        return true;
      }
      const { older, all } = heldBefore(record, at);
      if (newsletter !== null) {
        if (!older.includes(newsletter)) return false;
        await provider.unsubscribe(id, newsletter);
        return true;
      }
      if (all) {
        await provider.unsubscribe(id, null);
        return true;
      }
      for (const held of older) await provider.unsubscribe(id, held);
      return older.length > 0;
    },
  };
  return provider;
}
