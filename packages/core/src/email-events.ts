/**
 * Bounce and complaint reports from the email service. The route is public, so nothing is done until
 * the transport named in the URL has authenticated the request with its own settings.
 */
import { pluginResponse, type RouteContext } from "emdash";
import { forgetAddress } from "./person.js";
import { markChange, recordAddress } from "./restore-record.js";
import { errorName, normaliseEmail, type SignupConfig } from "./signup.js";
import type { DeliveryEvent, EmailTransport } from "./transport.js";
import { openVaults } from "./vault.js";

/** An SNS message is at most 256 KB. */
export const EMAIL_EVENTS_MAX_BYTES = 256 * 1024;

const answer = (status: number) => pluginResponse({ status, headers: { "content-type": "text/plain; charset=utf-8" } });

/** The address as signup stores it, or null if it is not one that could have signed up. */
function storedForm(address: string): string | null {
  try {
    // A service may give "Name <address>".
    return normaliseEmail(/<([^<>]*)>\s*$/.exec(address)?.[1] ?? address);
  } catch {
    return null;
  }
}

async function authenticate(
  ctx: RouteContext,
  config: SignupConfig,
  transport: EmailTransport,
): Promise<DeliveryEvent[]> {
  const settings: Record<string, unknown> = {};
  for (const key of transport.webhookSettings ?? Object.keys(transport.settings ?? {})) {
    settings[key] = await ctx.settings.get(`${transport.id}_${key}`);
  }
  const signal = AbortSignal.timeout(config.sendTimeoutMs);
  const fetch = async (url: string, init?: RequestInit) => {
    if (!ctx.http) throw new Error(`${transport.id}: list its hosts in allowedHosts`);
    return ctx.http.fetch(url, { signal, ...init });
  };
  const body = new TextDecoder().decode(ctx.input as Uint8Array);
  return transport.webhook!({ headers: ctx.request.headers, body }, { settings, fetch, signal, now: config.now() });
}

/**
 * `?transport=<id>`: any transport, not only the chosen one, as reports arrive after a change of
 * transport. 200 once every address is suppressed, 403 if not authentic, and 503 if it could not be
 * handled. Whether and for how long a service then sends it again is the service's choice.
 */
export async function emailEvents(ctx: RouteContext, config: SignupConfig) {
  const id = new URL(ctx.request.url).searchParams.get("transport");
  const transport = config.transports.find((candidate) => candidate.id === id);
  if (!transport?.webhook) return answer(404);
  try {
    const events = await authenticate(ctx, config, transport);
    if (!events.length) return answer(200);
    const vaults = await openVaults();
    const subscribers = config.subscribers(ctx, { vaults });
    const done = new Set<string>();
    let unrecorded = false;
    for (const { address, type } of events) {
      const email = storedForm(address);
      if (!email) {
        ctx.log.warn("newsletter report names an unreadable address", { transport: transport.id, type });
        continue;
      }
      // A report may give one address twice, in different forms.
      if (done.has(email)) continue;
      done.add(email);
      await subscribers.suppress(email, type);
      ctx.log.info("newsletter address suppressed", { transport: transport.id, type });
      // A bounce or complaint is not them unsubscribing, so their delivery records stay.
      if (type === "unsubscribe") await forgetAddress(ctx, config.records(ctx), subscribers, email, config.now());
      // The rest are still suppressed if this one cannot be recorded.
      await recordAddress(ctx, config, vaults, email, type)
        .then(() => markChange(ctx, config))
        .catch(() => (unrecorded = true));
    }
    // So that the service sends the report again.
    return answer(unrecorded ? 503 : 200);
  } catch (error) {
    const rejected = (error as { rejected?: unknown } | null)?.rejected === true;
    // Anyone can have a request refused, so that is only a warning.
    ctx.log[rejected ? "warn" : "error"](rejected ? "newsletter report refused" : "newsletter report failed", {
      transport: transport.id,
      error: errorName(error),
    });
    return answer(rejected ? 403 : 503);
  }
}
