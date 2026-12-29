// Bounce and complaint webhooks, which Resend signs through Svix: HMAC-SHA256 over
// "<id>.<timestamp>.<body>" with the webhook's signing secret.
// https://resend.com/docs/webhooks/verify-webhooks-requests
// https://docs.svix.com/receiving/verifying-payloads/how-manual
import type { DeliveryEvent, WebhookContext, WebhookRequest } from "@cultpodcasts/emdash-newsletter";

/** A report that could not be handled. With `rejected`, it was not authentic. */
export class ResendWebhookError extends Error {
  constructor(
    name: string,
    message: string,
    readonly rejected = false,
  ) {
    super(message);
    this.name = name;
  }
}

const refused = () => new ResendWebhookError("ResendWebhookRefused", "Resend webhook refused: bad signature", true);

/** How far a signature's time may be from ours, so that an old request cannot be replayed. */
const TOLERANCE_SECONDS = 5 * 60;

const decodeBase64 = (value: string) => Uint8Array.from(atob(value), (character) => character.charCodeAt(0));

function signingKey(settings: WebhookContext["settings"]) {
  const value = settings["webhookSecret"];
  const match = /^whsec_([A-Za-z0-9+/]{32,}={0,2})$/.exec(typeof value === "string" ? value.trim() : "");
  try {
    if (match) return decodeBase64(match[1]!);
  } catch {
    // Reported below.
  }
  throw new ResendWebhookError(
    "ResendSettingsInvalid (webhook signing secret)",
    "Resend: set the webhook's signing secret in the plugin's settings",
  );
}

async function verify({ headers, body }: WebhookRequest, { settings, now }: WebhookContext): Promise<void> {
  const secret = signingKey(settings);
  const id = headers.get("svix-id");
  const timestamp = headers.get("svix-timestamp") ?? "";
  if (!id || !/^\d+$/.test(timestamp) || Math.abs(now / 1000 - Number(timestamp)) > TOLERANCE_SECONDS) {
    throw refused();
  }
  const key = await crypto.subtle.importKey("raw", secret, { name: "HMAC", hash: "SHA-256" }, false, ["verify"]);
  const signed = new TextEncoder().encode(`${id}.${timestamp}.${body}`);
  // Several, such as "v1,abc v1,def", while a secret is being changed.
  for (const signature of (headers.get("svix-signature") ?? "").split(" ")) {
    const [version, value] = signature.split(",");
    if (version !== "v1" || !value || !/^[A-Za-z0-9+/]+={0,2}$/.test(value) || value.length % 4 !== 0) continue;
    if (await crypto.subtle.verify("HMAC", key, decodeBase64(value), signed)) return;
  }
  throw refused();
}

function deliveryEvents(report: { type?: unknown; data?: { to?: unknown; bounce?: { type?: unknown } } }): DeliveryEvent[] {
  const { type, data } = report;
  const reason =
    type === "email.complained"
      ? "complaint"
      : // "suppressed": Resend did not send it, the address being on its suppression list.
        type === "email.suppressed" || (type === "email.bounced" && data?.bounce?.type === "Permanent")
        ? "bounce"
        : undefined;
  if (!reason || !Array.isArray(data?.to)) return [];
  return data.to.filter((address) => typeof address === "string").map((address) => ({ address, type: reason }));
}

export async function resendWebhook(request: WebhookRequest, context: WebhookContext): Promise<DeliveryEvent[]> {
  await verify(request, context);
  let report: unknown;
  try {
    report = JSON.parse(request.body);
  } catch {
    throw new ResendWebhookError("ResendWebhookNotUnderstood", "Resend webhook body is not JSON");
  }
  return deliveryEvents((report ?? {}) as Parameters<typeof deliveryEvents>[0]);
}
