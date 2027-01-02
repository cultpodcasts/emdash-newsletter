// Postmark email transport: one "POST /email" request per message, authorised by a server API token.
// The plugin logs an error by its `name` alone, so the name says what went wrong. Neither names nor
// messages copy text from Postmark, which can include email addresses.
import type { EmailTransport, OutgoingEmail, TransportContext } from "@cultpodcasts/emdash-newsletter";
import { postmarkWebhook } from "./events.js";

export const PACKAGE_NAME = "@cultpodcasts/emdash-newsletter-postmark";

const HOST = "api.postmarkapp.com";
/** The default transactional stream of every Postmark server, for signup email. */
const TRANSACTIONAL_STREAM = "outbound";
/** The broadcast stream a new Postmark server comes with. Postmark keeps bulk email apart. */
const BROADCAST_STREAM = "broadcast";

/** A send that did not happen, or that Postmark did not confirm. */
export class PostmarkError extends Error {
  constructor(
    name: string,
    message: string,
    /** The HTTP status, if Postmark answered. */
    readonly status?: number,
    /** Postmark's API error code, if it gave one. */
    readonly errorCode?: number,
    /** Postmark refused it for a reason that is not the recipient, so the same email may go later. */
    readonly retryable = false,
  ) {
    super(message);
    this.name = name;
    this.suppressedRecipient = errorCode === 406;
  }

  /** Postmark holds this recipient back: after a bounce, a complaint, an unsubscribe there or by hand. */
  readonly suppressedRecipient: boolean;
}

function readSettings(settings: TransportContext["settings"]) {
  const value = settings["serverToken"];
  const serverToken = typeof value === "string" ? value.trim() : "";
  // Anything else cannot go in a header, and the runtime's error about it could quote the token.
  if (!/^[\x21-\x7e]+$/.test(serverToken)) {
    throw new PostmarkError(
      "PostmarkSettingsInvalid (server API token)",
      "Postmark: check these in the plugin's settings: server API token",
    );
  }
  return { serverToken };
}

/** Where newsletters go. Never the transactional stream, which Postmark does not allow them on. */
function broadcastStream(settings: TransportContext["settings"]): string {
  const value = settings["broadcastStream"];
  const stream = (typeof value === "string" ? value.trim() : "") || BROADCAST_STREAM;
  if (!/^[A-Za-z0-9_-]+$/.test(stream) || stream === TRANSACTIONAL_STREAM) {
    throw new PostmarkError(
      "PostmarkSettingsInvalid (broadcast stream)",
      "Postmark: check these in the plugin's settings: broadcast stream ID",
    );
  }
  return stream;
}

function formatAddress({ email, name }: OutgoingEmail["from"]): string {
  const clean = name?.replace(/[\u0000-\u001f\u007f]+/g, " ").trim();
  return clean ? `"${clean.replace(/["\\]/g, "\\$&")}" <${email}>` : email;
}

function requestBody(message: OutgoingEmail, stream: string): string {
  const headers = Object.entries(message.headers ?? {}).map(([Name, Value]) => ({ Name, Value }));
  return JSON.stringify({
    From: formatAddress(message.from),
    To: message.to,
    Subject: message.subject,
    TextBody: message.text,
    HtmlBody: message.html,
    ...(headers.length ? { Headers: headers } : {}),
    ...(message.attachments?.length
      ? {
          Attachments: message.attachments.map(({ contentId, filename, contentType, content }) => ({
            Name: filename,
            Content: content,
            ContentType: contentType,
            ContentID: `cid:${contentId}`,
          })),
        }
      : {}),
    // Set on every message so the server's own defaults cannot turn tracking on: a rewritten
    // confirmation link would pass its token through a tracking server.
    TrackOpens: false,
    TrackLinks: "None",
    MessageStream: stream,
  });
}

