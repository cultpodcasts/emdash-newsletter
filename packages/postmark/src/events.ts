// Bounce, spam complaint and subscription change webhooks. Postmark does not sign them, so each is
// authenticated by a shared password, sent as HTTP Basic authentication (any user name).
// https://postmarkapp.com/developer/webhooks/webhooks-overview
import type { DeliveryEvent, WebhookContext, WebhookRequest } from "@cultpodcasts/emdash-newsletter";

/** A report that could not be handled. With `rejected`, it was not authentic. */
export class PostmarkWebhookError extends Error {
  constructor(
    name: string,
    message: string,
    readonly rejected = false,
  ) {
    super(message);
    this.name = name;
  }
}

/** Shorter passwords are too easily guessed on a public route. */
const MIN_SECRET_LENGTH = 20;

const digest = async (value: string) =>
  new Uint8Array(await crypto.subtle.digest("SHA-256", new TextEncoder().encode(value)));

/** Compares digests in full, so the time taken says nothing about the password. */
async function matches(given: string, expected: string): Promise<boolean> {
  const [a, b] = await Promise.all([digest(given), digest(expected)]);
  return a.reduce((difference, byte, i) => difference | (byte ^ b[i]!), 0) === 0;
}

function password(headers: Headers): string {
  const encoded = /^Basic ([A-Za-z0-9+/=]+)$/i.exec(headers.get("authorization") ?? "")?.[1];
  if (!encoded) return "";
  try {
    const bytes = Uint8Array.from(atob(encoded), (character) => character.charCodeAt(0));
    const text = new TextDecoder().decode(bytes);
    return text.slice(text.indexOf(":") + 1);
  } catch {
    return "";
  }
}

const REASONS: Record<string, DeliveryEvent["type"]> = {
  HardBounce: "bounce",
  SpamComplaint: "complaint",
  ManualSuppression: "unsubscribe",
};
/** Bounce types that will not get better. */
const BOUNCES: Record<string, DeliveryEvent["type"]> = {
  HardBounce: "bounce",
  BadEmailAddress: "bounce",
  SpamComplaint: "complaint",
};

const own = (table: Record<string, DeliveryEvent["type"]>, key: unknown) =>
  typeof key === "string" && Object.hasOwn(table, key) ? table[key] : undefined;

function deliveryEvents(report: Record<string, unknown>): DeliveryEvent[] {
  const { RecordType: record } = report;
  let type: DeliveryEvent["type"] | undefined;
  let address = report["Email"];
  if (record === "Bounce") type = own(BOUNCES, report["Type"]);
  if (record === "SpamComplaint") type = "complaint";
  if (record === "SubscriptionChange" && report["SuppressSending"] === true) {
    type = own(REASONS, report["SuppressionReason"]);
    address = report["Recipient"];
  }
  return type && typeof address === "string" ? [{ address, type }] : [];
}

export async function postmarkWebhook(
  { headers, body }: WebhookRequest,
  { settings }: WebhookContext,
): Promise<DeliveryEvent[]> {
  const value = settings["webhookSecret"];
  const secret = typeof value === "string" ? value.trim() : "";
  if (secret.length < MIN_SECRET_LENGTH) {
    throw new PostmarkWebhookError(
      "PostmarkSettingsInvalid (webhook password)",
      `Postmark: set a webhook password of at least ${MIN_SECRET_LENGTH} characters in the plugin's settings`,
    );
  }
  if (!(await matches(password(headers), secret))) {
    throw new PostmarkWebhookError("PostmarkWebhookRefused", "Postmark webhook refused: wrong password", true);
  }
  let report: unknown;
  try {
    report = JSON.parse(body);
  } catch {
    throw new PostmarkWebhookError("PostmarkWebhookNotUnderstood", "Postmark webhook body is not JSON");
  }
  return deliveryEvents((report ?? {}) as Record<string, unknown>);
}
