// Kit (formerly ConvertKit) as the holder of the list, through its v4 API. Each newsletter is one Kit
// tag, and a subscriber's "cancelled" state is their block. The API cannot take anyone out of that
// state, nor delete them, so both are said as errors the site's owner can act on. Nothing here sends
// email. The plugin logs an error by its `name` alone, so the name says what went wrong. Neither names
// nor messages copy text from Kit, or the request's address, which can include email addresses.
import type { Consent, Contact, ContactService, ContactServiceContext } from "@cultpodcasts/emdash-newsletter";

export const PACKAGE_NAME = "@cultpodcasts/emdash-newsletter-kit";

const HOST = "api.kit.com";
/** The most Kit gives in one page. */
const MAX_PAGE = 1000;
/** The key of the custom field that proof of consent is kept in. */
const CONSENT_FIELD = "newsletter_consent";

/** A change or answer that did not happen, or that Kit did not confirm. */
export class KitError extends Error {
  constructor(
    name: string,
    message: string,
    /** Trying again later may work. Every operation here is safe to repeat. */
    readonly retryable = false,
    /** The HTTP status, if Kit answered. */
    readonly status?: number,
    /** Only Kit's own form, or the account's owner, can subscribe them again. */
    readonly resubscribeAtService = false,
  ) {
    super(message);
    this.name = name;
  }
}

const invalid = (what: string) =>
  new KitError(`KitSettingsInvalid (${what})`, `Kit: check these in the plugin's settings: ${what}`);

const notActive = () =>
  new KitError(
    "KitNotActive",
    "Kit holds them as unsubscribed or not confirmed, which its API cannot change",
    false,
    undefined,
    true,
  );

function apiKeyOf(settings: ContactServiceContext["settings"]): string {
  const value = settings["apiKey"];
  const key = typeof value === "string" ? value.trim() : "";
  // Anything else cannot go in a header, and the runtime's error about it could quote the key.
  if (!/^[\x21-\x7e]+$/.test(key)) throw invalid("API key");
  return key;
}

function fieldOf(settings: ContactServiceContext["settings"]): string {
  const value = settings["consentField"];
  const key = (typeof value === "string" ? value.trim() : "") || CONSENT_FIELD;
  if (!/^[a-z0-9_]{1,64}$/.test(key)) throw invalid("consent field");
  return key;
}

/** "weekly=3, monthly=4": which Kit tag holds each newsletter. */
function tagsOf(settings: ContactServiceContext["settings"]): Map<string, number> {
  const value = settings["tags"];
  const tags = new Map<string, number>();
  for (const entry of typeof value === "string" ? value.split(",") : []) {
    if (!entry.trim()) continue;
    const [, newsletter, number] = /^\s*([a-z0-9-]{1,32})\s*=\s*([1-9]\d{0,14})\s*$/.exec(entry) ?? [];
    const tag = Number(number);
    // One tag for two newsletters would subscribe and unsubscribe them together.
    if (!newsletter || tags.has(newsletter) || [...tags.values()].includes(tag)) throw invalid("tag IDs");
    tags.set(newsletter, tag);
  }
  if (!tags.size) throw invalid("tag IDs");
  return tags;
}

function tagFor(tags: Map<string, number>, newsletter: string): number {
  const tag = tags.get(newsletter);
  if (tag === undefined) throw invalid("tag IDs");
  return tag;
}

const unexpected = () => new KitError("KitUnexpectedAnswer", "Kit's answer was not what its documentation gives");

/** The cause's name, never its text, which can quote the request. */
function unreachable(cause: unknown): KitError {
  const name = (cause as { name?: unknown } | null)?.name;
  const kind = typeof name === "string" && /^[A-Za-z]{1,64}$/.test(name) ? ` (${name})` : "";
  return new KitError(`KitUnreachable${kind}`, "no answer from Kit", true);
}

type Method = "GET" | "POST" | "PUT" | "DELETE";
type Body = Record<string, unknown>;

/** One request. Gives null for a 404, and the parsed body, if any, for a success. */
async function call(
  { settings, fetch, signal }: ContactServiceContext,
  method: Method,
  path: string,
  body?: object,
): Promise<{ body: Body } | null> {
  const apiKey = apiKeyOf(settings);
  let response: Response;
  try {
    response = await fetch(`https://${HOST}/v4${path}`, {
      method,
      headers: {
        accept: "application/json",
        "x-kit-api-key": apiKey,
        ...(body ? { "content-type": "application/json" } : {}),
      },
      ...(body ? { body: JSON.stringify(body) } : {}),
      signal,
    });
  } catch (cause) {
    throw unreachable(cause);
  }
  if (response.status === 404) return null;
  if (!response.ok) {
    const { status } = response;
    const name = status === 401 ? "KitUnauthorized" : status === 429 ? "KitRateLimited" : `KitHttp${status}`;
    // 401 is the key, which can be put right.
    throw new KitError(name, `Kit answered ${status}`, status === 401 || status === 429 || status >= 500, status);
  }
  let text: string;
  try {
    text = await response.text();
  } catch (cause) {
    // Cut off part way: what was asked for may or may not have been done.
    throw unreachable(cause);
  }
  try {
    return { body: text ? (JSON.parse(text) as Body) : {} };
  } catch {
    return { body: {} };
  }
}

