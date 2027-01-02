import { PluginRouteError, type PluginContext, type RouteContext } from "emdash";
import { alreadySubscribedMessage, confirmationMessage, type MessageBody, type MessageContext } from "./messages.js";
import type { ResolvedOptions } from "./options.js";
import type { DeliveryRecords } from "./delivery-records.js";
import type { externalList } from "./external-store.js";
import type { PictureResizer } from "./pictures.js";
import type { AtService } from "./contact-list.js";
import { forgetDeliveries } from "./person.js";
import { currentPolicy } from "./privacy-policy.js";
import { recordUnsubscribe, type RestoreRecord } from "./restore-record.js";
import type { EmailTransport, OutgoingEmail } from "./transport.js";
import { hit, type Counters } from "./rate-limit.js";
import { loadSender } from "./sender.js";
import {
  unavailable,
  type Confirmation,
  type SubscriberFacts,
  type SubscriberProvider,
  type Unsubscription,
} from "./subscriber-provider.js";
import type { SignupSource, SubscriberStore } from "./subscribers.js";
import { readUnsubscribeToken, unsubscribeLinks, type UnsubscribeTarget } from "./unsubscribe.js";
import { openVaults, type Vault } from "./vault.js";

export interface SignupConfig {
  options: ResolvedOptions;
  transports: EmailTransport[];
  /** The subscriber records themselves, for the send: the site's storage, or the external database. */
  store: (ctx: PluginContext) => SubscriberStore;
  /** Set when a separate database was given: where the list is, and moving it (external-store.ts). */
  list?: (ctx: PluginContext) => ReturnType<typeof externalList>;
  /** Delivery records and queued cleanups: wherever the list is. */
  records: (ctx: PluginContext) => DeliveryRecords;
  /** Where unsubscribes and erasures are also recorded, for restores (restore-record.ts). */
  restoreRecord?: RestoreRecord;
  /** Makes the smaller copies of pictures too large together for one email (pictures.ts). */
  resizePicture?: PictureResizer;
  /** Set while a contact service holds the list; null otherwise. */
  atService?: (ctx: PluginContext) => Promise<AtService | null>;
  /** True while a contact service is given and this site's storage still holds the list. */
  notMoved?: (ctx: PluginContext) => Promise<boolean>;
  /** What the privacy text says of who holds the list. */
  subscriberFacts: (ctx: PluginContext) => Promise<SubscriberFacts>;
  /** Who holds the list. `request` replaces the clock and gives the keys that signup needs. */
  subscribers: (
    ctx: PluginContext,
    request?: { now?: () => number; vaults?: Vault[]; policyVersion?: () => Promise<string | undefined> },
  ) => SubscriberProvider;
  now: () => number;
  sendTimeoutMs: number;
  purgeBudgetMs: number;
  /** How long one run of a send starts new emails. */
  sendBudgetMs: number;
}

export interface SignupRequest {
  email: unknown;
  newsletters: unknown;
  /** A field people never see; only bots fill it in. */
  website: unknown;
  source: SignupSource;
}

export const PURGE_TASK = "purge-unconfirmed";
/** Every quarter of an hour; see PURGE_EVERY_MS. */
const PURGE_MINUTES = 15;
const PURGE_SCHEDULE = `*/${PURGE_MINUTES} * * * *`;
/** Whether the purge is due in this minute, so that other work can keep out of its way. */
export const isPurgeMinute = (now: number) => new Date(now).getUTCMinutes() % PURGE_MINUTES === 0;
/** The most a signup request spends on the backstop purge. */
const REQUEST_PURGE_BUDGET_MS = 2_000;

