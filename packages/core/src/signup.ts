import { PluginRouteError, type PluginContext, type RouteContext } from "emdash";
import { createToken, sha256, TOKEN_PATTERN } from "./crypto.js";
import { alreadySubscribedMessage, confirmationMessage, type MessageBody } from "./messages.js";
import type { ResolvedOptions } from "./options.js";
import type { EmailTransport } from "./transport.js";
import { hit, type Counters } from "./rate-limit.js";
import {
  DAY_MS,
  HOUR_MS,
  MAX_PENDING_MS,
  NO_PENDING,
  NO_USED,
  purgeExpiredSignups,
  type ConsentRequest,
  type SignupSource,
  type Subscriber,
  storeFor,
  type SubscriberStore,
} from "./subscribers.js";
import { openVaults, type Vault } from "./vault.js";

export interface SignupConfig {
  options: ResolvedOptions;
  transports: EmailTransport[];
  now: () => number;
  sendTimeoutMs: number;
  purgeBudgetMs: number;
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
const PURGE_SCHEDULE = "*/15 * * * *";
/** The most a signup request spends on the backstop purge. */
const REQUEST_PURGE_BUDGET_MS = 2_000;
/** How soon a send that failed may be tried again. */
const RETRY_AFTER_FAILURE_MS = 60_000;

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

const unavailable = () => new PluginRouteError("UNAVAILABLE", "Signup is not available", 503);
const sendFailed = () => new PluginRouteError("SEND_FAILED", "The email could not be sent, try again later", 502);

/** An error's kind only: messages from transports can carry addresses and links. */
export const errorName = (error: unknown) => (error instanceof Error ? error.name : "unknown");

/** The keys, transport and sender, or an error. Nothing is stored while any is missing or refused. */
async function createMailer(ctx: RouteContext, config: SignupConfig) {
  const { transports } = config;
  let vaults: Vault[] = [];
  try {
    vaults = await openVaults();
  } catch (error) {
    ctx.log.error("EMDASH_ENCRYPTION_KEY is invalid", { error: errorName(error) });
  }
  const chosen = await ctx.settings.get<string>("transport");
  const transport = chosen ? transports.find(({ id }) => id === chosen) : transports.length === 1 ? transports[0] : undefined;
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
    ctx.log.error(`signup unavailable, missing: ${missing.join(", ")}`);
    throw unavailable();
  }
  const settings: Record<string, unknown> = {};
  for (const key of Object.keys(transport.settings ?? {})) {
    settings[key] = await ctx.settings.get(`${transport.id}_${key}`);
  }
  // Here, ahead of the rate limit and any storage, so that fixing a setting is enough to sign up.
  try {
    transport.checkSettings?.(settings);
  } catch (error) {
    ctx.log.error("signup unavailable, check the email transport's settings", { error: errorName(error) });
    throw unavailable();
  }
  const send = async (to: string, message: MessageBody) => {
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
    const from = { email: fromAddress, ...(fromName ? { name: fromName } : {}) };
    try {
      await Promise.race([transport.send({ from, to, ...message }, { settings, fetch, signal: abort.signal }), timeout]);
    } finally {
      clearTimeout(timer);
    }
  };
  return { vaults, send };
}

