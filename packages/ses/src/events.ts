// Bounce and complaint reports: SES publishes them to an SNS topic, which posts them to the site.
// Anyone with an AWS account can have SNS sign a message and send it here, so a message counts only
// if its signature is good and it is from the one topic named in the settings. No URL from a message
// is followed as given: the certificate's is checked first, and a subscription is confirmed with a
// URL built here. https://docs.aws.amazon.com/sns/latest/dg/sns-verify-signature-of-message.html
import type { DeliveryEvent, WebhookContext, WebhookRequest } from "@cultpodcasts/emdash-newsletter";

/** A report that could not be handled. With `rejected`, it was not authentic. */
export class SnsError extends Error {
  constructor(
    name: string,
    message: string,
    readonly rejected = false,
  ) {
    super(message);
    this.name = name;
  }
}

const refused = (name: string) => new SnsError(name, `Amazon SNS message refused: ${name}`, true);

const TOPIC_ARN = /^arn:aws(?:-us-gov)?:sns:([a-z0-9-]+):\d{12}:[A-Za-z0-9_-]{1,256}$/;

function readTopic(settings: WebhookContext["settings"], regions: readonly string[]) {
  const value = settings["topicArn"];
  const arn = typeof value === "string" ? value.trim() : "";
  const region = TOPIC_ARN.exec(arn)?.[1];
  if (!region || !regions.includes(region)) {
    throw new SnsError("SnsSettingsInvalid (topic ARN)", "Amazon SES: set the SNS topic ARN in the plugin's settings");
  }
  return { arn, host: `sns.${region}.amazonaws.com` };
}

const decodeBase64 = (value: string) => Uint8Array.from(atob(value), (character) => character.charCodeAt(0));

/** Where the DER value starting at `offset` begins and ends. */
function derValue(der: Uint8Array, offset: number) {
  let length = der[offset + 1]!;
  let start = offset + 2;
  if (length & 0x80) {
    const bytes = length & 0x7f;
    length = 0;
    for (let i = 0; i < bytes; i++) length = length * 256 + der[start++]!;
  }
  if (!(start + length <= der.length)) throw new Error("truncated certificate");
  return { tag: der[offset]!, start, end: start + length };
}

/** The `subjectPublicKeyInfo` of an X.509 certificate in PEM, which Web Crypto can import. */
export function publicKeyOf(pem: string): Uint8Array<ArrayBuffer> {
  const match = /-----BEGIN CERTIFICATE-----([A-Za-z0-9+/=\s]+)-----END CERTIFICATE-----/.exec(pem);
  if (!match) throw new Error("not a certificate");
  const der = decodeBase64(match[1]!.replace(/\s+/g, ""));
  // Certificate ::= SEQUENCE { tbsCertificate SEQUENCE { [0] version, serialNumber, signature,
  // issuer, validity, subject, subjectPublicKeyInfo, ... }, ... }
  let offset = derValue(der, derValue(der, 0).start).start;
  if (derValue(der, offset).tag === 0xa0) offset = derValue(der, offset).end;
  for (let field = 0; field < 5; field++) offset = derValue(der, offset).end;
  return der.slice(offset, derValue(der, offset).end);
}

type Message = Record<string, unknown>;

/** The fields SNS signs, in byte order of their names. */
const SIGNED: Record<string, string[]> = {
  Notification: ["Message", "MessageId", "Subject", "Timestamp", "TopicArn", "Type"],
  SubscriptionConfirmation: ["Message", "MessageId", "SubscribeURL", "Timestamp", "Token", "TopicArn", "Type"],
  UnsubscribeConfirmation: ["Message", "MessageId", "SubscribeURL", "Timestamp", "Token", "TopicArn", "Type"],
};

function parseObject(text: string): Message | null {
  try {
    const value: unknown = JSON.parse(text);
    return value && typeof value === "object" && !Array.isArray(value) ? (value as Message) : null;
  } catch {
    return null;
  }
}

/** The certificate's URL, only if it is a certificate of SNS itself in the topic's region. */
function certificateUrl(value: unknown, host: string): string {
  const url = typeof value === "string" && URL.canParse(value) ? new URL(value) : null;
  if (
    !url ||
    url.protocol !== "https:" ||
    url.host !== host ||
    url.username ||
    url.password ||
    url.search ||
    url.hash ||
    !/^\/SimpleNotificationService-[A-Za-z0-9]+\.pem$/.test(url.pathname)
  ) {
    throw refused("SnsCertificateUrlRefused");
  }
  return url.href;
}

/** Public keys by certificate URL. SNS signs with one certificate per region, under a new URL when it changes. */
export type Certificates = Map<string, Uint8Array<ArrayBuffer>>;
const CERTIFICATES_KEPT = 4;