interface Subscriber {
  id: number;
  email_address: string;
  state: string;
  fields?: Record<string, unknown> | null;
}

/** Checked, so that a changed or wrong answer is never read as "nobody" or "not blocked". */
function asSubscriber(value: unknown): Subscriber {
  const one = value as Partial<Subscriber> | null;
  if (!Number.isSafeInteger(one?.id) || typeof one!.state !== "string" || typeof one!.email_address !== "string") {
    throw unexpected();
  }
  return one as Subscriber;
}

function listIn(found: { body: Body } | null, name: string): unknown[] {
  const list = found?.body[name];
  if (!Array.isArray(list)) throw unexpected();
  return list;
}

/** The next page's cursor, or null at the end. */
function nextOf(found: { body: Body }): string | null {
  const page = found.body["pagination"] as { has_next_page?: unknown; end_cursor?: unknown } | undefined;
  if (typeof page?.has_next_page !== "boolean") throw unexpected();
  if (!page.has_next_page) return null;
  if (typeof page.end_cursor !== "string" || !page.end_cursor) throw unexpected();
  return page.end_cursor;
}

/** Every item of a list, of which the site and one person have few. */
async function all(context: ContactServiceContext, path: string, name: string): Promise<unknown[] | null> {
  const items: unknown[] = [];
  let after: string | null = null;
  do {
    const query: string = `?per_page=${MAX_PAGE}${after ? `&after=${encodeURIComponent(after)}` : ""}`;
    const found = await call(context, "GET", path + query);
    if (!found) return null;
    items.push(...listIn(found, name));
    after = nextOf(found);
  } while (after);
  return items;
}

async function byAddress(context: ContactServiceContext, address: string): Promise<Subscriber | null> {
  const found = await call(context, "GET", `/subscribers?email_address=${encodeURIComponent(address)}&status=all`);
  const [one] = listIn(found, "subscribers");
  return one ? asSubscriber(one) : null;
}

async function byId(context: ContactServiceContext, id: number | string): Promise<Subscriber | null> {
  const found = await call(context, "GET", `/subscribers/${id}`);
  return found && asSubscriber(found.body["subscriber"]);
}

/** The ids of all the tags on a subscriber, the site's and others. */
async function tagsOn(context: ContactServiceContext, id: number): Promise<number[]> {
  const found = await all(context, `/subscribers/${id}/tags`, "tags");
  if (!found) return [];
  return found.map((tag) => Number((tag as { id?: unknown }).id));
}

/** The proof kept on a subscriber. What is not readable as proof is left out. */
function consentOn(one: Subscriber, field: string): Record<string, Consent> {
  let kept: unknown;
  try {
    kept = JSON.parse(String(one.fields?.[field] || "{}"));
  } catch {
    return {};
  }
  return Object.fromEntries(
    Object.entries((kept ?? {}) as Record<string, Consent>).filter(([, proof]) => typeof proof?.confirmedAt === "string"),
  );
}

const only = (consent: Record<string, Consent>, newsletters: string[]) =>
  Object.fromEntries(Object.entries(consent).filter(([newsletter]) => newsletters.includes(newsletter)));

const tagged = (on: number[], tags: Map<string, number>) =>
  [...tags].filter(([, tag]) => on.includes(tag)).map(([newsletter]) => newsletter);

/** The newsletters a subscriber's proof names. The proof is on the subscriber, which Kit gives current. */
const proven = (one: Subscriber, tags: Map<string, number>, field: string) =>
  Object.keys(only(consentOn(one, field), [...tags.keys()]));

/**
 * Kit's lists, of a subscriber's tags among them, can be minutes behind, so the proof says what they
 * have. `listed`, the tags as Kit lists them, counts only where there is no proof at all.
 */
function describe(one: Subscriber, listed: number[], tags: Map<string, number>, field: string): Contact {
  const blocked = one.state !== "active";
  const kept = proven(one, tags, field);
  const newsletters = blocked ? [] : kept.length ? kept : tagged(listed, tags);
  return { reference: String(one.id), newsletters, blocked, consent: only(consentOn(one, field), newsletters) };
}

