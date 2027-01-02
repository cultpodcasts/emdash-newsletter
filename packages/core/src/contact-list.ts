/**
 * The list held by an outside contact service (contact-service.ts), as the plugin uses it
 * (cultpodcasts/freedomtimes#352).
 *
 * Nothing is given to the service until someone confirms: what they signed up for travels encrypted
 * in the link. This site keeps, under a keyed hash of the address, what the limits on emails to one
 * address and the single use of a link need, and the bounces, complaints and unsubscribes it knows
 * of, which it looks at before asking the service to subscribe anyone. It keeps no address. An
 * unsubscribe made with a link names only the service's reference, so that is noted too, for as long
 * as an earlier confirmation link could still work.
 *
 * Moving a list between this site and a service is not built. While this site's own storage still
 * holds confirmed subscribers, the list is still that one: nobody is signed up, confirmed or sent a
 * newsletter, and they can still unsubscribe (plugin.ts).
 */
import type { PluginContext, StorageCollection } from "emdash";
import { builtinSubscribers } from "./builtin-subscribers.js";
import type { ContactRecipient, ContactService, ContactServiceContext } from "./contact-service.js";
import { createToken } from "./crypto.js";
import type { ResolvedOptions } from "./options.js";
import type { Audience } from "./send.js";
import { errorName } from "./signup.js";
import { unavailable, type Held, type SignupDecision, type Stored, type SubscriberProvider } from "./subscriber-provider.js";
import {
  DAY_MS,
  HOUR_MS,
  MAX_PENDING_MS,
  storeFor,
  type Consent,
  type SignupSource,
} from "./subscribers.js";
import type { Vault } from "./vault.js";

export const SIGNUP_INDEXES = ["until"];

/** A confirmation link of this kind: an encrypted signup, not the 43-character key to a stored one. */
export const LINK_PATTERN = /^c1\.[A-Za-z0-9_-]{16}\.[A-Za-z0-9_-]{22,6000}$/;
const LINK_CONTEXT = "confirm-link";
/** As for the built-in list: how soon a send that failed may be tried again. */
const RETRY_AFTER_FAILURE_MS = 60_000;
const PURGE_PAGE = 100;

/** What a link carries, encrypted. */
interface Link {
  /** The address. */
  e: string;
  /** Which request this is: one that has been used or ended no longer matches. */
  n: string;
  /** When it stops working. */
  x: number;
  /** Version of the consent wording. */
  v: string;
  /** Each newsletter, which way it was asked for, and when it last was. */
  l: [string, SignupSource, number][];
}

/** What is kept of an address that has signed up. */
interface Waiting {
  keyId: string;
  emailTimes: number[];
  asked: string[];
  sendFailed: boolean;
  unsent?: true;
  /** That of the link that now works, or null. */
  nonce: string | null;
  /** That of the last link used, so that opening it again says so. */
  used: string | null;
  usedExpiresAt: number;
  /** When the oldest request the link confirms was made. */
  since: number;
  textVersion: string;
  pending: Record<string, [source: SignupSource, at: number]>;
  expiresAt: number;
  /** When it is deleted. */
  until: number;
}

/** Newsletters ended with an unsubscribe link, by id or "_all", and when. */
interface Ended {
  ended: Record<string, number>;
  until: number;
}

const ALL = "_all";
const signupsOf = (ctx: PluginContext) => ctx.storage["signups"] as StorageCollection<Waiting>;
const endedOf = (ctx: PluginContext) => ctx.storage["signups"] as unknown as StorageCollection<Ended>;
const endedKey = (reference: string) => `ref.${reference}`;

const base64url = (text: string) => text.replaceAll("+", "-").replaceAll("/", "_").replaceAll("=", "");
const base64 = (text: string) => {
  const plain = text.replaceAll("-", "+").replaceAll("_", "/");
  return plain + "=".repeat((4 - (plain.length % 4)) % 4);
};

async function seal(vault: Vault, link: Link): Promise<string> {
  const { iv, data } = await vault.seal(JSON.stringify(link), LINK_CONTEXT);
  return `c1.${base64url(iv)}.${base64url(data)}`;
}

/** What a link carries, or null unless one of the site's keys made it. */
async function open(vaults: Vault[], token: string): Promise<Link | null> {
  if (!LINK_PATTERN.test(token)) return null;
  const [, iv, data] = token.split(".") as [string, string, string];
  for (const vault of vaults) {
    try {
      return JSON.parse(await vault.open({ iv: base64(iv), data: base64(data) }, LINK_CONTEXT)) as Link;
    } catch {
      // Another key, or altered.
    }
  }
  return null;
}

