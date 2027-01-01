/**
 * An outside contact service, such as Brevo, that holds the list. It manages the list only: an email
 * transport (transport.ts) still sends every email, the confirmation included.
 *
 * The plugin does not use this yet: it is what the service packages implement, ahead of the plugin
 * support for them (cultpodcasts/freedomtimes#337 names the tickets). It may change with that.
 *
 * What the caller (the plugin) has to do, because a service cannot:
 * - keep signups that are not yet confirmed: nothing is given to the service before confirmation;
 * - keep its own record of bounces, complaints and unsubscribes, and look there before `activate`,
 *   which clears a block the service holds;
 * - expect `recipients` to repeat or miss people if the list changes between pages, so not send
 *   twice to one reference, and pass over the list again until a pass finds nobody new.
 *
 * Every method may be repeated safely, and throws if the service did not do it or did not answer,
 * with `retryable: true` on the error if trying again later may work. Errors copy no text from the
 * service, which can include addresses. Newsletters are named by the plugin's ids.
 *
 * Rules are checked by test/contact-service-contract.mjs.
 */
import type { SettingField } from "emdash";
import type { TransportContext } from "./transport.js";

/** The service's settings, HTTP limited to `allowedHosts`, and the signal that gives up on it. */
export type ContactServiceContext = TransportContext;

/** What the service holds about one address. */
export interface Contact {
  /**
   * The service's id for them, for unsubscribe links and delivery records: 1 to 128 URL-safe
   * characters without ".", not the address.
   */
  reference: string;
  /** The newsletters they may be sent. Empty if none, including when `blocked`. */
  newsletters: string[];
  /** The service will not email them any newsletter. */
  blocked: boolean;
}

export interface ContactRecipient {
  reference: string;
  address: string;
}

export interface ContactService {
  /** Lower-case letters, digits and hyphens. Never change it. */
  id: string;
  /** Shown to the admin. */
  name: string;
  /** Hosts the service is called on. */
  allowedHosts: string[];
  /** Admin settings fields. Type "secret" for keys. */
  settings: Record<string, SettingField>;
  /** Throws if a setting is missing or malformed, without calling the service. */
  checkSettings(settings: ContactServiceContext["settings"]): void;
  /** What the privacy text says of who holds the list. A whole sentence, in the site's voice. */
  privacyFacts: { heldIn: string };
  /** null if the service holds nothing for the address. */
  find(address: string, context: ContactServiceContext): Promise<Contact | null>;
  /** Adds a person who has just confirmed to these newsletters, keeping any they already have. */
  activate(address: string, newsletters: string[], context: ContactServiceContext): Promise<Contact>;
  /** Ends one newsletter, or with null all of them. "unsubscribed-all" when none is left. */
  unsubscribe(
    reference: string,
    newsletter: string | null,
    context: ContactServiceContext,
  ): Promise<"unsubscribed" | "unsubscribed-all">;
  /** Blocks an address after a bounce or complaint. An address the service does not hold is not added. */
  suppress(address: string, context: ContactServiceContext): Promise<void>;
  /** Deletes what the service holds for the address, as far as it allows. */
  erase(address: string, context: ContactServiceContext): Promise<void>;
  /** One page of those to send a newsletter to. `cursor` is what the page before gave; null at the end. */
  recipients(
    newsletter: string,
    page: { limit: number; cursor?: string },
    context: ContactServiceContext,
  ): Promise<{ items: ContactRecipient[]; cursor: string | null }>;
  /** How many the service has for a newsletter, and how many of those it blocks. */
  counts(newsletter: string, context: ContactServiceContext): Promise<{ listed: number; blocked: number }>;
}
