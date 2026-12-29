import { PluginRouteError, type PluginContext, type RouteContext } from "emdash";
import { alreadySubscribedMessage, confirmationMessage, type MessageBody } from "./messages.js";
import type { ResolvedOptions } from "./options.js";
import type { EmailTransport } from "./transport.js";
import { hit, type Counters } from "./rate-limit.js";
import { unavailable, type Confirmation, type SubscriberProvider } from "./subscriber-provider.js";
import type { SignupSource } from "./subscribers.js";
import { openVaults, type Vault } from "./vault.js";

export interface SignupConfig {
  options: ResolvedOptions;
  transports: EmailTransport[];
  /** Who holds the list. `request` replaces the clock and gives the keys that signup needs. */
  subscribers: (ctx: PluginContext, request?: { now?: () => number; vaults?: Vault[] }) => SubscriberProvider;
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
    await transport.checkSettings?.(settings);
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
  const { vaults, send } = await createMailer(ctx, config);
  if (request.website) return;
  const now = config.now();
  await checkRateLimit(ctx, config, now);
  await ensurePurgeScheduled(ctx);

  const context = {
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
  const message: MessageBody =
    decision.action === "already-subscribed"
      ? alreadySubscribedMessage({ ...context, newsletters: names(requested) })
      : confirmationMessage(
          { ...context, newsletters: names(decision.newsletters) },
          ctx.url(`${options.pagePath}?token=${decision.token}`),
          options.consent.text,
          decision.expiresAt - now,
        );
  try {
    await send(email, message);
  } catch (error) {
    await decision.sendFailed();
    ctx.log.error("newsletter email failed", { error: errorName(error) });
    throw sendFailed();
  }
}

/** True for a used link that can still be recognised. Changes nothing. */
export async function isUsedToken(ctx: RouteContext, config: SignupConfig, token: unknown): Promise<boolean> {
  return typeof token === "string" && config.subscribers(ctx).isUsedToken(token);
}

/** Confirms the signup a token belongs to. A token works once. */
export async function confirm(ctx: RouteContext, config: SignupConfig, token: unknown): Promise<Confirmation> {
  return typeof token === "string" ? config.subscribers(ctx).confirm(token) : "invalid-link";
}