/**
 * The certificate's public key, fetched once: a request costs a fetch only until it has been read.
 * A fetch or a certificate that fails is not remembered.
 */
async function publicKeyAt(url: string, certificates: Certificates, { fetch, signal }: WebhookContext) {
  const kept = certificates.get(url);
  if (kept) return kept;
  const response = await fetch(url, { redirect: "error", signal });
  if (!response.ok) throw new SnsError("SnsCertificateUnavailable", "the SNS certificate could not be fetched");
  const key = publicKeyOf(await response.text());
  if (certificates.size >= CERTIFICATES_KEPT) certificates.delete(certificates.keys().next().value!);
  certificates.set(url, key);
  return key;
}

async function verify(message: Message, host: string, certificates: Certificates, context: WebhookContext): Promise<void> {
  const type = String(message["Type"]);
  const hash = ({ "1": "SHA-1", "2": "SHA-256" } as Record<string, string>)[String(message["SignatureVersion"])];
  if (!Object.hasOwn(SIGNED, type) || !hash) throw refused("SnsMessageNotUnderstood");
  let signed = "";
  for (const key of SIGNED[type]!) {
    const value = message[key];
    if (key === "Subject" && value == null) continue;
    if (typeof value !== "string") throw refused("SnsMessageNotUnderstood");
    signed += `${key}\n${value}\n`;
  }
  let signature: Uint8Array<ArrayBuffer>;
  try {
    signature = decodeBase64(String(message["Signature"]));
  } catch {
    throw refused("SnsSignatureRefused");
  }
  const publicKey = await publicKeyAt(certificateUrl(message["SigningCertURL"], host), certificates, context);
  const algorithm = { name: "RSASSA-PKCS1-v1_5", hash };
  const key = await crypto.subtle.importKey("spki", publicKey, algorithm, false, ["verify"]);
  if (!(await crypto.subtle.verify(algorithm, key, signature, new TextEncoder().encode(signed)))) {
    throw refused("SnsSignatureRefused");
  }
}

/**
 * The addresses an SES report says to stop emailing: permanent bounces and complaints. Reports come
 * as `notificationType` (identity notifications) or `eventType` (event publishing).
 */
function deliveryEvents(report: Message): DeliveryEvent[] {
  const kind = report["notificationType"] ?? report["eventType"];
  const detail = (key: string) => (report[key] ?? {}) as Message;
  const addresses = (list: unknown) =>
    (Array.isArray(list) ? (list as (Message | null)[]) : [])
      .map((recipient) => recipient?.["emailAddress"])
      .filter((address): address is string => typeof address === "string");
  if (kind === "Bounce" && detail("bounce")["bounceType"] === "Permanent") {
    const bounced = addresses(detail("bounce")["bouncedRecipients"]);
    // A bounce from a forwarding address names where it forwards to, not who we wrote to. With one
    // recipient, as the plugin always sends, that is the one in mail.destination.
    const destination = detail("mail")["destination"];
    if (Array.isArray(destination) && destination.length === 1 && typeof destination[0] === "string") {
      bounced.push(destination[0]);
    }
    return bounced.map((address) => ({ address, type: "bounce" }));
  }
  // "not-spam" reports that a message was wrongly filed as spam.
  if (kind === "Complaint" && detail("complaint")["complaintFeedbackType"] !== "not-spam") {
    return addresses(detail("complaint")["complainedRecipients"]).map((address) => ({ address, type: "complaint" }));
  }
  return [];
}

export async function snsWebhook(
  { body }: WebhookRequest,
  context: WebhookContext,
  regions: readonly string[],
  certificates: Certificates,
): Promise<DeliveryEvent[]> {
  const topic = readTopic(context.settings, regions);
  const message = parseObject(body);
  if (!message || message["TopicArn"] !== topic.arn) throw refused("SnsTopicRefused");
  await verify(message, topic.host, certificates, context);

  if (message["Type"] === "SubscriptionConfirmation") {
    const query = new URLSearchParams({
      Action: "ConfirmSubscription",
      TopicArn: topic.arn,
      Token: String(message["Token"]),
    });
    const response = await context.fetch(`https://${topic.host}/?${query}`, { redirect: "error", signal: context.signal });
    if (!response.ok) throw new SnsError("SnsConfirmationFailed", "SNS did not confirm the subscription");
    return [];
  }
  if (message["Type"] !== "Notification") return [];
  // SES also posts plain text, to check that it may publish to the topic.
  return deliveryEvents(parseObject(String(message["Message"])) ?? {});
}