const EMAIL_PATTERN = /^[a-z0-9.!#$%&'*+/=?^_`{|}~-]{1,64}@[a-z0-9]([a-z0-9-]{0,61}[a-z0-9])?(\.[a-z0-9]([a-z0-9-]{0,61}[a-z0-9])?)+$/;

export function normaliseEmail(value: unknown): string {
  const email = typeof value === "string" ? value.trim().toLowerCase() : "";
  if (email.length > 254 || !EMAIL_PATTERN.test(email)) {
    throw new PluginRouteError("INVALID_EMAIL", "Enter a valid email address", 400);
  }
  return email;
}

/** Nothing is chosen for the visitor: a signup has to name what it asks for. */
function requestedNewsletters(value: unknown, { newsletters }: ResolvedOptions): string[] {
  const known = new Set(newsletters.map(({ id }) => id));
  if (!Array.isArray(value) || value.length === 0 || !value.every((id) => typeof id === "string" && known.has(id))) {
    throw new PluginRouteError("INVALID_NEWSLETTER", "Choose a newsletter", 400);
  }
  return [...new Set(value as string[])];
}

const sendFailed = () => new PluginRouteError("SEND_FAILED", "The email could not be sent, try again later", 502);

/** An error's kind only: messages from transports can carry addresses and links. */
export const errorName = (error: unknown) => (error instanceof Error ? error.name : "unknown");

/** The site's keys, or none, with the reason logged. */
async function loadVaults(ctx: PluginContext): Promise<Vault[]> {
  try {
    return await openVaults();
  } catch (error) {
    ctx.log.error("EMDASH_ENCRYPTION_KEY is invalid", { error: errorName(error) });
    return [];
  }
}

/** The transport chosen in the settings, or the only one there is. */
export async function chosenTransport(ctx: PluginContext, { transports }: SignupConfig) {
  const chosen = await ctx.settings.get<string>("transport");
  return chosen ? transports.find(({ id }) => id === chosen) : transports.length === 1 ? transports[0] : undefined;
}

/**
 * The keys, transport and sender, or what is wrong with the set-up. `problem` names settings and
 * error kinds only, never a setting's value.
 */
export async function loadMailer(ctx: PluginContext, config: SignupConfig) {
  const vaults = await loadVaults(ctx);
  const transport = await chosenTransport(ctx, config);
  const fromAddress = await ctx.settings.get<string>("fromAddress");
  const fromName = await ctx.settings.get<string>("fromName");
  // Links must use the configured address, never the request's Host header.
  if (!vaults.length || !transport || !fromAddress || !/^https?:\/\//.test(ctx.site.url)) {
    const missing = [
      !vaults.length && "EMDASH_ENCRYPTION_KEY",
      !/^https?:\/\//.test(ctx.site.url) && "site URL",
      !transport && "email transport",
      !fromAddress && "from address",
    ].filter(Boolean);
    return { ok: false as const, problem: `missing: ${missing.join(", ")}` };
  }
  const settings: Record<string, unknown> = {};
  for (const key of Object.keys(transport.settings ?? {})) {
    settings[key] = await ctx.settings.get(`${transport.id}_${key}`);
  }
  try {
    await transport.checkSettings?.(settings);
  } catch (error) {
    return { ok: false as const, problem: "check the email transport's settings", error: errorName(error) };
  }
  const from = { email: fromAddress, ...(fromName ? { name: fromName } : {}) };
  const send = async (to: string, message: Omit<OutgoingEmail, "from" | "to">) => {
    const abort = new AbortController();
    const fetch = async (url: string, init?: RequestInit) => {
      if (!ctx.http) throw new Error(`${transport.id}: list its hosts in allowedHosts`);
      return ctx.http.fetch(url, { signal: abort.signal, ...init });
    };
    let timer: ReturnType<typeof setTimeout> | undefined;
    const timeout = new Promise<never>((_, reject) => {
      timer = setTimeout(() => {
        abort.abort();
        reject(Object.assign(new Error("the transport did not answer in time"), { name: "TimeoutError" }));
      }, config.sendTimeoutMs);
    });
    const { headers = {}, ...body } = message;
    try {
      const email = { from, to, ...body, ...(Object.keys(headers).length ? { headers } : {}) };
      await Promise.race([transport.send(email, { settings, fetch, signal: abort.signal }), timeout]);
    } finally {
      clearTimeout(timer);
    }
  };
  return { ok: true as const, vaults, transport, from, send };
}

/** A signup's mailer, or an error. Nothing is stored while anything is missing or refused. */
async function createMailer(ctx: RouteContext, config: SignupConfig) {
  // Ahead of the rate limit and any storage, so that fixing a setting is enough to sign up.
  const mailer = await loadMailer(ctx, config);
  if (!mailer.ok) {
    ctx.log.error(`signup unavailable, ${mailer.problem}`, mailer.error ? { error: mailer.error } : undefined);
    throw unavailable();
  }
  if (await config.notMoved?.(ctx)) {
    ctx.log.error(
      "signup unavailable, the list is still in this site's storage or a separate database, so the contact service is not in use. See the plugin's README",
    );
    throw unavailable();
  }
  await (await config.atService?.(ctx))?.ready();
  // No consent is asked for without saying who is asking.
  const { casl, sender, missing } = await loadSender(ctx);
  if (missing.length) {
    ctx.log.error(`signup unavailable, missing: ${missing.join(", ")}`);
    throw unavailable();
  }
  return { ...mailer, sender: casl ? sender : undefined };
}

async function checkRateLimit(ctx: RouteContext, config: SignupConfig, now: number): Promise<void> {
  const counters = ctx.storage["counters"] as Counters;
  const overall = await hit(counters, "all", config.options.signupsPerHour, now);
  if (overall === "refused") throw new PluginRouteError("RATE_LIMITED", "Too many signups, try again later", 429);
  if (overall === "new-window") {
    // A backstop for the scheduled purge; a failure here must not fail the signup.
    try {
      await config.subscribers(ctx, { now: () => now }).purge({ budgetMs: REQUEST_PURGE_BUDGET_MS, maxBatches: 1 });
    } catch (error) {
      ctx.log.warn("newsletter cleanup failed", { error: errorName(error) });
    }
  }
}

/** Creates the scheduled purge the first time something is about to be stored. */
export async function ensurePurgeScheduled(ctx: PluginContext): Promise<void> {
  try {
    if (!ctx.cron || (await ctx.cron.list()).some(({ name }) => name === PURGE_TASK)) return;
    await ctx.cron.schedule(PURGE_TASK, { schedule: PURGE_SCHEDULE });
  } catch (error) {
    ctx.log.error("newsletter purge could not be scheduled", { error: errorName(error) });
  }
}

/**
 * Records a signup and emails the address. New, waiting and subscribed addresses get the same
 * answer, so the form does not say who is subscribed. Within the resend limits nothing changes
 * and nothing is sent (except that another newsletter may be asked for within the gap), and the answer is an error if the last attempt to send failed. Both depend
 * only on earlier signups, not on the subscription.
 */
export async function signup(ctx: RouteContext, config: SignupConfig, request: SignupRequest): Promise<void> {
  const { options } = config;
  const email = normaliseEmail(request.email);
  const requested = requestedNewsletters(request.newsletters, options);
  const { vaults, send, sender } = await createMailer(ctx, config);
  if (request.website) return;
  const now = config.now();
  await checkRateLimit(ctx, config, now);
  await ensurePurgeScheduled(ctx);

  const context = {
    ...(sender ? { sender } : {}),
    site: ctx.site.name,
    privacyUrl: options.privacyUrl.startsWith("/") ? ctx.url(options.privacyUrl) : options.privacyUrl,
  };
  const names = (ids: string[]) => options.newsletters.filter((n) => ids.includes(n.id)).map((n) => n.name);

  // The provider works at the same instant as the rate limit and the email.
  const decision = await config
    .subscribers(ctx, { now: () => now, vaults })
    .signup({ email, newsletters: requested, source: request.source });
  if (decision.action === "none") {
    // Never "check your email" for a message that was not sent.
    if (decision.lastSendFailed) throw sendFailed();
    return;
  }
  // The email has gone, so a failure here must not fail the signup. The attempt stays marked unsent,
  // which at worst allows the email to be sent again.
  const recordSent = async () => {
    try {
      await decision.sent();
    } catch (error) {
      ctx.log.warn("newsletter email sent but not recorded", { error: errorName(error) });
    }
  };
  try {
    if (decision.action === "already-subscribed") {
      const { message, headers } = await alreadySubscribed(
        ctx,
        config,
        vaults[0]!,
        decision.subscriber,
        { ...context, newsletters: names(requested) },
        requested,
      );
      await send(email, { ...message, headers });
    } else {
      // Not yet a subscriber to these, so there is nothing to unsubscribe from: ignoring it is enough.
      const message = confirmationMessage(
        { ...context, newsletters: names(decision.newsletters) },
        ctx.url(`${options.pagePath}?token=${decision.token}`),
        options.consent.text,
        decision.expiresAt - now,
      );
      await send(email, message);
    }
  } catch (error) {
    // The service holds this address back itself. Answered as a sent email would be, or the form
    // would show which addresses are suppressed, such as one that unsubscribed there.
    if ((error as { suppressedRecipient?: unknown } | null)?.suppressedRecipient === true) {
      ctx.log.warn("newsletter email not sent: the email service suppresses the recipient", { error: errorName(error) });
      await recordSent();
      return;
    }
    await decision.sendFailed();
    ctx.log.error("newsletter email failed", { error: errorName(error) });
    throw sendFailed();
  }
  await recordSent();
}

/** The email to someone who already has what they asked for, with the ways to stop it. */
async function alreadySubscribed(
  ctx: RouteContext,
  { options }: SignupConfig,
  vault: Vault,
  subscriber: string,
  context: MessageContext,
  requested: string[],
) {
  const site = { url: (path: string) => ctx.url(path), pagePath: options.pagePath };
  const links = (newsletter: string | null) => unsubscribeLinks(vault, site, { subscriber, newsletter });
  const each = await Promise.all(
    options.newsletters
      .filter(({ id }) => requested.includes(id))
      .map(async ({ id, name }) => ({ label: name, ...(await links(id)) })),
  );
  const all = { label: "all newsletters", ...(await links(null)) };
  return {
    message: alreadySubscribedMessage(context, [...each, all]),
    // A mail program offers one button, so only where the email is about one newsletter.
    headers: each.length === 1 ? each[0]!.headers : {},
  };
}

/** What a signed unsubscribe link stands for, or null if this site did not sign it. */
export async function unsubscribeTarget(ctx: PluginContext, token: unknown): Promise<UnsubscribeTarget | null> {
  const vaults = await loadVaults(ctx);
  if (!vaults.length) throw unavailable();
  return readUnsubscribeToken(vaults, token);
}

/**
 * Ends what a signed link names, or all of the subscriber's newsletters if `all` is set. Needs only
 * the key: no transport or other setting can stop someone unsubscribing. Their delivery records for
 * what they left are forgotten afterwards (person.ts). `chosen` is the one newsletter that was asked
 * for, or null for all of them, whatever the result was.
 */
export async function unsubscribe(
  ctx: RouteContext,
  config: SignupConfig,
  token: unknown,
  all: boolean,
): Promise<{ result: Unsubscription | "invalid-unsubscribe"; chosen: string | null }> {
  const target = await unsubscribeTarget(ctx, token);
  if (!target) return { result: "invalid-unsubscribe", chosen: null };
  const newsletter = all ? null : target.newsletter;
  const list = config.subscribers(ctx);
  const result = await list.unsubscribe(target.subscriber, newsletter);
  // With no newsletter left they have unsubscribed from everything, whichever link it was.
  const left = result === "unsubscribed-all" ? null : newsletter;
  await forgetDeliveries(ctx, config.records(ctx), [target.subscriber], left, config.now());
  // Last, so that a failure here leaves them unsubscribed. The answer is then a failure, and asking
  // again records it.
  await recordUnsubscribe(ctx, config, list, target.subscriber, newsletter);
  return { result, chosen: newsletter };
}

/** True for a used link that can still be recognised. Changes nothing. */
export async function isUsedToken(ctx: RouteContext, config: SignupConfig, token: unknown): Promise<boolean> {
  return typeof token === "string" && config.subscribers(ctx).isUsedToken(token);
}

/** Confirms the signup a token belongs to. A token works once. */
export async function confirm(ctx: RouteContext, config: SignupConfig, token: unknown): Promise<Confirmation> {
  if (typeof token !== "string") return "invalid-link";
  const policyVersion = async () => {
    try {
      return (await currentPolicy(ctx, config)).version;
    } catch (error) {
      // Consent is still recorded: losing the confirmation would be worse than losing the version.
      ctx.log.error("newsletter privacy text could not be recorded", { error: errorName(error) });
      return undefined;
    }
  };
  return config.subscribers(ctx, { policyVersion }).confirm(token);
}
