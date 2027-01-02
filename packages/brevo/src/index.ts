// Brevo as the holder of the list, through its contacts API. Each newsletter is one Brevo list, and a
// contact's `emailBlacklisted` flag is its block on campaigns. Nothing here sends email.
// The plugin logs an error by its `name` alone, so the name says what went wrong. Neither names nor
// messages copy text from Brevo, or the request's address, which can include email addresses.
import type { Consent, Contact, ContactService, ContactServiceContext } from "@cultpodcasts/emdash-newsletter";

export const PACKAGE_NAME = "@cultpodcasts/emdash-newsletter-brevo";

const HOST = "api.brevo.com";
/** The most Brevo gives in one page of a list. */
const MAX_PAGE = 500;
/** The contact attribute, of type text, that proof of consent is kept in. */
const CONSENT_ATTRIBUTE = "NEWSLETTER_CONSENT";
/**
 * What is done to a contact once none of the site's newsletters is left: it is kept, blocked.
 * PROVISIONAL: whether to keep it blocked or delete it is the owner's open question,
 * cultpodcasts/freedomtimes#351. Only this and its use in `unsubscribe` depend on the answer.
 */
const NONE_LEFT_CHANGES = { emailBlacklisted: true };

/** A change or answer that did not happen, or that Brevo did not confirm. */
export class BrevoError extends Error {
  constructor(
    name: string,
    message: string,
    /** Trying again later may work. Every operation here is safe to repeat. */
    readonly retryable = false,
    /** The HTTP status, if Brevo answered. */
    readonly status?: number,
    /** Only Brevo's own form, or the account's owner, can subscribe them again. */
    readonly resubscribeAtService = false,
  ) {
    super(message);
    this.name = name;
  }
}

const invalid = (what: string) =>
  new BrevoError(`BrevoSettingsInvalid (${what})`, `Brevo: check these in the plugin's settings: ${what}`);

function apiKeyOf(settings: ContactServiceContext["settings"]): string {
  const value = settings["apiKey"];
  const key = typeof value === "string" ? value.trim() : "";
  // Anything else cannot go in a header, and the runtime's error about it could quote the key.
  if (!/^[\x21-\x7e]+$/.test(key)) throw invalid("API key");
  return key;
}

function attributeOf(settings: ContactServiceContext["settings"]): string {
  const value = settings["consentAttribute"];
  const name = (typeof value === "string" ? value.trim() : "") || CONSENT_ATTRIBUTE;
  if (!/^[A-Z][A-Z0-9_]{0,63}$/.test(name)) throw invalid("consent attribute");
  return name;
}

/** "weekly=3, monthly=4": which Brevo list holds each newsletter. */
function listsOf(settings: ContactServiceContext["settings"]): Map<string, number> {
  const value = settings["lists"];
  const lists = new Map<string, number>();
  for (const entry of typeof value === "string" ? value.split(",") : []) {
    if (!entry.trim()) continue;
    const [, newsletter, number] = /^\s*([a-z0-9-]{1,32})\s*=\s*([1-9]\d{0,14})\s*$/.exec(entry) ?? [];
    const list = Number(number);
    // One list for two newsletters would subscribe and unsubscribe them together.
    if (!newsletter || lists.has(newsletter) || [...lists.values()].includes(list)) throw invalid("list IDs");
    lists.set(newsletter, list);
  }
  if (!lists.size) throw invalid("list IDs");
  return lists;
}

function listFor(lists: Map<string, number>, newsletter: string): number {
  const list = lists.get(newsletter);
  if (list === undefined) throw invalid("list IDs");
  return list;
}

const unexpected = () => new BrevoError("BrevoUnexpectedAnswer", "Brevo's answer was not what its documentation gives");

/** The cause's name, never its text, which can quote the request. */
function unreachable(cause: unknown): BrevoError {
  const name = (cause as { name?: unknown } | null)?.name;
  const kind = typeof name === "string" && /^[A-Za-z]{1,64}$/.test(name) ? ` (${name})` : "";
  return new BrevoError(`BrevoUnreachable${kind}`, "no answer from Brevo", true);
}

