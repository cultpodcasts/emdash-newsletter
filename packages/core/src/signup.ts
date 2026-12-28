import { PluginRouteError, type RouteContext } from "emdash";
import { createToken, sha256, TOKEN_PATTERN } from "./crypto.js";
import { alreadySubscribedMessage, confirmationMessage, type MessageBody } from "./messages.js";
import type { ResolvedOptions } from "./options.js";
import type { EmailProvider } from "./provider.js";
import { hit, ipKey, purgeExpiredCounters, type Counters } from "./rate-limit.js";
import { DAY_MS, purgeExpiredSignups, type Subscriber, type Subscribers } from "./subscribers.js";

export interface SignupConfig {
  options: ResolvedOptions;
  providers: EmailProvider[];
  now: () => number;
}

export interface SignupRequest {
  email: unknown;
  newsletters: unknown;
  /** A field people never see; only bots fill it in. */
  website: unknown;
}

const EMAIL_PATTERN = /^[a-z0-9.!#$%&'*+/=?^_`{|}~-]{1,64}@[a-z0-9]([a-z0-9-]{0,61}[a-z0-9])?(\.[a-z0-9]([a-z0-9-]{0,61}[a-z0-9])?)+$/;

export function normaliseEmail(value: unknown): string {
  const email = typeof value === "string" ? value.trim().toLowerCase() : "";
  if (email.length > 254 || !EMAIL_PATTERN.test(email)) {
    throw new PluginRouteError("INVALID_EMAIL", "Enter a valid email address", 400);
  }
  return email;
}

function requestedNewsletters(value: unknown, { newsletters }: ResolvedOptions): string[] {
  if (value === undefined || (Array.isArray(value) && value.length === 0)) return [newsletters[0]!.id];
  const known = new Set(newsletters.map(({ id }) => id));
  if (!Array.isArray(value) || !value.every((id) => typeof id === "string" && known.has(id))) {
    throw new PluginRouteError("INVALID_NEWSLETTER", "Unknown newsletter", 400);
  }
  return [...new Set(value as string[])];
}

const unavailable = () => new PluginRouteError("UNAVAILABLE", "Signup is not available", 503);

/** The provider and sender chosen in the admin, or an error. Nothing is stored while either is missing. */
async function createSender(ctx: RouteContext, providers: EmailProvider[]) {
  const chosen = await ctx.settings.get<string>("provider");
  const provider = chosen ? providers.find(({ id }) => id === chosen) : providers.length === 1 ? providers[0] : undefined;
  const fromAddress = await ctx.settings.get<string>("fromAddress");
  const fromName = await ctx.settings.get<string>("fromName");
  // Links must use the configured address, never the request's Host header.
  if (!provider || !fromAddress || !/^https?:\/\//.test(ctx.site.url)) {
    ctx.log.error("signup unavailable: set the site URL, an email provider and a from address");
    throw unavailable();
  }
  const settings: Record<string, unknown> = {};
  for (const key of Object.keys(provider.settings ?? {})) {
    settings[key] = await ctx.settings.get(`${provider.id}_${key}`);
  }
  const fetch = async (url: string, init?: RequestInit) => {
    if (!ctx.http) throw new Error(`${provider.id}: list its hosts in allowedHosts`);
    return ctx.http.fetch(url, init);
  };
  return (to: string, message: MessageBody) =>
    provider.send(
      { from: { email: fromAddress, ...(fromName ? { name: fromName } : {}) }, to, ...message },
      { settings, fetch },
    );
}

async function checkRateLimits(ctx: RouteContext, options: ResolvedOptions, now: number): Promise<void> {
  const counters = ctx.storage["counters"] as Counters;
  const refuse = () => new PluginRouteError("RATE_LIMITED", "Too many signups, try again later", 429);
  // The IP is checked first, so one client cannot use up everyone's allowance.
  const { ip } = ctx.requestMeta;
  if (ip && (await hit(counters, await ipKey(ip), options.signupsPerIpPerHour, now)) === "refused") throw refuse();
  const overall = await hit(counters, "all", options.signupsPerHour, now);
  if (overall === "refused") throw refuse();
  if (overall === "new-window") {
    // Housekeeping once an hour; a failure here must not fail the signup.
    try {
      await purgeExpiredCounters(counters, now);
      await purgeExpiredSignups(ctx.storage["subscribers"] as Subscribers, now);
    } catch (error) {
      ctx.log.warn("newsletter cleanup failed", { error: String(error) });
    }
  }
}

/**
 * Records a signup and emails the address. Whether the address was new, waiting or already
 * subscribed, the caller gets the same answer and one email is sent, so nobody can use the form
 * to find out who is subscribed. Within the resend limits nothing changes and nothing is sent.
 */
export async function signup(ctx: RouteContext, config: SignupConfig, request: SignupRequest): Promise<void> {
  const { options } = config;
  const email = normaliseEmail(request.email);
  const requested = requestedNewsletters(request.newsletters, options);
  const send = await createSender(ctx, config.providers);
  if (request.website) return;
  const now = config.now();
  await checkRateLimits(ctx, options, now);

  const subscribers = ctx.storage["subscribers"] as Subscribers;
  const id = await sha256(email);
  const names = (ids: string[]) => options.newsletters.filter((n) => ids.includes(n.id)).map((n) => n.name);

  for (let attempt = 0; attempt < 3; attempt++) {
    const current = await subscribers.getVersioned(id);
    const stored: Subscriber = current?.value ?? {
      email,
      status: "pending",
      createdAt: new Date(now).toISOString(),
      updatedAt: "",
      subscriptions: {},
      tokenHash: null,
      tokenNewsletters: [],
      tokenExpiresAt: null,
      emailTimes: [],
    };
    const recent = stored.emailTimes.filter((time) => time > now - DAY_MS);
    if (
      recent.length >= options.emailsPerAddressPerDay ||
      recent.some((time) => time > now - options.resendMinutes * 60_000)
    ) {
      return;
    }

    const next: Subscriber = { ...stored, updatedAt: new Date(now).toISOString(), emailTimes: [...recent, now] };
    let message: MessageBody;
    const wanted = requested.filter((newsletter) => !stored.subscriptions[newsletter]);
    if (wanted.length === 0) {
      message = alreadySubscribedMessage(ctx.site.name, names(requested));
    } else {
      // A new link replaces the old one, so it also covers what the old one would have confirmed.
      const waiting = (stored.tokenExpiresAt ?? 0) > now ? stored.tokenNewsletters : [];
      const token = createToken();
      next.tokenHash = await sha256(token);
      next.tokenNewsletters = [...new Set([...waiting, ...wanted])];
      next.tokenExpiresAt = now + options.confirmHours * 60 * 60 * 1000;
      message = confirmationMessage(
        ctx.site.name,
        names(next.tokenNewsletters),
        ctx.url(`${options.pagePath}?token=${token}`),
        options.confirmHours,
      );
    }
    // Saved before sending, so that of several simultaneous requests only one sends.
    const written = await subscribers.compareAndSet(id, current?.revision ?? null, next);
    if (!written.applied) continue;

    try {
      await send(email, message);
    } catch (error) {
      // Put things back: the person can try again straight away, and an earlier link still works.
      if (current) await subscribers.compareAndSet(id, written.revision, current.value);
      else await subscribers.compareAndDelete(id, written.revision);
      ctx.log.error("newsletter email failed", { error: String(error).replaceAll(email, "[address]") });
      throw new PluginRouteError("SEND_FAILED", "The email could not be sent, try again later", 502);
    }
    return;
  }
  throw unavailable();
}

/** Confirms the signup a token belongs to. A token works once; false means it did not. */
export async function confirm(ctx: RouteContext, config: SignupConfig, token: unknown): Promise<boolean> {
  if (typeof token !== "string" || !TOKEN_PATTERN.test(token)) return false;
  const subscribers = ctx.storage["subscribers"] as Subscribers;
  const tokenHash = await sha256(token);
  const [match] = (await subscribers.query({ where: { tokenHash }, limit: 1 })).items;
  if (!match) return false;

  for (let attempt = 0; attempt < 3; attempt++) {
    const current = await subscribers.getVersioned(match.id);
    const now = config.now();
    if (!current || current.value.tokenHash !== tokenHash || (current.value.tokenExpiresAt ?? 0) <= now) return false;
    const confirmedAt = new Date(now).toISOString();
    const subscriptions = { ...current.value.subscriptions };
    for (const newsletter of current.value.tokenNewsletters) subscriptions[newsletter] ??= confirmedAt;
    const written = await subscribers.compareAndSet(match.id, current.revision, {
      ...current.value,
      status: "active",
      updatedAt: confirmedAt,
      subscriptions,
      tokenHash: null,
      tokenNewsletters: [],
      tokenExpiresAt: null,
    });
    if (written.applied) return true;
  }
  throw unavailable();
}