/** Postmark's API error codes that a send can get, from its API overview (read December 2026). */
const ERRORS: Record<number, [name: string, explanation: string]> = {
  10: ["PostmarkUnauthorized", "check the server API token"],
  300: ["PostmarkSendValidation", "check that the From address is a confirmed sender signature or on a verified domain"],
  400: ["PostmarkSenderNotFound", "the From address has no sender signature or verified domain"],
  401: ["PostmarkSenderNotConfirmed", "the From address's sender signature is not confirmed"],
  406: [
    "PostmarkInactiveRecipient",
    "the recipient is suppressed after a hard bounce, a spam complaint or a manual suppression",
  ],
  412: ["PostmarkAccountPending", "until the account is approved, recipients must be on the From address's domain"],
  413: ["PostmarkAccountNotApproved", "the account is not approved to send"],
  1226: ["PostmarkStreamNotFound", "check the broadcast stream ID"],
  1235: ["PostmarkStreamNotFound", "check the broadcast stream ID"],
  1236: ["PostmarkStreamNotForSending", "check that the broadcast stream ID is a stream that sends"],
  1480: ["PostmarkIpNotAllowed", "the server's IP address is not allowed to send"],
};

/** Refusals of the token, the account, the sender or the stream, which say nothing about the recipient. */
const SET_UP_CODES = [10, 400, 401, 405, 412, 413, 1226, 1235, 1236, 1480];

function failure(status: number, code: number | undefined): PostmarkError {
  const [name, explanation] =
    (code === undefined ? undefined : ERRORS[code]) ??
    (status === 429
      ? ["PostmarkRateLimited", "sending too fast"]
      : [
          code === undefined ? `PostmarkHttp${status}` : `PostmarkError${code}`,
          "see the API error codes in Postmark's documentation",
        ]);
  const answered = code === undefined ? `${status}` : `${status} with error code ${code}`;
  const retryable = status === 401 || status === 429 || (code !== undefined && SET_UP_CODES.includes(code));
  return new PostmarkError(name, `Postmark answered ${answered}: ${explanation}`, status, code, retryable);
}

/** A Postmark transport for `createNewsletterPlugin(options, { transports: [postmarkTransport()] })`. */
export function postmarkTransport(): EmailTransport {
  return {
    id: "postmark",
    name: "Postmark",
    allowedHosts: [HOST],
    newsletters: true,
    attachments: true,
    settings: {
      serverToken: {
        type: "secret",
        label: "Server API token",
        description: "From the API Tokens tab of your Postmark server.",
      },
      broadcastStream: {
        type: "string",
        label: "Broadcast stream ID",
        description: `For newsletters. Empty means "${BROADCAST_STREAM}".`,
      },
      webhookSecret: {
        type: "secret",
        label: "Webhook password",
        description: "For bounce and complaint reports: a long random password you also give Postmark's webhooks.",
      },
    },
    checkSettings(settings) {
      readSettings(settings);
    },
    // TrackOpens and TrackLinks are off in each request (requestBody).
    privacyFacts: () => ({ tracking: "off" }),
    webhook: postmarkWebhook,
    webhookSettings: ["webhookSecret"],
    async send(message, { settings, fetch, signal }) {
      const { serverToken } = readSettings(settings);
      const body = requestBody(message, message.newsletter ? broadcastStream(settings) : TRANSACTIONAL_STREAM);

      let response: Response;
      try {
        response = await fetch(`https://${HOST}/email`, {
          method: "POST",
          headers: {
            accept: "application/json",
            "content-type": "application/json",
            "x-postmark-server-token": serverToken,
          },
          body,
          signal,
        });
      } catch (cause) {
        // Not retried: Postmark may already have accepted the message. The cause's name, never its
        // text, tells a refusal inside the site or the runtime apart from a network failure.
        const kind = cause instanceof Error && /^[A-Za-z]{1,64}$/.test(cause.name) ? ` (${cause.name})` : "";
        throw new PostmarkError(`PostmarkUnreachable${kind}`, "no answer from Postmark");
      }
      const answer = ((await response.json().catch(() => null)) ?? {}) as { ErrorCode?: unknown; MessageID?: unknown };
      // Only a number is taken from the body: its text can name the recipient.
      const code = Number.isInteger(answer.ErrorCode) ? (answer.ErrorCode as number) : undefined;
      if (!response.ok || (code !== undefined && code !== 0)) throw failure(response.status, code);
      return typeof answer.MessageID === "string" ? { messageId: answer.MessageID } : {};
    },
  };
}
