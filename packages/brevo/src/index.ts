// Brevo as the holder of the list, through its contacts API. Each newsletter is one Brevo list, and a
// contact's `emailBlacklisted` flag is its block on campaigns. Nothing here sends email.
// The plugin logs an error by its `name` alone, so the name says what went wrong. Neither names nor
// messages copy text from Brevo, or the request's address, which can include email addresses.
import type { Contact, ContactService, ContactServiceContext } from "@cultpodcasts/emdash-newsletter";

export const PACKAGE_NAME = "@cultpodcasts/emdash-newsletter-brevo";

const HOST = "api.brevo.com";
/** The most Brevo gives in one page of a list. */
const MAX_PAGE = 500;

/** A change or answer that did not happen, or that Brevo did not confirm. */
export class BrevoError extends Error {
  constructor(
    name: string,
    message: string,
    /** Trying again later may work. Every operation here is safe to repeat. */
    readonly retryable = false,
    /** The HTTP status, if Brevo answered. */
    readonly status?: number,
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
    // The cause's name, never its text, which can quote the request.
    const kind = cause instanceof Error && /^[A-Za-z]{1,64}$/.test(cause.name) ? ` (${cause.name})` : "";
    throw new BrevoError(`BrevoUnreachable${kind}`, "no answer from Brevo", true);
  }
  if (response.status === 404) return null;
  if (!response.ok) {
    const { status } = response;
    const name = status === 401 ? "BrevoUnauthorized" : status === 429 ? "BrevoRateLimited" : `BrevoHttp${status}`;
    // 425 is Brevo's "too early"; 401 is the key, which can be put right.
    const retryable = status === 401 || status === 425 || status === 429 || status >= 500;
    throw new BrevoError(name, `Brevo answered ${status}`, retryable, status);
  }
  return { body: await response.json().catch(() => null) };
}

interface BrevoContact {
  id: number;
  email?: string;
  emailBlacklisted: boolean;
  listIds: number[];
  listUnsubscribed?: number[] | null;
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

const describe = (contact: BrevoContact, lists: Map<string, number>): Contact => ({
  reference: String(contact.id),
  newsletters: contact.emailBlacklisted
    ? []
    : [...lists].filter(([, list]) => onList(contact, list)).map(([newsletter]) => newsletter),
  blocked: contact.emailBlacklisted,
});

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
      apiKey: { type: "secret", label: "API key", description: "An API key of your Brevo account." },
      lists: {
        type: "string",
        label: "List IDs",
        description: 'The Brevo list for each newsletter, such as "weekly=3".',
      },
    },
    checkSettings(settings) {
      apiKeyOf(settings);
      listsOf(settings);
    },
    privacyFacts: { heldIn: "Our mailing list is held for us by Brevo, a contact management service." },

    async find(address, context) {
      const lists = listsOf(context.settings);
      const contact = await contactAt(context, byAddress(address));
      return contact && describe(contact, lists);
    },

    async activate(address, newsletters, context) {
      const lists = listsOf(context.settings);
      if (!newsletters.length) throw new Error("newsletter: nothing to subscribe to");
      const listIds = newsletters.map((newsletter) => listFor(lists, newsletter));
      // Creates or updates. They have just confirmed, which ends any block on them.
      const added = await call(context, "POST", "/contacts", {
        email: address,
        listIds,
        updateEnabled: true,
        emailBlacklisted: false,
      });
      // Read back: an update answers with no body, and "subscribed" must not be claimed unseen.
      const contact = added && (await contactAt(context, byAddress(address)));
      if (!contact) throw unexpected();
      const described = describe(contact, lists);
      if (newsletters.some((newsletter) => !described.newsletters.includes(newsletter))) {
        throw new BrevoError("BrevoStillUnsubscribed", "Brevo did not subscribe them: it may hold an earlier unsubscribe");
      }
      return described;
    },

    async unsubscribe(reference, newsletter, context) {
      const lists = listsOf(context.settings);
      const list = newsletter === null ? null : listFor(lists, newsletter);
      const done = newsletter === null ? "unsubscribed-all" : "unsubscribed";
      // It goes into the URL, so only what `find` and `recipients` give.
      if (!/^[1-9]\d{0,14}$/.test(reference)) return done;
      const path = `/contacts/${reference}`;
      const contact = await contactAt(context, path);
      if (!contact) return done;
      const ours = [...lists.values()].filter((id) => contact.listIds.includes(id));
      const unlink = list === null ? ours : ours.filter((id) => id === list);
      // From everything also blocks the address, so that no campaign made in Brevo reaches it.
      const changes = {
        ...(unlink.length ? { unlinkListIds: unlink } : {}),
        ...(list === null ? { emailBlacklisted: true } : {}),
      };
      // A 404 here means they have been deleted meanwhile, which ends it just as well.
      if (Object.keys(changes).length) await call(context, "PUT", path, changes);
      if (list === null) return "unsubscribed-all";
      const left = describe(contact, lists).newsletters.filter((id) => id !== newsletter);
      return left.length ? "unsubscribed" : "unsubscribed-all";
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
        .map((contact) => ({ reference: String(contact.id), address: contact.email! }));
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
