/**
 * An outside contact service, such as Brevo, that holds the list. It manages the list only: an email
 * transport (transport.ts) still sends every email, the confirmation included.
 *
 * A site passes one to the plugin as `contactService` (contact-list.ts).
 *
 * What the caller (the plugin) has to do, because a service cannot:
 * - keep signups that are not yet confirmed: nothing is given to the service before confirmation;
 * - keep its own record of bounces, complaints and unsubscribes, and look there before `activate`,
 *   which can clear a block the service holds;
 * - expect `recipients` to repeat or miss people if the list changes between pages, so not send
 *   twice to one reference, and pass over the list again until a pass finds nobody new.
 *
 * A service keeps each confirmed newsletter's proof of consent (a `Consent`) with the person, and
 * drops it when that newsletter ends. It never makes mailable anything the person did not just
 * confirm, or that is not this site's, and a failed `activate` leaves no one unblocked except
 * perhaps for exactly what they confirmed.
 *
 * Every method may be repeated safely, and throws a `ContactServiceError` if the service did not do
 * it or did not answer. Errors copy no text from the service, which can include addresses.
 * Newsletters are named by the plugin's ids.
 *
 * Rules are checked by test/contact-service-contract.mjs.
 */
import type { SettingField } from "emdash";
import type { Consent } from "./subscribers.js";
import type { TransportContext } from "./transport.js";

/** The service's settings, HTTP limited to `allowedHosts`, and the signal that gives up on it. */
export type ContactServiceContext = TransportContext;

export interface ContactServiceError extends Error {
  /** Trying again later may work. */
  retryable?: boolean;
  /**
   * The service cannot, or must not, subscribe them again through its API: they have to use the
   * service's own signup form, or be handled by the site's owner.
   */
  resubscribeAtService?: boolean;
}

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
  /** Proof of consent by newsletter id, for those in `newsletters`, as far as the service has it. */
  consent: Record<string, Consent>;
}

export interface ContactRecipient {
  reference: string;
  address: string;
  /** For the newsletter asked about. null if the service has none, such as for someone added there. */
  consent: Consent | null;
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
  /**
   * Throws if a setting is missing or malformed, without calling the service. With `newsletters`,
   * the plugin's newsletter ids, also if any of them is not set up.
   */
  checkSettings(settings: ContactServiceContext["settings"], newsletters?: string[]): void;
  /** What the privacy text says of who holds the list. A whole sentence, in the site's voice. */
  privacyFacts(settings: ContactServiceContext["settings"]): { heldIn: string };
  /** null if the service holds nothing for the address. */
  find(address: string, context: ContactServiceContext): Promise<Contact | null>;
  /** Everything the service holds for the address, for one person's data export. */
  exportData(address: string, context: ContactServiceContext): Promise<Record<string, unknown> | null>;
  /**
   * Adds a person who has just confirmed to the newsletters `consent` names, and keeps that proof.
   * Newsletters they can already be sent are kept; ones a block was holding back are not brought back.
   */
  activate(address: string, consent: Record<string, Consent>, context: ContactServiceContext): Promise<Contact>;
  /** Ends one newsletter, or with null all of them. "unsubscribed-all" when none is left. */
  unsubscribe(
    reference: string,
    newsletter: string | null,
    context: ContactServiceContext,
  ): Promise<"unsubscribed" | "unsubscribed-all">;
  /** Blocks an address after a bounce or complaint. An address the service does not hold is not added. */
  suppress(address: string, context: ContactServiceContext): Promise<void>;
  /**
   * Deletes what the service holds for the address, as far as it allows. Where it cannot, or cannot
   * tell that it did, the error's name includes "DeletionNotAllowed": the plugin then has the address
   * blocked and tells the admin.
   */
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
