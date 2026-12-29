import type { SettingField } from "emdash";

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

export interface TransportContext {
  /** This transport's values from the plugin's admin settings, keyed as in `settings`; secrets are decrypted. */
  settings: Record<string, unknown>;
  /** HTTP limited to the `allowedHosts` of all the transports passed to the plugin. */
  fetch: (url: string, init?: RequestInit) => Promise<Response>;
  /** Aborted when the plugin gives up waiting. `fetch` already uses it. */
  signal: AbortSignal;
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
  /** Admin settings fields. Use type "secret" for keys, which EmDash stores encrypted. */
  settings?: Record<string, SettingField>;
  /**
   * Throws, or rejects, if a setting is missing or malformed, without calling the service. A signup is then
   * answered "not available", with nothing stored or counted against the rate limits. The error's
   * `name` is logged, so it must not contain a setting's value.
   */
  checkSettings?(settings: TransportContext["settings"]): void | Promise<void>;
  /**
   * Resolves once the service accepted the message; throws otherwise. Set `retryable: true` on the
   * error only if the service certainly did not accept it and the reason is not this recipient, such
   * as sending too fast: the same email is then tried again later. Without it, a recipient of a
   * newsletter is never tried twice.
   */
  send(message: OutgoingEmail, context: TransportContext): Promise<SendResult>;
}