async function checkRateLimit(ctx: RouteContext, options: ResolvedOptions, now: number): Promise<void> {
  const counters = ctx.storage["counters"] as Counters;
  const overall = await hit(counters, "all", options.signupsPerHour, now);
  if (overall === "refused") throw new PluginRouteError("RATE_LIMITED", "Too many signups, try again later", 429);
  if (overall === "new-window") {
    // A backstop for the scheduled purge; a failure here must not fail the signup.
    try {
      const subscribers = storeFor(ctx);
      await purgeExpiredSignups(subscribers, now, { budgetMs: REQUEST_PURGE_BUDGET_MS, maxBatches: 1 });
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
  const { vaults, send } = await createMailer(ctx, config);
  if (request.website) return;
  const now = config.now();
  await checkRateLimit(ctx, options, now);
  await ensurePurgeScheduled(ctx);

  const subscribers = storeFor(ctx);
  const at = new Date(now).toISOString();
  const context = {
    site: ctx.site.name,
    privacyUrl: options.privacyUrl.startsWith("/") ? ctx.url(options.privacyUrl) : options.privacyUrl,
  };
  const names = (ids: string[]) => options.newsletters.filter((n) => ids.includes(n.id)).map((n) => n.name);

  for (let attempt = 0; attempt < 3; attempt++) {
    const { vault, id, current } = await findRecord(subscribers, vaults, email);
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
    const recent = stored.emailTimes.filter((time) => time > now - DAY_MS);
    const gap = stored.sendFailed ? RETRY_AFTER_FAILURE_MS : options.resendMinutes * 60_000;
    const cooling = recent.some((time) => time > now - gap);
    // A newsletter not mentioned yet is worth an email even this soon; otherwise it would be lost.
    if (
      recent.length >= options.emailsPerAddressPerDay ||
      (cooling && requested.every((newsletter) => stored.asked.includes(newsletter)))
    ) {
      // Never "check your email" for a message that was not sent.
      if (stored.sendFailed) throw sendFailed();
      return;
    }

    const next: Subscriber = {
      ...stored,
      updatedAt: at,
      emailTimes: [...recent, now],
      asked: cooling ? [...new Set([...stored.asked, ...requested])] : requested,
      sendFailed: false,
    };
    let message: MessageBody;
    const wanted = requested.filter((newsletter) => !stored.subscriptions[newsletter]);
    if (wanted.length === 0) {
      message = alreadySubscribedMessage({ ...context, newsletters: names(requested) });
    } else {
      // A request with under a minute left counts as over.
      const since =
        stored.pendingSince !== null && now < stored.pendingSince + MAX_PENDING_MS - 60_000 ? stored.pendingSince : now;
      // What an unexpired link would have confirmed stays in the next one.
      const live = since === stored.pendingSince && (stored.tokenExpiresAt ?? 0) > now ? stored.pending : {};
      const { version } = options.consent;
      // This email lists everything waiting and shows the current wording, so each entry records that.
      const pending: Record<string, ConsentRequest> = {};
      for (const [newsletter, earlier] of Object.entries(live)) {
        pending[newsletter] = { ...earlier, requestedAt: at, textVersion: version };
      }
      for (const newsletter of wanted) pending[newsletter] = { requestedAt: at, textVersion: version, source: request.source };
      // The same link again, unless it would now confirm more, or under other wording.
      const reuse =
        stored.token !== null &&
        wanted.every((newsletter) => newsletter in live) &&
        Object.values(live).every(({ textVersion }) => textVersion === version);
      const token = reuse ? await vault.open(stored.token!, `${id}:token`) : createToken();
      next.pending = pending;
      next.pendingSince = since;
      next.tokenHash = await sha256(token);
      next.token = await vault.seal(token, `${id}:token`);
      next.tokenExpiresAt = Math.min(now + options.confirmHours * HOUR_MS, since + MAX_PENDING_MS);
      message = confirmationMessage(
        { ...context, newsletters: names(Object.keys(pending)) },
        ctx.url(`${options.pagePath}?token=${token}`),
        options.consent.text,
        next.tokenExpiresAt - now,
      );
    }
    // Saved before sending, so that of several simultaneous requests only one sends.
    const written = await subscribers.compareAndSet(id, current?.revision ?? null, next);
    if (!written.applied) continue;

    try {
      await send(email, message);
    } catch (error) {
      // The message may still arrive, so its link and the attempt stay; only the retry comes sooner.
      await subscribers.compareAndSet(id, written.revision, { ...next, sendFailed: true });
      ctx.log.error("newsletter email failed", { error: errorName(error) });
      throw sendFailed();
    }
    return;
  }
  throw unavailable();
}

export type Confirmation = "confirmed" | "already-confirmed" | "invalid-link";

/** Whether this token has already confirmed something, and its link would not yet have expired. */
const usedBy = (record: Subscriber, tokenHash: string, now: number) =>
  record.usedTokenHash === tokenHash && (record.usedTokenExpiresAt ?? 0) > now;

/** True for a used link that can still be recognised. Changes nothing. */
export async function isUsedToken(ctx: RouteContext, config: SignupConfig, token: unknown): Promise<boolean> {
  if (typeof token !== "string" || !TOKEN_PATTERN.test(token)) return false;
  const usedTokenHash = await sha256(token);
  const [match] = (await storeFor(ctx).query({ where: { usedTokenHash }, limit: 1 })).items;
  return !!match && usedBy(match.data, usedTokenHash, config.now());
}

/** Confirms the signup a token belongs to. A token works once. */
export async function confirm(ctx: RouteContext, config: SignupConfig, token: unknown): Promise<Confirmation> {
  if (typeof token !== "string" || !TOKEN_PATTERN.test(token)) return "invalid-link";
  const subscribers = storeFor(ctx);
  const tokenHash = await sha256(token);
  const [match] = (await subscribers.query({ where: { tokenHash }, limit: 1 })).items;
  if (!match) return (await isUsedToken(ctx, config, token)) ? "already-confirmed" : "invalid-link";

  for (let attempt = 0; attempt < 3; attempt++) {
    const current = await subscribers.getVersioned(match.id);
    const now = config.now();
    if (!current) return "invalid-link";
    // Another request may have used it since the query above.
    if (usedBy(current.value, tokenHash, now)) return "already-confirmed";
    if (current.value.tokenHash !== tokenHash || (current.value.tokenExpiresAt ?? 0) <= now) return "invalid-link";
    const confirmedAt = new Date(now).toISOString();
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
}