export interface ContactListContext {
  now: () => number;
  vaults?: Vault[];
  policyVersion?: () => Promise<string | undefined>;
  /** Applies what the record for restores holds of an address, before anything is done with it. */
  restore?: (address: string) => Promise<void>;
}

/** The service's settings, HTTP limited to `allowedHosts`, and a signal that gives up on it. */
export async function serviceContext(ctx: PluginContext, service: ContactService, timeoutMs: number) {
  const settings: Record<string, unknown> = {};
  for (const key of Object.keys(service.settings)) settings[key] = await ctx.settings.get(`${service.id}_${key}`);
  const signal = AbortSignal.timeout(timeoutMs);
  const fetch = async (url: string, init?: RequestInit) => {
    if (!ctx.http) throw new Error(`${service.id}: list its hosts in allowedHosts`);
    return ctx.http.fetch(url, { signal, ...init });
  };
  return { settings, fetch, signal } satisfies ContactServiceContext;
}

/** Work with the service. A failure is logged by its kind only and answered as unavailable. */
export function serviceCalls(ctx: PluginContext, service: ContactService, options: ResolvedOptions, timeoutMs: number) {
  /**
   * `adding` where someone is to be added or sent to, which needs every newsletter set up. Leaving,
   * blocking and erasing must not wait on that.
   */
  const ready = async (adding = false) => {
    const context = await serviceContext(ctx, service, timeoutMs);
    try {
      service.checkSettings(context.settings, adding ? options.newsletters.map(({ id }) => id) : undefined);
    } catch (error) {
      ctx.log.error("newsletter contact service is not set up", { error: errorName(error) });
      throw unavailable();
    }
    return context;
  };
  return {
    ready,
    async call<T>(work: (context: ContactServiceContext) => Promise<T>): Promise<T> {
      const context = await ready();
      try {
        return await work(context);
      } catch (error) {
        ctx.log.error("newsletter contact service failed", { error: errorName(error) });
        throw unavailable();
      }
    },
  };
}

