/**
 * Who holds the list, as opposed to who sends the email (see transport.ts). The plugin validates
 * the request, limits signups overall and writes and sends the emails; a provider keeps track of
 * who is waiting and who is subscribed. It only covers what the plugin does today: there is no
 * import yet, and an admin removes someone with `suppress`.
 *
 * Providers live in this package for now: none of this is exported, and a site cannot pass one in.
 *
 * A provider keeps its own pending state. A token is only a 43-character key to it, and
 * `confirm` is given nothing else, so a signup cannot travel in the link. A provider that stores
 * nothing until confirmation needs a change to this interface and to the confirmation page.
 *
 * A provider reads the time from whatever it was built with; no method takes it.
 *
 * Rules a provider must keep, checked by test/subscriber-provider-contract.mjs:
 * - a resend carries the same link; asking for more newsletters makes a new one and ends the old;
 * - nothing unconfirmed is kept, or has a working link, more than 7 days after it was asked for,
 *   however often it is resent;
 * - an address is emailed at most once per resend gap (except to add a newsletter) and
 *   `emailsPerAddressPerDay` times a day; after a failed send it may be tried again in a minute.
 *   Both count only since the address was last reduced to its keyed hash (unsubscribing from
 *   everything, a bounce or complaint, or a re-signup that expired), which starts them again;
 * - an attempt is not taken as sent until `sent` is called. One not reported either way holds back
 *   other requests for a minute without reporting a failure, and is then treated as failed;
 * - whether a signup is held back, and `lastSendFailed`, depend only on earlier signups and sends,
 *   never on whether the address is subscribed, so the form does not say who is;
 * - each confirmed newsletter keeps its proof of consent (a `Consent`);
 * - unsubscribing ends the newsletter's waiting request and any used link too; once nothing is left,
 *   nothing but a keyed hash of the address is kept;
 * - someone who unsubscribed from everything may sign up again: they stay unsubscribed until they
 *   confirm, no link from before works, and a signup never confirmed leaves only the keyed hash;
 * - a bounce or complaint is remembered for an address whether or not it was held or had
 *   unsubscribed, and while it is, a signup is answered "none";
 * - a suppression or unsubscribe ends any waiting link;
 * - an unsubscribe cannot be lifted. Lifting a bounce or complaint removes that and nothing else:
 *   no one is subscribed by it. An address that had also unsubscribed stays unsubscribed, and any
 *   may then sign up;
 * - `list` gives only those who have neither unsubscribed nor been reported: an address that is not
 *   to be emailed is never listed, even while a signup after unsubscribing waits. No method adds or
 *   confirms anyone for an admin.
 */
import { PluginRouteError } from "emdash";
import type { RestoreEntry } from "./restore-record.js";
import type { Consent, ConsentRequest, Report, SignupSource } from "./subscribers.js";

export interface SignupInput {
  /** Already validated, trimmed and lower-cased. */
  email: string;
  /** Ids of configured newsletters, at least one, each once. */
  newsletters: string[];
  source: SignupSource;
}

/** Tells a provider how the attempt went. */
interface Sendable {
  /** Called once the email has been sent, or is to be answered as if it had. */
  sent(): Promise<void>;
  /** Called if the email could not be sent. The attempt still counts and the link stays valid. */
  sendFailed(): Promise<void>;
}

/** What to email, decided and saved before anything is sent. */
export type SignupDecision =
  | (Sendable & {
      action: "confirm";
      /** Goes in the link. It must match TOKEN_PATTERN, or the confirmation page refuses it. */
      token: string;
      /** Everything the link confirms, which may be more than was just asked for. */
      newsletters: string[];
      expiresAt: number;
    })
  /**
   * Every newsletter asked for is already subscribed. `subscriber` is the provider's reference to
   * them, for the unsubscribe links: 1 to 128 URL-safe characters without ".", not the address.
   */
  | (Sendable & { action: "already-subscribed"; subscriber: string })
  /**
   * Held back by the limits on emails to one address, or because the address bounced or complained.
   * `lastSendFailed` stops the visitor being told to check for an email that was never sent.
   */
  | { action: "none"; lastSendFailed: boolean };

export type Confirmation =
  | "confirmed"
  | "already-confirmed"
  | "invalid-link"
  /** A contact service that holds the list will not subscribe them again through its API. */
  | "resubscribe-at-service"
  /** It did not subscribe them just now; the link still works. */
  | "confirm-failed";

/** "unsubscribed-all" when the subscriber has no newsletter left. */
export type Unsubscription = "unsubscribed" | "unsubscribed-all";

/** Why to stop emailing an address. "unsubscribe" is the person's own, here or at the email service. */
export type SuppressionReason = Report | "unsubscribe";

/** What stops an address being emailed. Either, both or neither. */
export interface Standing {
  /** The person unsubscribed. They can undo this by signing up and confirming; nobody else can. */
  unsubscribed: boolean;
  /** A bounce or complaint, which stops signups until an admin lifts it. */
  reported: Report | null;
}

