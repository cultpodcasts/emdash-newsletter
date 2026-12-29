export * from "./plugin.js";
export { DEFAULT_CONSENT, WEEKLY_ROUND_UP, type ConsentWording, type NewsletterOptions, type NewsletterType } from "./options.js";
export type { EmailTransport, OutgoingEmail, SendResult, TransportContext } from "./transport.js";
export type { Consent, ConsentRequest, SignupSource, Subscriber } from "./subscribers.js";
export type { Sealed, Vault } from "./vault.js";
export type { Confirmation, PurgeLimits, SignupDecision, SignupInput, SubscriberProvider } from "./subscriber-provider.js";
