import type { SettingField } from "emdash";

/** A picture that the HTML shows as `cid:` and its content id. */
export interface EmailAttachment {
  contentId: string;
  filename: string;
  contentType: string;
  /** Base64. */
  content: string;
}

/** One message to one recipient: a signup email, or a test send of a newsletter. */
export interface OutgoingEmail {
  from: { email: string; name?: string };
  to: string;
  subject: string;
  text: string;
  html: string;
  /**
   * Extra message headers, which a transport must pass on. The plugin sets the `List-Unsubscribe`
   * headers on email to a subscriber.
   */
  headers?: Record<string, string>;
  /** Attached inline. Only given to a transport that declares `attachments`. */
  attachments?: EmailAttachment[];
  /**
   * True for a newsletter (bulk mail), which a service may require to be sent apart from signup
   * email. Absent on signup email.
   */
  newsletter?: boolean;
}

export interface SendResult {
  /** The delivery service's id for the message. The plugin does not use it yet. */
  messageId?: string;
}

/** What a transport knows about itself that a privacy policy can state. Only checked facts. */
export interface TransportPrivacyFacts {
  /** The service's region that email is sent through, if the settings choose one. */
  region?: string;
  /** "off" if `send` switches open and click tracking off for every message. */
  tracking?: "off";
}

export interface TransportContext {
  /** This transport's values from the plugin's admin settings, keyed as in `settings`; secrets are decrypted. */
  settings: Record<string, unknown>;
  /** HTTP limited to the `allowedHosts` of all the transports passed to the plugin. */
  fetch: (url: string, init?: RequestInit) => Promise<Response>;
  /** Aborted when the plugin gives up waiting. `fetch` already uses it. */
  signal: AbortSignal;
}

/** Why a service says to stop emailing an address. */
export interface DeliveryEvent {
  address: string;
  /** "bounce" is a permanent failure only; "unsubscribe" is one made at the service. */
  type: "bounce" | "complaint" | "unsubscribe";
}

/** A request from the service to the plugin's public `email-events` route. Nothing in it is trusted yet. */
export interface WebhookRequest {
  headers: Headers;
  /** Exactly as received, for signatures made over it. */
  body: string;
}

export interface WebhookContext extends TransportContext {
  /** The time, for refusing old signed requests. */
  now: number;
}

/** A delivery service. A transport is passed to `createNewsletterPlugin`. */
export interface EmailTransport {
  /** Lower-case letters, digits and hyphens. Saved in the settings, so never change it. */
  id: string;
  /** Shown in the admin's transport list. */
  name: string;
  /** Hosts the transport calls, such as "api.example.com" or "*.example.com". */
  allowedHosts?: string[];
  /**
   * True if newsletters may be sent through this transport: the service allows it, and `send` sends a
   * message marked `newsletter` as the service requires. Without it the plugin sends signup email only.
   */
  newsletters?: boolean;
  /**
   * True if `send` attaches a message's `attachments` inline, each under its content id. Without it,
   * a newsletter with pictures cannot be sent through this transport.
   */
  attachments?: boolean;
  /** Admin settings fields. Use type "secret" for keys, which EmDash stores encrypted. */
  settings?: Record<string, SettingField>;
  /**
   * Throws, or rejects, if a setting is missing or malformed, without calling the service. A signup is then
   * answered "not available", with nothing stored or counted against the rate limits. The error's
   * `name` is logged, so it must not contain a setting's value.
   */
  checkSettings?(settings: TransportContext["settings"]): void | Promise<void>;
  /**
   * What the privacy text may say about this service (privacy-policy.ts). It is given the settings
   * that are not secrets. Without it the text names the service and claims nothing about it.
   */
  privacyFacts?(settings: TransportContext["settings"]): TransportPrivacyFacts;
  /**
   * Resolves once the service accepted the message; throws otherwise. Set `retryable: true` on the
   * error only if the service certainly did not accept it and the reason is not this recipient, such
   * as sending too fast: the same email is then tried again later. Without it, a recipient of a
   * newsletter is never tried twice. Set `suppressedRecipient: true` if the service refused it because
   * it suppresses the recipient: a signup is then answered as if the email had gone, so that the form
   * does not show who is suppressed.
   */
  send(message: OutgoingEmail, context: TransportContext): Promise<SendResult>;
  /**
   * Handles the service's bounce and complaint reports. It must verify that the request is from the
   * service, and for this site's account, before acting on anything in it. Returns the addresses to
   * stop emailing, or none for a request that names none.
   *
   * Throw an error with `rejected: true` for a request that is not authentic, which is answered 403
   * and may be dropped by the service. Any other error is answered 503, which the service may send again.
   */
  webhook?(request: WebhookRequest, context: WebhookContext): Promise<DeliveryEvent[]>;
  /**
   * Which of `settings` `webhook` needs. Only these are read, and decrypted, for a request, which
   * nothing has authenticated yet. All of them when absent.
   */
  webhookSettings?: string[];
}