/** What is held about one address, as an admin is shown it. */
export interface Held {
  /** null if it cannot be read, such as when the key it was stored under is no longer configured. */
  address: string | null;
  /** When the address was first recorded, ISO 8601. */
  createdAt: string;
  /** Confirmed subscriptions by newsletter id. */
  subscriptions: Record<string, Consent>;
  /** Asked for and not yet confirmed, by newsletter id. */
  pending: Record<string, ConsentRequest>;
  /** On the list with no proof of consent, such as someone added at a contact service. */
  unproven?: string[];
}

/** What the list holds under one of the references an address can have. */
export interface Stored {
  /** The reference, as used for unsubscribe links and delivery records. */
  subscriber: string;
  /** The record, without the sealed address or anything a link could be made from. */
  record: Record<string, unknown> | null;
}

export interface Counts {
  /** Confirmed to at least one newsletter. */
  confirmed: number;
  /** Signed up and not yet confirmed. */
  unconfirmed: number;
  /** Not to be emailed: unsubscribed, bounced or complained. */
  notEmailed: number;
}

export interface PurgeLimits {
  /** A run stops once this has passed, and a later one carries on. */
  budgetMs: number;
  /** Bounds the work further when it is done as part of a request. */
  maxBatches?: number;
  /** How many records one run changes at most. */
  maxRecords?: number;
}

/** What the privacy text says about who holds the list (privacy-policy.ts). */
export interface SubscriberFacts {
  /** A whole sentence, in the site's voice. */
  heldIn: string;
  /**
   * Set when the list is in a database other than the site's: what is known about that one.
   * `holdsRecords` when the delivery records are in it too.
   */
  separate?: { dataLocation?: string; backupRetention?: string; holdsRecords?: boolean };
  /** Set when a contact service holds the list, with what the site says of it. */
  service?: { name: string; location?: string; agreement?: string };
}

export interface SubscriberProvider {
  readonly privacyFacts: SubscriberFacts;
  /**
   * Records a signup. Of simultaneous requests for one address only one is told to send. Throws
   * {@link unavailable} if it cannot record it.
   */
  signup(input: SignupInput): Promise<SignupDecision>;
  /** Confirms what a token stands for. A token works once. */
  confirm(token: string): Promise<Confirmation>;
  /** True for a used link that can still be recognised. Changes nothing. */
  isUsedToken(token: string): Promise<boolean>;
  /**
   * Ends one newsletter, or with null all of them, for the subscriber a signed link names. Safe to
   * repeat. Throws {@link unavailable} if it cannot record it.
   */
  unsubscribe(subscriber: string, newsletter: string | null): Promise<Unsubscription>;
  /**
   * Stops all email to an address the email service reported: deletes what is held and remembers
   * not to email it. Safe to repeat. Throws {@link unavailable} if it cannot record it.
   */
  suppress(address: string, reason: SuppressionReason): Promise<void>;
  /** What stops the address being emailed. Changes nothing. */
  suppression(address: string): Promise<Standing>;
  /**
   * For an admin: forgets that an address bounced or complained, and returns which, or null if it
   * had done neither. An unsubscribe is never removed. Safe to repeat. Throws {@link unavailable} if
   * it cannot record it.
   */
  lift(address: string): Promise<Report | null>;
  /**
   * For an admin: one page of the confirmed and unconfirmed, newest first. `cursor` is what the page
   * before gave; null when there are no more. Changes nothing.
   */
  list(page: { limit: number; cursor?: string }): Promise<{ items: Held[]; cursor: string | null }>;
  /** For an admin. Changes nothing. */
  counts(): Promise<Counts>;
  /**
   * For an admin: what is held about one address, normally one entry, or none. It includes a signup
   * waiting after an unsubscribe. A bare record of an address not to be emailed is not an entry: ask
   * `suppression`. Changes nothing.
   */
  held(address: string): Promise<Held[]>;
  /**
   * For an admin, to download or erase one person's data: every reference the address can have,
   * with what the list holds under each. Changes nothing.
   */
  stored(address: string): Promise<Stored[]>;
  /** Whose confirmation link a token is, if anyone's. Changes nothing. */
  holderOf(token: string): Promise<string | undefined>;
  /** Which key a reference was made under, if anything is held under it. Changes nothing. */
  keyIdOf(subscriber: string): Promise<string | undefined>;
  /**
   * Applies one entry of the record kept for restores (restore-record.ts) to a list that may be
   * older than it. Whatever was asked for or confirmed after the entry's date is left. True if
   * anything changed. Safe to repeat. Throws {@link unavailable} if it cannot record it.
   */
  reapply(entry: RestoreEntry): Promise<boolean>;
  /** Deletes whatever was never confirmed and is too old to keep. */
  purge(limits: PurgeLimits): Promise<void>;
}

/** The answer when signup, confirmation or unsubscribing cannot be handled just now. */
export const unavailable = () => new PluginRouteError("UNAVAILABLE", "Signup is not available", 503);