/** States from which an email could still reach them: "inactive" can yet be confirmed in Kit. */
const mailable = (one: Subscriber) => one.state === "active" || one.state === "inactive";

/** Moves them to "cancelled", which is permanent as far as the API goes, and sees that it did. */
async function cancel(context: ContactServiceContext, id: number) {
  await call(context, "POST", `/subscribers/${id}/unsubscribe`, {});
  const one = await byId(context, id);
  if (one && mailable(one)) throw new KitError("KitNotCancelled", "Kit did not unsubscribe them", true);
}

const setField = (context: ContactServiceContext, one: Subscriber, field: string, value: string) =>
  call(context, "PUT", `/subscribers/${one.id}`, { email_address: one.email_address, fields: { [field]: value } });

/** By its id, which needs no list of theirs: Kit answers 404 only for a tag or subscriber it has not. */
async function untag(context: ContactServiceContext, tag: number, id: number) {
  if (!(await call(context, "DELETE", `/tags/${tag}/subscribers/${id}`))) throw invalid("tag IDs");
}

/**
 * The subscriber of an address, as Kit has them now. Only Kit's list finds an address, and it can be
 * minutes behind, so null does not show that Kit does not hold them.
 */
async function lookUp(context: ContactServiceContext, address: string): Promise<Subscriber | null> {
  const listed = await byAddress(context, address);
  return listed && (await byId(context, listed.id));
}

const notDeleted = (message: string) => new KitError("KitDeletionNotAllowed", message);

