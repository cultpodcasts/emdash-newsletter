export interface NewsletterType {
  /** Lower-case letters, digits and hyphens. Saved on subscribers, so never change it. */
  id: string;
  /** Shown to subscribers in emails. */
  name: string;
}

export interface ConsentWording {
  /** Saved with each consent. Change it whenever `text` changes. */
  version: string;
  /** What the subscriber agrees to, shown in the confirmation email. */
  text: string;
}

/** What only the site knows, for the privacy text. Supply checked facts; what is absent is left out. */
export interface PrivacyOptions {
  /** Where the site's database is held, completing "That database is held in …". */
  dataLocation?: string;
  /** How long database backups are kept, completing "Backups are kept for …". */
  backupRetention?: string;
  /** How to ask for a copy or erasure, completing "To ask, contact …". */
  contact?: string;
  /** The countries personal data is sent to, completing "Your personal information is sent to …". */
  transferCountries?: string;
  /** What protects it there, completing "It is protected there by …". Said only with `transferCountries`. */
  transferSafeguards?: string;
  /** What has been checked about each email service, by transport id. */
  emailServices?: Record<string, EmailServicePrivacy>;
  /** What has been checked about the contact service that holds the list, if one does. */
  contactService?: ContactServicePrivacy;
}

export interface ContactServicePrivacy {
  /** Completing "… holds this information in …". */
  location?: string;
  /** A whole sentence about the agreement the site has with it. */
  agreement?: string;
}

export interface EmailServicePrivacy {
  /** Completing "… processes this information in …". */
  location?: string;
  /** Completing "… keeps its own records of those emails for …". */
  retention?: string;
  /** True once open and click tracking have been switched off in the account with the service. */
  trackingOff?: boolean;
}

/** Plain JSON only: EmDash serialises these into the site's build. Never put keys here. */
export interface NewsletterOptions {
  /** Newsletters people can sign up to. */
  newsletters?: NewsletterType[];
  consent?: ConsentWording;
  /** Your privacy notice, as an absolute URL or a site path. Linked from emails. */
  privacyUrl?: string;
  /** Facts for the privacy text the plugin writes. */
  privacy?: PrivacyOptions;
  /** Site path of the confirmation and result page. */
  pagePath?: string;
  /** How long a confirmation link works, up to 168. It never outlives the 7-day deletion. */
  confirmHours?: number;
  /** Shortest gap between two emails to one address. */
  resendMinutes?: number;
  /** Most emails to one address in 24 hours. */
  emailsPerAddressPerDay?: number;
  /** Signups accepted from everyone together in an hour. */
  signupsPerHour?: number;
  /** Collection whose published posts can be made into a newsletter. */
  roundupCollection?: string;
  /** Its Portable Text field. */
  roundupField?: string;
  /**
   * Most subscribers emailed in one run of a send, 1 to 100. Each takes about 5 database queries or
   * requests, so keep it within the Worker's limit on Cloudflare.
   */
  sendBatchSize?: number;
}

export type ResolvedOptions = Required<NewsletterOptions>;

export const WEEKLY_ROUND_UP: NewsletterType = { id: "weekly", name: "Weekly round-up" };

export const DEFAULT_CONSENT: ConsentWording = {
  version: "1",
  text: "I want to receive the newsletters named in this email, sent to this address. I can unsubscribe at any time.",
};

export function resolveOptions(options: NewsletterOptions = {}): ResolvedOptions {
  // An explicit undefined, such as from an unset environment variable, keeps the default.
  const given = Object.fromEntries(Object.entries(options).filter(([, value]) => value !== undefined));
  const resolved: ResolvedOptions = {
    newsletters: [WEEKLY_ROUND_UP],
    consent: DEFAULT_CONSENT,
    privacyUrl: "",
    privacy: {},
    pagePath: "/newsletter",
    confirmHours: 48,
    resendMinutes: 10,
    emailsPerAddressPerDay: 3,
    signupsPerHour: 100,
    roundupCollection: "posts",
    roundupField: "content",
    sendBatchSize: 5,
    ...given,
  };
  const { newsletters, consent, pagePath, privacyUrl } = resolved;
  if (newsletters.length === 0) throw new Error("newsletter: list at least one newsletter");
  for (const { id, name } of newsletters) {
    if (!/^[a-z0-9-]{1,32}$/.test(id) || !name) throw new Error(`newsletter: invalid newsletter "${id}"`);
  }
  if (new Set(newsletters.map(({ id }) => id)).size !== newsletters.length) {
    throw new Error("newsletter: newsletter ids must be unique");
  }
  if (!consent.version || !consent.text) throw new Error("newsletter: consent needs a version and a text");
  if (!/^(\/[A-Za-z0-9_-]+)+\/?$/.test(pagePath)) {
    throw new Error(`newsletter: pagePath must be a plain site path, got "${pagePath}"`);
  }
  if (privacyUrl && !/^(https?:\/\/|\/(?!\/))\S+$/.test(privacyUrl)) {
    throw new Error("newsletter: privacyUrl must be an http(s) URL or a site path");
  }
  if (!resolved.roundupCollection || !resolved.roundupField) {
    throw new Error("newsletter: roundupCollection and roundupField cannot be empty");
  }
  const { emailServices = {}, contactService = {}, ...own } = resolved.privacy;
  const facts = [own, contactService, ...Object.values(emailServices).map(({ trackingOff, ...words }) => words)];
  if (facts.flatMap((part) => Object.values(part)).some((v) => v !== undefined && (typeof v !== "string" || !v.trim()))) {
    throw new Error("newsletter: privacy facts must be text, or left out");
  }
  for (const key of ["confirmHours", "resendMinutes", "emailsPerAddressPerDay", "signupsPerHour"] as const) {
    if (!Number.isSafeInteger(resolved[key]) || resolved[key] < 1) {
      throw new Error(`newsletter: ${key} must be a whole number of at least 1`);
    }
  }
  if (resolved.confirmHours > 168) throw new Error("newsletter: confirmHours cannot be more than 168 (7 days)");
  if (!Number.isSafeInteger(resolved.sendBatchSize) || resolved.sendBatchSize < 1 || resolved.sendBatchSize > 100) {
    throw new Error("newsletter: sendBatchSize must be a whole number from 1 to 100");
  }
  return resolved;
}
