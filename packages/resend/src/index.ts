// Resend email transport: one "POST /emails" request per message, authorised by an API key.
// The plugin logs an error by its `name` alone, so the name says what went wrong. Neither names nor
// messages copy text from Resend, which can include email addresses and domains.
import type { EmailTransport, OutgoingEmail, TransportContext } from "@cultpodcasts/emdash-newsletter";
import { resendWebhook } from "./events.js";

export const PACKAGE_NAME = "@cultpodcasts/emdash-newsletter-resend";

const HOST = "api.resend.com";
/** Resend answers 403 to a request without a `User-Agent`, and not every runtime's `fetch` sends one. */
const USER_AGENT = "emdash-newsletter-resend";

/** A send that did not happen, or that Resend did not confirm. */
export class ResendError extends Error {
  constructor(
    name: string,
    message: string,
    /** The HTTP status, if Resend answered. */
    readonly status?: number,
    /** Resend's error type, such as `rate_limit_exceeded`, if it is one this transport knows. */
    readonly errorType?: string,
  ) {
    super(message);
    this.name = name;
  }
}

function readSettings(settings: TransportContext["settings"]) {
  const value = settings["apiKey"];
  const apiKey = typeof value === "string" ? value.trim() : "";
  // Anything else cannot go in a header, and the runtime's error about it could quote the key.
  if (!/^[\x21-\x7e]+$/.test(apiKey)) {
    throw new ResendError("ResendSettingsInvalid (API key)", "Resend: check these in the plugin's settings: API key");
  }
  return { apiKey };
}

function formatAddress({ email, name }: OutgoingEmail["from"]): string {
  const clean = name?.replace(/[\u0000-\u001f\u007f]+/g, " ").trim();
  return clean ? `"${clean.replace(/["\\]/g, "\\$&")}" <${email}>` : email;
}

// Open and click tracking have no per-message switch: Resend sets them on the sending domain.
function requestBody(message: OutgoingEmail): string {
  const headers = message.headers ?? {};
  return JSON.stringify({
    from: formatAddress(message.from),
    to: message.to,
    subject: message.subject,
    text: message.text,
    html: message.html,
    ...(Object.keys(headers).length ? { headers } : {}),
    ...(message.attachments?.length
      ? {
          attachments: message.attachments.map(({ contentId, filename, content }) => ({
            filename,
            content,
            content_id: contentId,
          })),
        }
      : {}),
  });
}

/** Error types a send can get, from Resend's errors reference and Node SDK (read December 2026). */
const ERRORS: Record<string, [name: string, explanation: string]> = {
  validation_error: ["ResendValidationError", "check the API key and the From address"],
  invalid_api_key: ["ResendInvalidApiKey", "check the API key"],
  missing_api_key: ["ResendMissingApiKey", "no API key reached Resend"],
  restricted_api_key: ["ResendRestrictedApiKey", "the API key is inactive or may not send this"],
  suspended_api_key: ["ResendSuspendedApiKey", "the API key is suspended"],
  invalid_permission: ["ResendInvalidPermission", "the API key may not send"],
  invalid_from_address: ["ResendInvalidFromAddress", "check the From address"],
  invalid_parameter: ["ResendInvalidParameter", "Resend rejected a field of the message"],
  missing_required_field: ["ResendMissingRequiredField", "Resend rejected a field of the message"],
  security_error: ["ResendSecurityError", "Resend refused the request"],
  rate_limit_exceeded: ["ResendRateLimited", "sending too fast"],
  daily_quota_exceeded: ["ResendDailyQuotaExceeded", "the account's daily email quota is used up"],
  monthly_quota_exceeded: ["ResendMonthlyQuotaExceeded", "the account's monthly email quota is used up"],
  application_error: ["ResendApplicationError", "Resend had an unexpected error"],
  internal_server_error: ["ResendInternalError", "Resend had an unexpected error"],
  service_unavailable: ["ResendServiceUnavailable", "Resend is temporarily unavailable"],
};

function failure(status: number, type: unknown): ResendError {
  const known = typeof type === "string" && Object.hasOwn(ERRORS, type) ? type : undefined;
  let entry = known === undefined ? undefined : ERRORS[known];
  // One type covers several causes, told apart here by status rather than by Resend's text.
  if (known === "validation_error" && status === 401) entry = ERRORS["invalid_api_key"];
  if (known === "validation_error" && status === 403) {
    entry = ["ResendSenderNotAllowed", "check that the From address is on a domain verified in Resend"];
  }
  const [name, explanation] = entry ?? [`ResendHttp${status}`, "see the errors reference in Resend's documentation"];
  const answered = known === undefined ? `${status}` : `${status} with ${known}`;
  return new ResendError(name, `Resend answered ${answered}: ${explanation}`, status, known);
}

/** A Resend transport for `createNewsletterPlugin(options, { transports: [resendTransport()] })`. */
export function resendTransport(): EmailTransport {
  return {
    id: "resend",
    name: "Resend",
    attachments: true,
    allowedHosts: [HOST],
    settings: {
      apiKey: {
        type: "secret",
        label: "API key",
        description: "From the API Keys page of Resend. Sending access is enough.",
      },
      webhookSecret: {
        type: "secret",
        label: "Webhook signing secret",
        description: "For bounce and complaint reports: the webhook's signing secret, starting whsec_.",
      },
    },
    checkSettings(settings) {
      readSettings(settings);
    },
    webhook: resendWebhook,
    webhookSettings: ["webhookSecret"],
    async send(message, { settings, fetch, signal }) {
      const { apiKey } = readSettings(settings);
      const body = requestBody(message);

      let response: Response;
      try {
        response = await fetch(`https://${HOST}/emails`, {
          method: "POST",
          headers: {
            accept: "application/json",
            authorization: `Bearer ${apiKey}`,
            "content-type": "application/json",
            "user-agent": USER_AGENT,
          },
          body,
          signal,
        });
      } catch (cause) {
        // Not retried: Resend may already have accepted the message. The cause's name, never its
        // text, tells a refusal inside the site or the runtime apart from a network failure.
        const kind = cause instanceof Error && /^[A-Za-z]{1,64}$/.test(cause.name) ? ` (${cause.name})` : "";
        throw new ResendError(`ResendUnreachable${kind}`, "no answer from Resend");
      }
      const answer = ((await response.json().catch(() => null)) ?? {}) as { id?: unknown; name?: unknown };
      // Only a known error type is taken from the body: its message can name the recipient.
      if (!response.ok) throw failure(response.status, answer.name);
      return typeof answer.id === "string" ? { messageId: answer.id } : {};
    },
  };
}