/** Kit as the holder of the list. Not yet used by the plugin, and never tried against Kit. */
export function kitContactService(): ContactService {
  return {
    id: "kit",
    name: "Kit",
    allowedHosts: [HOST],
    settings: {
      apiKey: { type: "secret", label: "API key", description: "A v4 API key of your Kit account." },
      tags: {
        type: "string",
        label: "Tag IDs",
        description: 'The Kit tag for each newsletter, such as "weekly=3".',
      },
      consentField: {
        type: "string",
        label: "Consent field",
        description: `The key of a custom field you have made in Kit, for proof of consent. Empty means "${CONSENT_FIELD}".`,
      },
    },
    checkSettings(settings, newsletters = []) {
      apiKeyOf(settings);
      const tags = tagsOf(settings);
      for (const newsletter of newsletters) tagFor(tags, newsletter);
      fieldOf(settings);
    },
    privacyFacts: () => ({
      heldIn:
        "Our mailing list is held for us by Kit, an email marketing service, which keeps your address, marked as unsubscribed, after you leave.",
    }),

    async find(address, context) {
      const tags = tagsOf(context.settings);
      const field = fieldOf(context.settings);
      const one = await lookUp(context, address);
      if (!one) return null;
      const listed = proven(one, tags, field).length ? [] : await tagsOn(context, one.id);
      return describe(one, listed, tags, field);
    },

    async exportData(address, context) {
      const one = await lookUp(context, address);
      if (!one) return null;
      return { subscriber: one, tags: (await all(context, `/subscribers/${one.id}/tags`, "tags")) ?? [] };
    },

    async activate(address, consent, context) {
      const tags = tagsOf(context.settings);
      const field = fieldOf(context.settings);
      const newsletters = Object.keys(consent);
      if (!newsletters.length) throw new Error("newsletter: nothing to subscribe to");
      const wanted = newsletters.map((newsletter) => tagFor(tags, newsletter));
      // Both looked at first, so that nobody is added where the proof or a tag could not be.
      const fields = await all(context, "/custom_fields", "custom_fields");
      if (!fields?.some((one) => (one as { key?: unknown }).key === field)) throw invalid("consent field");
      const held = await all(context, "/tags", "tags");
      if (!wanted.every((tag) => held?.some((one) => (one as { id?: unknown }).id === tag))) throw invalid("tag IDs");

      let one = await lookUp(context, address);
      if (!one) {
        // Not listed does not mean not held. Creating answers with the one Kit already has, unchanged,
        // and they have just confirmed, so they may be added.
        const made = await call(context, "POST", "/subscribers", { email_address: address });
        one = await byId(context, asSubscriber(made?.body["subscriber"]).id);
      }
      if (!one) throw unexpected();
      if (one.state !== "active") throw notActive();
      const { id } = one;
      // Read from the subscriber, not from their listed tags, so that a signup just before is not lost.
      const proof = JSON.stringify({ ...only(consentOn(one, field), [...tags.keys()]), ...consent });
      // Written and read again where it differs: the proof is kept before a tag makes them mailable.
      if (one.fields?.[field] !== proof) {
        await setField(context, one, field, proof);
        one = await byId(context, id);
      }
      if (!one) throw unexpected();
      if (one.state !== "active") throw notActive();
      if (one.fields?.[field] !== proof) throw new KitError("KitConsentNotKept", "Kit did not keep the proof of consent");
      // Kit answers each with the tag added, or already there; its list of their tags lags behind.
      for (const tag of wanted) {
        if (!(await call(context, "POST", `/tags/${tag}/subscribers/${id}`, {}))) throw invalid("tag IDs");
      }
      one = await byId(context, id);
      if (!one) throw unexpected();
      if (one.state !== "active") throw notActive();
      return describe(one, wanted, tags, field);
    },

    async unsubscribe(reference, newsletter, context) {
      const tags = tagsOf(context.settings);
      const field = fieldOf(context.settings);
      if (newsletter !== null) tagFor(tags, newsletter);
      const done = newsletter === null ? "unsubscribed-all" : "unsubscribed";
      // It goes into the URL, so only what `find` and `recipients` give.
      if (!/^[1-9]\d{0,14}$/.test(reference)) return done;
      const one = await byId(context, reference);
      if (!one) return done;
      const kept = proven(one, tags, field);
      const listed = tagged(await tagsOn(context, one.id), tags);
      const ending = newsletter === null ? [...tags.keys()] : [newsletter];
      // Someone already cancelled has nothing left, whatever a list still shows.
      const left = mailable(one) ? (kept.length ? kept : listed).filter((name) => !ending.includes(name)) : [];
      // Ending the last one, one at a time, is the same as ending all of them.
      const noneLeft = !left.length && (newsletter === null || kept.includes(newsletter) || listed.includes(newsletter));
      // The block first and the tags last, so that a run that fails part way is done again by a repeat.
      if (noneLeft && mailable(one)) await cancel(context, one.id);
      if (noneLeft || kept.some((name) => ending.includes(name))) {
        await setField(context, one, field, JSON.stringify(only(consentOn(one, field), left)));
      }
      // Taken off whether or not Kit lists the tag yet.
      for (const name of ending) await untag(context, tagFor(tags, name), one.id);
      return newsletter !== null && !noneLeft ? "unsubscribed" : "unsubscribed-all";
    },

    async suppress(address, context) {
      // One Kit does not hold is not added. One it does not list yet cannot be found to be blocked.
      const one = await lookUp(context, address);
      if (one && mailable(one)) await cancel(context, one.id);
    },

    async erase(address, context) {
      const tags = tagsOf(context.settings);
      const field = fieldOf(context.settings);
      const one = await lookUp(context, address);
      // Never reported as done: the API deletes no one, and its list may not show them yet.
      if (!one) {
        throw notDeleted(
          "Kit does not list this address, which can take some minutes: check for it in Kit's own screens, and delete it there",
        );
      }
      // What can be removed is, before saying that the rest cannot.
      if (mailable(one)) await cancel(context, one.id);
      if (one.fields?.[field]) await setField(context, one, field, "");
      for (const tag of tags.values()) await untag(context, tag, one.id);
      throw notDeleted("Kit's API cannot delete a subscriber: delete them in Kit's own screens");
    },

    async recipients(newsletter, { limit, cursor }, context) {
      const tag = tagFor(tagsOf(context.settings), newsletter);
      const field = fieldOf(context.settings);
      const size = Math.max(1, Math.min(MAX_PAGE, Math.trunc(limit) || 1));
      const after = cursor === undefined ? "" : `&after=${encodeURIComponent(cursor)}`;
      const found = await call(context, "GET", `/tags/${tag}/subscribers?status=active&per_page=${size}${after}`);
      // A tag that does not exist is a wrong setting, not an empty list.
      if (!found) throw invalid("tag IDs");
      const items = listIn(found, "subscribers")
        .map(asSubscriber)
        .filter((one) => one.state === "active")
        .map((one) => ({
          reference: String(one.id),
          address: one.email_address,
          consent: consentOn(one, field)[newsletter] ?? null,
        }));
      return { items, cursor: nextOf(found) };
    },

    async counts(newsletter, context) {
      const tag = tagFor(tagsOf(context.settings), newsletter);
      const count = async (status: string) => {
        const path = `/tags/${tag}/subscribers?status=${status}&per_page=1&include_total_count=true`;
        const found = await call(context, "GET", path);
        if (!found) throw invalid("tag IDs");
        const total = (found.body["pagination"] as { total_count?: unknown } | undefined)?.total_count;
        if (!Number.isSafeInteger(total)) throw unexpected();
        return total as number;
      };
      const listed = await count("all");
      return { listed, blocked: listed - (await count("active")) };
    },
  };
}
