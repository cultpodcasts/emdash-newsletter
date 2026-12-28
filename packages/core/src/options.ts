export interface NewsletterType {
  /** Lower-case letters, digits and hyphens. Saved on subscribers, so never change it. */
  id: string;
  /** Shown to subscribers in emails. */
  name: string;
}

/** Plain JSON only: EmDash serialises these into the site's build. */
export interface NewsletterOptions {
  /** Newsletters people can sign up to. The first is used when a signup names none. */
  newsletters?: NewsletterType[];
  /** Site path of the confirmation and result page. */
  pagePath?: string;
  /** How long a confirmation link works. */
  confirmHours?: number;
  /** Shortest gap between two emails to one address. */
  resendMinutes?: number;
  /** Most emails to one address in 24 hours. */
  emailsPerAddressPerDay?: number;
  /** Signups accepted from one IP address (IPv6: one /64) in an hour. */
  signupsPerIpPerHour?: number;
  /** Signups accepted from everyone together in an hour. */
  signupsPerHour?: number;
}

export type ResolvedOptions = Required<NewsletterOptions>;

export const WEEKLY_ROUND_UP: NewsletterType = { id: "weekly", name: "Weekly round-up" };

export function resolveOptions(options: NewsletterOptions = {}): ResolvedOptions {
  const resolved: ResolvedOptions = {
    newsletters: [WEEKLY_ROUND_UP],
    pagePath: "/newsletter",
    confirmHours: 48,
    resendMinutes: 10,
    emailsPerAddressPerDay: 3,
    signupsPerIpPerHour: 5,
    signupsPerHour: 100,
    ...options,
  };
  const { newsletters, pagePath } = resolved;
  if (newsletters.length === 0) throw new Error("newsletter: list at least one newsletter");
  for (const { id, name } of newsletters) {
    if (!/^[a-z0-9-]{1,32}$/.test(id) || !name) throw new Error(`newsletter: invalid newsletter "${id}"`);
  }
  if (new Set(newsletters.map(({ id }) => id)).size !== newsletters.length) {
    throw new Error("newsletter: newsletter ids must be unique");
  }
  if (!/^(\/[A-Za-z0-9_-]+)+\/?$/.test(pagePath)) {
    throw new Error(`newsletter: pagePath must be a plain site path, got "${pagePath}"`);
  }
  for (const key of [
    "confirmHours",
    "resendMinutes",
    "emailsPerAddressPerDay",
    "signupsPerIpPerHour",
    "signupsPerHour",
  ] as const) {
    if (!Number.isSafeInteger(resolved[key]) || resolved[key] < 1) {
      throw new Error(`newsletter: ${key} must be a whole number of at least 1`);
    }
  }
  return resolved;
}