/** One request. Gives null for a 404, and the parsed body, if any, for a success. */
async function call(
  { settings, fetch, signal }: ContactServiceContext,
  method: "GET" | "POST" | "PUT" | "DELETE",
  path: string,
  body?: object,
): Promise<{ body: unknown } | null> {
  const apiKey = apiKeyOf(settings);
  let response: Response;
  try {
    response = await fetch(`https://${HOST}/v3${path}`, {
      method,
      headers: {
        accept: "application/json",
        "api-key": apiKey,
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
    const name =
      status === 401
        ? "BrevoUnauthorized"
        : status === 429
          ? "BrevoRateLimited"
          : // Brevo's answer for a contact it will not delete, such as a registered one.
            status === 405 && method === "DELETE"
            ? "BrevoDeletionNotAllowed"
            : `BrevoHttp${status}`;
    // 425 is Brevo's "too early"; 401 is the key, which can be put right.
    const retryable = status === 401 || status === 425 || status === 429 || status >= 500;
    throw new BrevoError(name, `Brevo answered ${status}`, retryable, status);
  }
  let text: string;
  try {
    text = await response.text();
  } catch (cause) {
    // Cut off part way: what was asked for may or may not have been done.
    throw unreachable(cause);
  }
  try {
    return { body: text ? (JSON.parse(text) as unknown) : null };
  } catch {
    return { body: null };
  }
}

interface BrevoContact {
  id: number;
  email?: string;
  emailBlacklisted: boolean;
  listIds: number[];
  listUnsubscribed?: number[] | null;
  attributes?: Record<string, unknown> | null;
}

/** Checked, so that a changed or wrong answer is never read as "nobody" or "not blocked". */
function asContact(value: unknown): BrevoContact {
  const contact = value as Partial<BrevoContact> | null;
  if (!Number.isSafeInteger(contact?.id) || typeof contact!.emailBlacklisted !== "boolean" || !Array.isArray(contact!.listIds)) {
    throw unexpected();
  }
  return contact as BrevoContact;
}

/** Whether campaigns to this list reach the contact. */
const onList = (contact: BrevoContact, list: number) =>
  contact.listIds.includes(list) && !contact.listUnsubscribed?.includes(list);

/** The proof kept on a contact. What is not readable as proof is left out. */
function consentOn(contact: BrevoContact, attribute: string): Record<string, Consent> {
  let kept: unknown;
  try {
    kept = JSON.parse(String(contact.attributes?.[attribute] ?? "{}"));
  } catch {
    return {};
  }
  return Object.fromEntries(
    Object.entries((kept ?? {}) as Record<string, Consent>).filter(([, one]) => typeof one?.confirmedAt === "string"),
  );
}

const only = (consent: Record<string, Consent>, newsletters: string[]) =>
  Object.fromEntries(Object.entries(consent).filter(([newsletter]) => newsletters.includes(newsletter)));

function describe(contact: BrevoContact, lists: Map<string, number>, attribute: string): Contact {
  const newsletters = contact.emailBlacklisted
    ? []
    : [...lists].filter(([, list]) => onList(contact, list)).map(([newsletter]) => newsletter);
  return {
    reference: String(contact.id),
    newsletters,
    blocked: contact.emailBlacklisted,
    consent: only(consentOn(contact, attribute), newsletters),
  };
}

/**
 * Refuses, before anything is written or a block cleared, what must not be done through the API: to
 * undo an unsubscribe Brevo holds for a list, or to clear a block that also holds back lists that are
 * not this site's.
 */
function refuse(contact: BrevoContact, requested: number[], lists: Map<string, number>) {
  const no = (name: string, message: string) => new BrevoError(name, message, false, undefined, true);
  if (requested.some((list) => contact.listUnsubscribed?.includes(list))) {
    throw no("BrevoStillUnsubscribed", "Brevo holds an earlier unsubscribe from this list");
  }
  const ours = [...lists.values()];
  if (contact.emailBlacklisted && contact.listIds.some((list) => !ours.includes(list) && onList(contact, list))) {
    throw no("BrevoBlockCoversOtherLists", "Brevo's block on them also covers lists that are not this site's");
  }
}

const byAddress = (address: string) => `/contacts/${encodeURIComponent(address)}?identifierType=email_id`;

async function contactAt(context: ContactServiceContext, path: string): Promise<BrevoContact | null> {
  const found = await call(context, "GET", path);
  return found && asContact(found.body);
}

/** Brevo as the holder of the list. Not yet used by the plugin, and never tried against Brevo. */
export function brevoContactService(): ContactService {
  return {
    id: "brevo",
    name: "Brevo",
    allowedHosts: [HOST],
    settings: {
      consentAttribute: {
        type: "string",
        label: "Consent attribute",
        description: `A text contact attribute you have made in Brevo, for proof of consent. Empty means "${CONSENT_ATTRIBUTE}".`,
      },
      apiKey: { type: "secret", label: "API key", description: "An API key of your Brevo account." },
      lists: {
        type: "string",
        label: "List IDs",
        description: 'The Brevo list for each newsletter, such as "weekly=3".',
      },
    },
    checkSettings(settings, newsletters = []) {
      apiKeyOf(settings);
      const lists = listsOf(settings);
      for (const newsletter of newsletters) listFor(lists, newsletter);
      attributeOf(settings);
    },
    privacyFacts: () => ({ heldIn: "Our mailing list is held for us by Brevo, a contact management service." }),

    async find(address, context) {
      const lists = listsOf(context.settings);
      const attribute = attributeOf(context.settings);
      const contact = await contactAt(context, byAddress(address));
      return contact && describe(contact, lists, attribute);
    },

    async exportData(address, context) {
      const found = await call(context, "GET", byAddress(address));
      return found && (asContact(found.body) as unknown as Record<string, unknown>);
    },

    async activate(address, consent, context) {
      const lists = listsOf(context.settings);
      const attribute = attributeOf(context.settings);
      const newsletters = Object.keys(consent);
      if (!newsletters.length) throw new Error("newsletter: nothing to subscribe to");
      const listIds = newsletters.map((newsletter) => listFor(lists, newsletter));
      // Brevo ignores an attribute it does not have, which would lose the proof.
      const defined = await call(context, "GET", "/contacts/attributes");
      const attributes = (defined?.body as { attributes?: unknown } | null)?.attributes;
      if (!Array.isArray(attributes)) throw unexpected();
      if (!attributes.some((one) => one?.name === attribute && one.category === "normal" && one.type === "text")) {
        throw invalid("consent attribute");
      }

      const before = await contactAt(context, byAddress(address));
      const blocked = before?.emailBlacklisted ?? false;
      if (before) refuse(before, listIds, lists);
      // A block may be all that holds back their other newsletters, which they have not just confirmed.
      const unlink = blocked ? [...lists.values()].filter((id) => !listIds.includes(id) && before!.listIds.includes(id)) : [];
      const earlier = before && !blocked ? only(consentOn(before, attribute), describe(before, lists, attribute).newsletters) : {};
      const proof = JSON.stringify({ ...earlier, ...consent });
      const changes = { listIds, attributes: { [attribute]: proof } };
      // First everything but the block, so that a failure here leaves a blocked contact blocked.
      const written = before
        ? await call(context, "PUT", `/contacts/${before.id}`, {
            ...changes,
            ...(unlink.length ? { unlinkListIds: unlink } : {}),
          })
        : await call(context, "POST", "/contacts", { email: address, ...changes, updateEnabled: true });
      // Read back: a write answers with no body, and "subscribed" must not be claimed unseen.
      let contact = written && (await contactAt(context, byAddress(address)));
      if (!contact) throw unexpected();
      refuse(contact, listIds, lists);
      const stored = contact;
      if (listIds.some((id) => !stored.listIds.includes(id)) || unlink.some((id) => stored.listIds.includes(id))) {
        throw unexpected();
      }
      if (stored.attributes?.[attribute] !== proof) {
        // Taken off the lists this put them on, and any asked for with no proof at all, such as by a
        // run whose undoing failed: no campaign may reach them without proof.
        const kept = consentOn(stored, attribute);
        const off = listIds.filter((id, i) => !before?.listIds.includes(id) || !kept[newsletters[i]!]);
        if (off.length) await call(context, "PUT", `/contacts/${stored.id}`, { unlinkListIds: off });
        throw new BrevoError("BrevoConsentNotKept", "Brevo did not keep the proof of consent");
      }
      if (blocked) {
        // They have just confirmed. The last write, once all that it makes mailable is known.
        await call(context, "PUT", `/contacts/${contact.id}`, { emailBlacklisted: false });
        contact = await contactAt(context, byAddress(address));
        if (!contact) throw unexpected();
      }
      if (contact.emailBlacklisted) throw new BrevoError("BrevoStillBlocked", "Brevo still blocks them", true);
      return describe(contact, lists, attribute);
    },

    async unsubscribe(reference, newsletter, context) {
      const lists = listsOf(context.settings);
      const attribute = attributeOf(context.settings);
      const list = newsletter === null ? null : listFor(lists, newsletter);
      const done = newsletter === null ? "unsubscribed-all" : "unsubscribed";
      // It goes into the URL, so only what `find` and `recipients` give.
      if (!/^[1-9]\d{0,14}$/.test(reference)) return done;
      const path = `/contacts/${reference}`;
      const contact = await contactAt(context, path);
      if (!contact) return done;
      const ours = [...lists.values()].filter((id) => contact.listIds.includes(id));
      const unlink = list === null ? ours : ours.filter((id) => id === list);
      const left = [...lists].filter(([, id]) => ours.includes(id) && !unlink.includes(id) && onList(contact, id));
      // Ending the last one, one at a time, is the same as ending all of them.
      const noneLeft = !left.length && (list === null || unlink.length > 0);
      if (unlink.length || noneLeft) {
        const kept = only(consentOn(contact, attribute), left.map(([id]) => id));
        // A 404 here means they have been deleted meanwhile, which ends it just as well.
        await call(context, "PUT", path, {
          ...(unlink.length ? { unlinkListIds: unlink } : {}),
          attributes: { [attribute]: JSON.stringify(kept) },
          ...(noneLeft ? NONE_LEFT_CHANGES : {}),
        });
      }
      return list !== null && left.length ? "unsubscribed" : "unsubscribed-all";
    },

    async suppress(address, context) {
      // 404: not held, and left that way rather than sending Brevo a new address.
      await call(context, "PUT", byAddress(address), { emailBlacklisted: true });
    },

    async erase(address, context) {
      await call(context, "DELETE", byAddress(address));
    },

    async recipients(newsletter, { limit, cursor }, context) {
      const list = listFor(listsOf(context.settings), newsletter);
      const attribute = attributeOf(context.settings);
      const offset = cursor === undefined ? 0 : Number(cursor);
      if (!Number.isSafeInteger(offset) || offset < 0) throw new Error("newsletter: not a cursor");
      const size = Math.max(1, Math.min(MAX_PAGE, Math.trunc(limit) || 1));
      // Oldest first, so that people added meanwhile come last.
      const found = await call(context, "GET", `/contacts/lists/${list}/contacts?limit=${size}&offset=${offset}&sort=asc`);
      // A list that does not exist is a wrong setting, not an empty one.
      if (!found) throw invalid("list IDs");
      const contacts = (found.body as { contacts?: unknown } | null)?.contacts;
      if (!Array.isArray(contacts)) throw unexpected();
      const items = contacts
        .map(asContact)
        .filter((contact) => !contact.emailBlacklisted && !contact.listUnsubscribed?.includes(list) && contact.email)
        .map((contact) => ({
          reference: String(contact.id),
          address: contact.email!,
          consent: consentOn(contact, attribute)[newsletter] ?? null,
        }));
      return { items, cursor: contacts.length < size ? null : String(offset + contacts.length) };
    },

    async counts(newsletter, context) {
      const list = listFor(listsOf(context.settings), newsletter);
      const found = await call(context, "GET", `/contacts/lists/${list}`);
      if (!found) throw invalid("list IDs");
      const { uniqueSubscribers, totalBlacklisted } = (found.body ?? {}) as Record<string, unknown>;
      if (!Number.isSafeInteger(uniqueSubscribers) || !Number.isSafeInteger(totalBlacklisted)) throw unexpected();
      return { listed: uniqueSubscribers as number, blocked: totalBlacklisted as number };
    },
  };
}
