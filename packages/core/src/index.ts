export * from "./plugin.js";
export { DEFAULT_CONSENT, WEEKLY_ROUND_UP, type ConsentWording, type NewsletterOptions, type NewsletterType } from "./options.js";
export type {
  DeliveryEvent,
  EmailTransport,
  OutgoingEmail,
  SendResult,
  TransportContext,
  WebhookContext,
  WebhookRequest,
} from "./transport.js";
export type { Consent, ConsentRequest, SignupSource, Subscriber } from "./subscribers.js";
export type { Sealed } from "./vault.js";
