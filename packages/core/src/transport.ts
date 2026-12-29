import type { SettingField } from "emdash";

/** One message to one recipient. The plugin only sends signup emails so far. */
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
  /** Admin settings fields. Use type "secret" for keys, which EmDash stores encrypted. */
  settings?: Record<string, SettingField>;
  /**
   * Throws, or rejects, if a setting is missing or malformed, without calling the service. A signup is then
   * answered "not available", with nothing stored or counted against the rate limits. The error's
   * `name` is logged, so it must not contain a setting's value.
   */
  checkSettings?(settings: TransportContext["settings"]): void | Promise<void>;
  /** Resolves once the service accepted the message; throws otherwise. */
  send(message: OutgoingEmail, context: TransportContext): Promise<SendResult>;
}
