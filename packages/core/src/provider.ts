import type { SettingField } from "emdash";

/** One message to one recipient. Bulk sending calls `send` once per subscriber. */
export interface OutgoingEmail {
  from: { email: string; name?: string };
  to: string;
  subject: string;
  text: string;
  html: string;
  /** Extra message headers, such as List-Unsubscribe. */
  headers?: Record<string, string>;
}

export interface SendResult {
  /** The provider's id for the message, for matching later bounce and complaint reports. */
  messageId?: string;
}

export interface ProviderContext {
  /** This provider's values from the plugin's admin settings, keyed as in `settings`; secrets are decrypted. */
  settings: Record<string, unknown>;
  /** HTTP limited to the hosts in `allowedHosts`. */
  fetch: (url: string, init?: RequestInit) => Promise<Response>;
  /** Aborted when the plugin gives up waiting. `fetch` already uses it. */
  signal: AbortSignal;
}

/** A delivery service. Each provider lives in its own package and is passed to `createNewsletterPlugin`. */
export interface EmailProvider {
  /** Lower-case letters, digits and hyphens. Saved in the settings, so never change it. */
  id: string;
  /** Shown in the admin's provider list. */
  name: string;
  /** Hosts the provider calls, such as "api.example.com" or "*.example.com". */
  allowedHosts?: string[];
  /** Admin settings fields. Use type "secret" for keys, which EmDash stores encrypted. */
  settings?: Record<string, SettingField>;
  /** Resolves once the service accepted the message; throws otherwise. */
  send(message: OutgoingEmail, context: ProviderContext): Promise<SendResult>;
}
