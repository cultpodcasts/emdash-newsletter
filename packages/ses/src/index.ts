// Amazon SES email transport: one SES API v2 SendEmail request per message, signed with SigV4.
// The plugin logs an error by its `name` alone, so the name says what went wrong. Neither names nor
// messages copy text from AWS, which can include email addresses.
import type { EmailTransport, OutgoingEmail, TransportContext } from "@cultpodcasts/emdash-newsletter";
import { AwsV4Signer } from "aws4fetch";
import { snsWebhook, type Certificates } from "./events.js";

export { publicKeyOf, SnsError } from "./events.js";

export const PACKAGE_NAME = "@cultpodcasts/emdash-newsletter-ses";

/**
 * Regions with an SES API endpoint "email.<region>.amazonaws.com", from
 * https://docs.aws.amazon.com/general/latest/gr/ses.html (read December 2026).
 */
export const SES_REGIONS = [
  "af-south-1",
  "ap-east-2",
  "ap-northeast-1",
  "ap-northeast-2",
  "ap-northeast-3",
  "ap-south-1",
  "ap-south-2",
  "ap-southeast-1",
  "ap-southeast-2",
  "ap-southeast-3",
  "ap-southeast-4",
  "ap-southeast-5",
  "ap-southeast-6",
  "ap-southeast-7",
  "ca-central-1",
  "ca-west-1",
  "eu-central-1",
  "eu-central-2",
  "eu-north-1",
  "eu-south-1",
  "eu-south-2",
  "eu-west-1",
  "eu-west-2",
  "eu-west-3",
  "il-central-1",
  "me-south-1",
  "mx-central-1",
  "sa-east-1",
  "us-east-1",
  "us-east-2",
  "us-gov-east-1",
  "us-gov-west-1",
  "us-west-1",
  "us-west-2",
] as const;

const host = (region: string) => `email.${region}.amazonaws.com`;

/** A send that did not happen, or that SES did not confirm. */
export class SesError extends Error {
  constructor(
    name: string,
    message: string,
    /** The HTTP status, if SES answered. */
    readonly status?: number,
    /** SES refused it for a reason that is not the recipient, so the same email may go later. */
    readonly retryable = false,
  ) {
    super(message);
    this.name = name;
  }
}

function readSettings(settings: TransportContext["settings"]) {
  const text = (key: string) => {
    const value = settings[key];
    return typeof value === "string" ? value.trim() : "";
  };
  const region = text("region");
  const accessKeyId = text("accessKeyId");
  const secretAccessKey = text("secretAccessKey");
  const configurationSet = text("configurationSet");
  const problems = [
    !(SES_REGIONS as readonly string[]).includes(region) && "region",
    !/^\w+$/.test(accessKeyId) && "access key id",
    !secretAccessKey && "secret access key",
    configurationSet && !/^[\w-]{1,64}$/.test(configurationSet) && "configuration set",
  ].filter(Boolean);
  if (problems.length) {
    const list = problems.join(", ");
    throw new SesError(`SesSettingsInvalid (${list})`, `Amazon SES: check these in the plugin's settings: ${list}`);
  }
  return { region, accessKeyId, secretAccessKey, configurationSet };
}

/** A display name outside ASCII has to be sent as RFC 2047 encoded words. */
function formatAddress({ email, name }: OutgoingEmail["from"]): string {
  const clean = name?.replace(/[\u0000-\u001f\u007f]+/g, " ").trim();
  if (!clean) return email;
  if (/^[\x20-\x7e]*$/.test(clean)) return `"${clean.replace(/["\\]/g, "\\$&")}" <${email}>`;
  const encoder = new TextEncoder();
  const chunks = [""];
  for (const character of clean) {
    // 45 bytes are 60 base64 characters, within an encoded word's limit of 75.
    if (encoder.encode(chunks.at(-1)! + character).length > 45) chunks.push("");
    chunks[chunks.length - 1] += character;
  }
  const word = (chunk: string) => `=?UTF-8?B?${btoa(String.fromCharCode(...encoder.encode(chunk)))}?=`;
  return `${chunks.map(word).join(" ")} <${email}>`;
}

function requestBody(message: OutgoingEmail, configurationSet: string): string {
  const content = (Data: string) => ({ Data, Charset: "UTF-8" });
  const headers = Object.entries(message.headers ?? {}).map(([Name, Value]) => ({ Name, Value }));
  return JSON.stringify({
    FromEmailAddress: formatAddress(message.from),
    Destination: { ToAddresses: [message.to] },
    Content: {
      Simple: {
        Subject: content(message.subject),
        Body: { Text: content(message.text), Html: content(message.html) },
        ...(headers.length ? { Headers: headers } : {}),
        ...(message.attachments?.length
          ? {
              Attachments: message.attachments.map(({ contentId, filename, contentType, content }) => ({
                FileName: filename,
                ContentType: contentType,
                ContentId: contentId,
                ContentDisposition: "INLINE",
                ContentTransferEncoding: "BASE64",
                RawContent: content,
              })),
            }
          : {}),
      },
    },
    // A rewritten confirmation link would pass its token through a tracking server.
    ConfigurationOverrides: { Tracking: { ClickTrackingEnabled: "DISABLED", OpenTrackingEnabled: "DISABLED" } },
    ...(configurationSet ? { ConfigurationSetName: configurationSet } : {}),
  });
}