export function contactList(
  ctx: PluginContext,
  service: ContactService,
  options: ResolvedOptions,
  timeoutMs: number,
  { now, vaults = [], policyVersion, restore }: ContactListContext,
): SubscriberProvider {
  const { ready, call } = serviceCalls(ctx, service, options, timeoutMs);
  /** Bounces, complaints and unsubscribes known here, and what a restore does to them. */
  const local = builtinSubscribers(storeFor(ctx), options, { now, vaults });
  const signups = signupsOf(ctx);

  const find = (address: string) => call((context) => service.find(address, context));

  /** The address's signup, looked for under every key. */
  const findSignup = async (address: string) => {
    for (const vault of vaults) {
      const id = await vault.idFor(address);
      const current = await signups.getVersioned(id);
      if (current) return { vault, id, current };
    }
    const vault = vaults[0]!;
    return { vault, id: await vault.idFor(address), current: null };
  };

  /** Ends whatever link is waiting for an address. */
  const endLinks = async (address: string) => {
    for (const vault of vaults) {
      const id = await vault.idFor(address);
      for (let attempt = 0; ; attempt++) {
        const current = await signups.getVersioned(id);
        if (!current || (current.value.nonce === null && current.value.used === null)) break;
        const ended = { ...current.value, nonce: null, used: null, pending: {} };
        if ((await signups.compareAndSet(id, current.revision, ended)).applied) break;
        if (attempt === 2) throw unavailable();
      }
    }
  };

  /** Notes an unsubscribe made with a link, which ends the links made before it. */
  const noteEnded = async (reference: string, newsletter: string | null) => {
    const ended = endedOf(ctx);
    const key = endedKey(reference);
    for (let attempt = 0; attempt < 3; attempt++) {
      const current = await ended.getVersioned(key);
      const at = now();
      const next = { ended: { ...current?.value.ended, [newsletter ?? ALL]: at }, until: at + MAX_PENDING_MS };
      if ((await ended.compareAndSet(key, current?.revision ?? null, next)).applied) return;
    }
    throw unavailable();
  };

  /** Their unsubscribe, unlike a report, is undone by confirming: as on the built-in list. */
  const clearUnsubscribe = async (address: string) => {
    const store = storeFor(ctx);
    for (const vault of vaults) {
      const id = await vault.idFor(address);
      const current = await store.getVersioned(id);
      if (current?.value.status === "unsubscribed" && !current.value.reason) {
        await store.compareAndDelete(id, current.revision);
      }
    }
  };

  const linkOf = async (token: string) => {
    if (!vaults.length) throw unavailable();
    const link = await open(vaults, token);
    if (!link || link.x <= now()) return null;
    return { link, ...(await findSignup(link.e)) };
  };

  /** Confirmed newsletters with their proof; those added at the service without any are named apart. */
  const heldAs = (address: string, newsletters: string[], consent: Record<string, Consent>): Held => {
    const subscriptions = Object.fromEntries(
      newsletters.flatMap((id) => (consent[id] ? [[id, consent[id]]] : [])),
    ) as Record<string, Consent>;
    const dates = Object.values(subscriptions).map(({ confirmedAt }) => confirmedAt);
    return {
      address,
      createdAt: dates.sort()[0] ?? "",
      subscriptions,
      pending: {},
      unproven: newsletters.filter((id) => !consent[id]),
    };
  };

  return {
    privacyFacts: { heldIn: "" },

    async signup({ email, newsletters: requested, source }) {
      if (!vaults.length) throw unavailable();
      await ready(true);
      await restore?.(email);
      const asOf = now();
      for (let attempt = 0; attempt < 3; attempt++) {
        // A bounce or complaint is for an admin to lift. The service is not asked about anyone who
        // has not confirmed, so someone already subscribed is asked to confirm like anyone else.
        if ((await local.suppression(email)).reported) return { action: "none", lastSendFailed: false };
        const { vault, id, current } = await findSignup(email);
        const record = current?.value;
        const recent = (record?.emailTimes ?? []).filter((time) => time > asOf - DAY_MS);
        const onItsWay = !!record?.unsent && recent.some((time) => time > asOf - RETRY_AFTER_FAILURE_MS);
        const failed = !!record?.sendFailed || (!!record?.unsent && !onItsWay);
        const gap = failed || onItsWay ? RETRY_AFTER_FAILURE_MS : options.resendMinutes * 60_000;
        const cooling = recent.some((time) => time > asOf - gap);
        if (
          recent.length >= options.emailsPerAddressPerDay ||
          (cooling && requested.every((newsletter) => record!.asked.includes(newsletter)))
        ) {
          return { action: "none", lastSendFailed: failed };
        }

        const waiting = !!record?.nonce && record.expiresAt > asOf && asOf < record.since + MAX_PENDING_MS - 60_000;
        const since = waiting ? record.since : asOf;
        const pending = { ...(waiting ? record.pending : {}) };
        const { version } = options.consent;
        // The same link again, unless it would now confirm more, or under other wording.
        const reuse = waiting && record.textVersion === version && requested.every((newsletter) => newsletter in pending);
        // Only what is asked for now is dated now: one carried over from before must not pass for asked
        // for again, as they may have left it since.
        for (const newsletter of requested) pending[newsletter] = [source, asOf];
        const nonce = reuse ? record.nonce! : createToken();
        const expiresAt = Math.min(asOf + options.confirmHours * HOUR_MS, since + MAX_PENDING_MS);
        const document: Waiting = {
          keyId: vault.keyId,
          emailTimes: [...recent, asOf],
          asked: cooling ? [...new Set([...record!.asked, ...requested])] : requested,
          sendFailed: false,
          unsent: true,
          nonce,
          used: record?.used ?? null,
          usedExpiresAt: record?.usedExpiresAt ?? 0,
          since,
          textVersion: version,
          pending,
          expiresAt,
          until: Math.max(expiresAt, record?.usedExpiresAt ?? 0, Math.min(asOf + DAY_MS, since + MAX_PENDING_MS)),
        };
        const token = await seal(vaults[0]!, {
          e: email,
          n: nonce,
          x: expiresAt,
          v: version,
          l: Object.entries(pending).map(([newsletter, [how, at]]) => [newsletter, how, at]),
        });
        const written = await signups.compareAndSet(id, current?.revision ?? null, document);
        if (!written.applied) continue;
        const { unsent, ...asSent } = document;
        const decision: SignupDecision = {
          action: "confirm",
          token,
          newsletters: Object.keys(pending),
          expiresAt,
          async sendFailed() {
            await signups.compareAndSet(id, written.revision, { ...asSent, sendFailed: true });
          },
          async sent() {
            await signups.compareAndSet(id, written.revision, asSent);
          },
        };
        return decision;
      }
      throw unavailable();
    },

    async confirm(token) {
      const found = await linkOf(token);
      if (!found) return "invalid-link";
      const { link, id, current } = found;
      if (current?.value.used === link.n) return "already-confirmed";
      if (current?.value.nonce !== link.n) return "invalid-link";
      await restore?.(link.e);
      // A bounce or complaint since the link was made ends it.
      if ((await local.suppression(link.e)).reported) return "invalid-link";

      const contact = await find(link.e);
      const ended = contact ? (await endedOf(ctx).get(endedKey(contact.reference)))?.ended : undefined;
      const left = link.l.filter(
        ([newsletter, , at]) =>
          options.newsletters.some((known) => known.id === newsletter) &&
          at > Math.max(ended?.[newsletter] ?? -1, ended?.[ALL] ?? -1),
      );
      if (!left.length) return "invalid-link";
      const version = await policyVersion?.();
      const confirmedAt = new Date(now()).toISOString();
      const consent: Record<string, Consent> = Object.fromEntries(
        left.map(([newsletter, source, at]) => [
          newsletter,
          // What they already have keeps the proof it has, and so its date. It is still asked for, as
          // an earlier attempt may have stopped part way.
          (contact?.newsletters.includes(newsletter) && contact.consent[newsletter]) || {
            requestedAt: new Date(at).toISOString(),
            confirmedAt,
            textVersion: link.v,
            source,
            ...(version ? { policyVersion: version } : {}),
          },
        ]),
      );
      const context = await ready(true);
      try {
        await service.activate(link.e, consent, context);
      } catch (error) {
        ctx.log.error("newsletter contact service did not subscribe them", { error: errorName(error) });
        // Only the person holding the emailed link is told, so the signup form says nothing.
        return (error as { resubscribeAtService?: unknown } | null)?.resubscribeAtService === true
          ? "resubscribe-at-service"
          : "confirm-failed";
      }
      await clearUnsubscribe(link.e);
      const { unsent, ...record } = current.value;
      await signups.compareAndSet(id, current.revision, {
        ...record,
        sendFailed: false,
        nonce: null,
        pending: {},
        used: link.n,
        usedExpiresAt: link.x,
        until: Math.max(record.until, link.x),
      });
      return "confirmed";
    },

    async isUsedToken(token) {
      const found = await linkOf(token);
      return found?.current?.value.used === found?.link.n && !!found;
    },

    async unsubscribe(reference, newsletter) {
      // First, so that an earlier confirmation link stops working even if the service is asked again.
      await noteEnded(reference, newsletter);
      return call((context) => service.unsubscribe(reference, newsletter, context));
    },

    async suppress(address, reason) {
      // Kept here first: it is looked at before the service is ever asked to subscribe them again.
      await local.suppress(address, reason);
      await endLinks(address);
      await call(async (context) => {
        if (reason !== "unsubscribe") return service.suppress(address, context);
        const contact = await service.find(address, context);
        if (contact) await service.unsubscribe(contact.reference, null, context);
      });
    },

    async suppression(address) {
      const [standing, contact] = await Promise.all([local.suppression(address), find(address)]);
      return { ...standing, unsubscribed: standing.unsubscribed || !!contact?.blocked };
    },

    lift: (address) => local.lift(address),

    async list({ limit, cursor }) {
      if (!vaults.length) throw unavailable();
      // A page is of one newsletter: a service has no list of everyone.
      const at = /^(\d+)\|(.*)$/s.exec(cursor ?? "0|");
      const index = Number(at?.[1] ?? 0);
      const inner = at?.[2] ?? "";
      const newsletter = options.newsletters[index]?.id;
      if (!newsletter) return { items: [], cursor: null };
      const page = await call((context) =>
        service.recipients(newsletter, { limit, ...(inner ? { cursor: inner } : {}) }, context),
      );
      const items = page.items.map(({ address, consent }) =>
        heldAs(address, [newsletter], consent ? { [newsletter]: consent } : {}),
      );
      const more = index + 1 < options.newsletters.length ? `${index + 1}|` : null;
      return { items, cursor: page.cursor === null ? more : `${index}|${page.cursor}` };
    },

    /** Only for what needs no more than this: see `counts` of the service for each newsletter. */
    counts: () => local.counts(),

    async held(address) {
      if (!vaults.length) throw unavailable();
      const contact = await find(address);
      return contact?.newsletters.length ? [heldAs(address, contact.newsletters, contact.consent)] : [];
    },

    async stored(address) {
      if (!vaults.length) throw unavailable();
      const found: Stored[] = [];
      const { contact, exported } = await call(async (context) => {
        const contact = await service.find(address, context);
        return { contact, exported: contact && (await service.exportData(address, context)) };
      });
      if (contact) found.push({ subscriber: contact.reference, record: { heldBy: service.name, ...exported } });
      const kept = await local.stored(address);
      for (const { subscriber, record } of kept) {
        const signup = await signups.get(subscriber);
        const { nonce, used, ...rest } = signup ?? ({} as Partial<Waiting>);
        found.push({ subscriber, record: record || signup ? { ...record, ...(signup ? { signup: rest } : {}) } : null });
      }
      return found;
    },

    async holderOf() {
      return undefined;
    },

    async keyIdOf() {
      return undefined;
    },

    reapply: (entry) => local.reapply(entry),

    async purge({ budgetMs, maxBatches = Infinity }) {
      const deadline = Date.now() + budgetMs;
      for (let batch = 0; batch < maxBatches; batch++) {
        const page = await signups.query({ where: { until: { lte: now() } }, limit: PURGE_PAGE });
        if (page.items.length) await signups.deleteMany(page.items.map(({ id }) => id));
        if (page.items.length < PURGE_PAGE || Date.now() >= deadline) break;
      }
      // Suppressions kept here, and any signup made before the service was given.
      await local.purge({ budgetMs: Math.max(0, deadline - Date.now()), maxBatches });
    },
  };
}

