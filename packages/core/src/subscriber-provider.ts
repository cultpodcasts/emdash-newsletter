/**
 * Who holds the list, as opposed to who sends the email (see transport.ts). The plugin validates
 * the request, limits signups overall and writes and sends the emails; a provider keeps track of
 * who is waiting and who is subscribed. It only covers what the plugin does today: there is no
 * unsubscribe, suppression, erasure, export or import yet.
 *
 * The rules a provider must keep are in test/subscriber-provider-contract.mjs.
 */
import { PluginRouteError } from "emdash";
import type { SignupSource } from "./subscribers.js";
import type { Vault } from "./vault.js";

export interface SignupInput {
  /** Already validated, trimmed and lower-cased. */
  email: string;
  /** Ids of configured newsletters, at least one, each once. */
  newsletters: string[];
  source: SignupSource;
  /** The time of the request. */
  now: number;
  /** The site's keys, the one for new records first; never empty. */
  vaults: Vault[];
}

/** Lets a provider shorten the wait before the next attempt. */
interface Sendable {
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
  /** Every newsletter asked for is already subscribed. */
  | (Sendable & { action: "already-subscribed" })
  /**
   * Held back by the limits on emails to one address. `lastSendFailed` stops the visitor being
   * told to check for an email that was never sent.
   */
  | { action: "none"; lastSendFailed: boolean };

export type Confirmation = "confirmed" | "already-confirmed" | "invalid-link";

export interface PurgeLimits {
  /** A run stops once this has passed, and a later one carries on. */
  budgetMs: number;
  /** Bounds the work further when it is done as part of a request. */
  maxBatches?: number;
}

export interface SubscriberProvider {
  /**
   * Records a signup. Of simultaneous requests for one address only one is told to send. Throws
   * {@link unavailable} if it cannot record it.
   */
  signup(input: SignupInput): Promise<SignupDecision>;
  /** Confirms what a token stands for. A token works once. */
  confirm(token: string): Promise<Confirmation>;
  /** True for a used link that can still be recognised. Changes nothing. */
  isUsedToken(token: string): Promise<boolean>;
  /** Deletes whatever was never confirmed and is too old to keep. */
  purge(limits: PurgeLimits): Promise<void>;
}

/** The answer when signup or confirmation cannot be handled just now. */
export const unavailable = () => new PluginRouteError("UNAVAILABLE", "Signup is not available", 503);