/** Turns SES's refusal into an error. AWS's text is only searched, never copied. */
async function failure(response: Response, message: OutgoingEmail): Promise<SesError> {
  const body = ((await response.json().catch(() => null)) ?? {}) as Record<string, unknown>;
  const { status } = response;
  // The type comes as "Name:url" in a header, or as "namespace#Name" in the body.
  const raw = response.headers.get("x-amzn-errortype") ?? String(body["__type"] ?? body["code"] ?? "");
  const type = raw.split(":")[0]!.split("#").pop()!;
  const code = /^[A-Za-z]{1,64}$/.test(type) ? type : `Http${status}`;
  const detail = String(body["message"] ?? body["Message"] ?? "").toLowerCase();
  const mentions = (value: string) => detail.includes(value.toLowerCase());
  // Whole addresses only: "ws@example.com" is not mentioned by "news@example.com". A "/" or a quote
  // may come before one, as in an ARN, and a full stop may end the sentence after it.
  const namesAddress = (address: string, prefix = "") => {
    const literal = `${prefix}${address}`.toLowerCase().replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
    return new RegExp(`(?<![a-z0-9.!#$%&*+=?^_\`{|}~@-])${literal}(?![a-z0-9_@-]|\\.[a-z0-9])`).test(detail);
  };
  const error = (name: string, explanation: string, retryable = false) =>
    new SesError(name, `Amazon SES answered ${status} ${code}: ${explanation}`, status, retryable);
  // Refusals of the sender, the account or the set-up, which say nothing about the recipient.
  const setUp = [
    "AccountSuspendedException",
    "SendingPausedException",
    "MailFromDomainNotVerifiedException",
    // Something the request names does not exist, such as the configuration set.
    "NotFoundException",
  ];

  if (code === "MessageRejected" && mentions("not verified")) {
    if (namesAddress(message.to)) {
      return error(
        "SesRecipientNotVerified",
        "the recipient is not verified. In the SES sandbox, verify every recipient in the chosen region, or request production access",
      );
    }
    if (namesAddress(message.from.email)) {
      return error("SesSenderNotVerified", "the From address or its domain is not verified in the chosen region", true);
    }
    return error("SesAddressNotVerified", "an address or domain is not verified in the chosen region");
  }
  if (code === "AccessDeniedException") {
    if (namesAddress(message.to, "identity/")) {
      return error(
        "SesAccessDeniedForRecipient",
        "the IAM policy does not allow sending with the recipient's verified identity, which the SES sandbox can also check",
      );
    }
    return error("SesAccessDeniedException", "the IAM policy does not allow ses:SendEmail on a resource this send uses", true);
  }
  if (mentions("daily message quota exceeded")) {
    return error("SesDailyQuotaExceeded", "the daily sending quota is used up", true);
  }
  if (mentions("maximum sending rate exceeded")) return error("SesSendRateExceeded", "sending too fast", true);
  return error(
    code.startsWith("Ses") ? code : `Ses${code}`,
    status === 403
      ? "check the access key id and secret access key, and the server's clock"
      : "see the SendEmail errors in the AWS documentation",
    status === 403 || status === 429 || setUp.includes(code),
  );
}

/** An Amazon SES transport for `createNewsletterPlugin(options, { transports: [sesTransport()] })`. */
export function sesTransport(): EmailTransport {
  const certificates: Certificates = new Map();
  return {
    id: "ses",
    name: "Amazon SES",
    newsletters: true,
    attachments: true,
    // SES to send; SNS for the certificate and to confirm the subscription for bounce reports.
    allowedHosts: [...SES_REGIONS.map(host), ...SES_REGIONS.map((region) => `sns.${region}.amazonaws.com`)],
    settings: {
      region: {
        type: "select",
        label: "Region",
        description: "The AWS region where your sending identity is verified.",
        options: SES_REGIONS.map((region) => ({ value: region, label: region })),
      },
      accessKeyId: { type: "string", label: "Access key id", description: "Of an IAM user that may only send email." },
      secretAccessKey: { type: "secret", label: "Secret access key" },
      configurationSet: { type: "string", label: "Configuration set", description: "Optional." },
      topicArn: {
        type: "string",
        label: "SNS topic ARN",
        description: "Of the topic SES publishes bounces and complaints to. Reports from any other are refused.",
      },
    },
    checkSettings(settings) {
      readSettings(settings);
    },
    // Tracking is switched off in each request (requestBody).
    privacyFacts({ region }) {
      const chosen = typeof region === "string" ? region.trim() : "";
      return {
        tracking: "off",
        ...((SES_REGIONS as readonly string[]).includes(chosen) ? { region: chosen } : {}),
      };
    },
    webhook: (request, context) => snsWebhook(request, context, SES_REGIONS, certificates),
    webhookSettings: ["topicArn"],
    async send(message, { settings, fetch, signal }) {
      const { region, accessKeyId, secretAccessKey, configurationSet } = readSettings(settings);
      const signed = await new AwsV4Signer({
        method: "POST",
        url: `https://${host(region)}/v2/email/outbound-emails`,
        headers: { "content-type": "application/json" },
        body: requestBody(message, configurationSet),
        accessKeyId,
        secretAccessKey,
        service: "ses",
        region,
      }).sign();

      let response: Response;
      try {
        response = await fetch(signed.url.toString(), {
          method: signed.method,
          headers: Object.fromEntries(signed.headers),
          body: signed.body as string,
          signal,
        });
      } catch (cause) {
        // Not retried: SES may already have accepted the message. The cause's name, never its text,
        // tells a refusal inside the site or the runtime apart from a network failure.
        const kind = cause instanceof Error && /^[A-Za-z]{1,64}$/.test(cause.name) ? ` (${cause.name})` : "";
        throw new SesError(`SesUnreachable${kind}`, `no answer from Amazon SES in ${region}`);
      }
      if (!response.ok) throw await failure(response, message);
      const sent = (await response.json().catch(() => null)) as { MessageId?: unknown } | null;
      return typeof sent?.MessageId === "string" ? { messageId: sent.MessageId } : {};
    },
  };
}