/** What the send, the admin's pages and an erasure need of the service beyond the list itself. */
export interface AtService {
  name: string;
  /** Throws {@link unavailable} if it is not set up to add and send to every newsletter. */
  ready(): Promise<void>;
  /** How many it has for a newsletter, and how many of those it blocks. */
  counts(newsletter: string): Promise<{ listed: number; blocked: number }>;
  /**
   * For an erasure: deletes what this site and the service hold, bar suppressions. "nothing" where it
   * held no contact; "blocked" where it cannot show that it deleted one, which is then blocked if it
   * can be found.
   */
  erase(address: string, vaults: Vault[]): Promise<"deleted" | "nothing" | "blocked">;
  /** For one run of a send. */
  audience(vaults: Vault[], restore: (address: string) => Promise<void>): Audience;
}

export function atService(
  ctx: PluginContext,
  service: ContactService,
  options: ResolvedOptions,
  timeoutMs: number,
  now: () => number,
): AtService {
  const { ready, call } = serviceCalls(ctx, service, options, timeoutMs);
  return {
    name: service.name,
    async ready() {
      await ready(true);
    },
    counts: (newsletter) => call((context) => service.counts(newsletter, context)),
    async erase(address, vaults) {
      const ids = await Promise.all(vaults.map((vault) => vault.idFor(address)));
      await signupsOf(ctx).deleteMany(ids);
      return call(async (context) => {
        // Asked first: deleting an address it does not hold succeeds too.
        const held = await service.find(address, context);
        try {
          await service.erase(address, context);
          return held ? "deleted" : "nothing";
        } catch (error) {
          if (!errorName(error).includes("DeletionNotAllowed")) throw error;
          await service.suppress(address, context);
          return "blocked";
        }
      });
    },
    audience(vaults, restore) {
      const local = builtinSubscribers(storeFor(ctx), options, { now, vaults });
      /** Those of the page just read, by reference. */
      let listed = new Map<string, ContactRecipient>();
      return {
        async page(after, limit, { approved, approvedAt }) {
          const page = await call((context) =>
            service.recipients(approved.newsletter, { limit, ...(after ? { cursor: after } : {}) }, context),
          );
          // Only who had confirmed when it was approved. One with no proof of consent is not sent to.
          const due = page.items.filter(({ consent }) => consent && consent.confirmedAt <= approvedAt);
          listed = new Map(due.map((one) => [one.reference, one]));
          return { ids: [...listed.keys()], next: page.cursor };
        },
        async recipient(reference, { approved, approvedAt }) {
          const { address } = listed.get(reference)!;
          await restore(address);
          const standing = await local.suppression(address);
          if (standing.reported || standing.unsubscribed) return null;
          // Asked now, as their lists can be behind what they hold about one person.
          const contact = await call((context) => service.find(address, context));
          const consent = contact?.consent[approved.newsletter];
          const due =
            contact?.reference === reference &&
            !contact.blocked &&
            contact.newsletters.includes(approved.newsletter) &&
            consent !== undefined &&
            consent.confirmedAt <= approvedAt;
          return due ? address : null;
        },
      };
    },
  };
}
