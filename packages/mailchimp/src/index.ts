// Mailchimp as the holder of the list, through its Marketing API. Each newsletter is one group
// ("interest") of one audience, and a status other than "subscribed" is the block on campaigns. Nothing
// here sends email. The plugin logs an error by its `name` alone, so the name says what went wrong.
// Neither names nor messages copy text from Mailchimp, or the request's address.
import type { Consent, Contact, ContactService, ContactServiceContext } from "@cultpodcasts/emdash-newsletter";
import { createHash } from "node:crypto";

export const PACKAGE_NAME = "@cultpodcasts/emdash-newsletter-mailchimp";

/** The account's data centre is the end of its API key. */
const HOSTS = "*.api.mailchimp.com";
/** The most Mailchimp gives in one page. */
const MAX_PAGE = 1000;

/** A change or answer that did not happen, or that Mailchimp did not confirm. */
export class MailchimpError extends Error {
  constructor(
    name: string,
    message: string,
    /** Trying again later may work. Every operation here is safe to repeat. */
    readonly retryable = false,
    /** The HTTP status, if Mailchimp answered. */
    readonly status?: number,
    /** Only Mailchimp's own form, or the account's owner, can subscribe them again. */
    readonly resubscribeAtService = false,
  ) {
    super(message);
    this.name = name;
  }
}

const invalid = (what: string) =>
  new MailchimpError(`MailchimpSettingsInvalid (${what})`, `Mailchimp: check these in the plugin's settings: ${what}`);

const textOf = (settings: ContactServiceContext["settings"], key: string) => {
  const value = settings[key];
  return typeof value === "string" ? value.trim() : "";
};

function keyOf(settings: ContactServiceContext["settings"]): { key: string; host: string } {
  const key = textOf(settings, "apiKey");
  // Also keeps anything else out of the host and the header.
  const server = /^[A-Za-z0-9]+-(us\d{1,3})$/.exec(key)?.[1];
  if (!server) throw invalid("API key");
  return { key, host: `${server}.api.mailchimp.com` };
}

function idOf(settings: ContactServiceContext["settings"], key: string, what: string): string {
  const id = textOf(settings, key);
  if (!/^[A-Za-z0-9]{1,32}$/.test(id)) throw invalid(what);
  return id;
}

/** "weekly=abc123": one value for each newsletter, none used twice. */
function pairs(settings: ContactServiceContext["settings"], key: string, value: RegExp, what: string) {
  const found = new Map<string, string>();
  for (const entry of textOf(settings, key).split(",")) {
    if (!entry.trim()) continue;
    const [, newsletter, one] = /^\s*([a-z0-9-]{1,32})\s*=\s*(\S+)\s*$/.exec(entry) ?? [];
    if (!newsletter || !value.test(one!) || found.has(newsletter) || [...found.values()].includes(one!)) throw invalid(what);
    found.set(newsletter, one!);
  }
  if (!found.size) throw invalid(what);
  return found;
}

interface Setup {
  /** The audience's path. */
  list: string;
  category: string;
  /** The group of each newsletter, and the merge field its proof of consent is kept in. */
  newsletters: Map<string, { group: string; field: string }>;
}

function setupOf(settings: ContactServiceContext["settings"]): Setup {
  keyOf(settings);
  const list = `/lists/${idOf(settings, "audienceId", "audience ID")}`;
  const category = idOf(settings, "groupCategory", "group category ID");
  const groups = pairs(settings, "groups", /^[A-Za-z0-9]{1,32}$/, "group IDs");
  const fields = pairs(settings, "consentFields", /^[A-Z][A-Z0-9_]{0,9}$/, "consent fields");
  if (fields.size !== groups.size || [...groups.keys()].some((newsletter) => !fields.has(newsletter))) {
    throw invalid("consent fields");
  }
  return {
    list,
    category,
    newsletters: new Map([...groups].map(([newsletter, group]) => [newsletter, { group, field: fields.get(newsletter)! }])),
  };
}

function entryFor(setup: Setup, newsletter: string) {
  const entry = setup.newsletters.get(newsletter);
  if (!entry) throw invalid("group IDs");
  return entry;
}

const unexpected = () =>
  new MailchimpError("MailchimpUnexpectedAnswer", "Mailchimp's answer was not what its documentation gives");

/** The cause's name, never its text, which can quote the request. */
function unreachable(cause: unknown): MailchimpError {
  const name = (cause as { name?: unknown } | null)?.name;
  const kind = typeof name === "string" && /^[A-Za-z]{1,64}$/.test(name) ? ` (${name})` : "";
  return new MailchimpError(`MailchimpUnreachable${kind}`, "no answer from Mailchimp", true);
}

/** What Mailchimp calls its refusals to subscribe an address again. */
const REFUSALS: Record<string, string> = {
  "Member In Compliance State": "MailchimpComplianceState",
  "Forgotten Email Not Subscribed": "MailchimpForgotten",
};

type Method = "GET" | "POST" | "PUT" | "PATCH";
type Body = Record<string, unknown>;

/** One request. Gives null for a 404, and the parsed body, if any, for a success. */
async function call(
  { settings, fetch, signal }: ContactServiceContext,
  method: Method,
  path: string,
  body?: object,
): Promise<{ body: Body } | null> {
  const { key, host } = keyOf(settings);
  let response: Response;
  try {
    response = await fetch(`https://${host}/3.0${path}`, {
      method,
      headers: {
        accept: "application/json",
        authorization: `Bearer ${key}`,
        ...(body ? { "content-type": "application/json" } : {}),
      },
      ...(body ? { body: JSON.stringify(body) } : {}),
      signal,
    });
  } catch (cause) {
    throw unreachable(cause);
  }
  if (response.status === 404) return null;
  let text: string;
  try {
    text = await response.text();
  } catch (cause) {
    // Cut off part way: what was asked for may or may not have been done.
    throw unreachable(cause);
  }
  let parsed: Body = {};
  try {
    if (text) parsed = JSON.parse(text) as Body;
  } catch {
    // Some refusals, such as for too many requests, are not JSON.
  }
  if (response.ok) return { body: parsed };
  const { status } = response;
  const title = String(parsed?.["title"] ?? "");
  const refusal = status === 400 && Object.hasOwn(REFUSALS, title) ? REFUSALS[title]! : null;
  if (refusal) {
    throw new MailchimpError(refusal, "Mailchimp will not let its API subscribe them again", false, status, true);
  }
  const name =
    status === 401 ? "MailchimpUnauthorized" : status === 429 ? "MailchimpRateLimited" : `MailchimpHttp${status}`;
  // 401 is the key, which can be put right.
  throw new MailchimpError(name, `Mailchimp answered ${status}`, status === 401 || status === 429 || status >= 500, status);
}

interface Member {
  /** Not the address, nor worked out from it, and the API takes it in place of the address's hash. */
  contact_id: string;
  email_address: string;
  status: string;
  interests?: Record<string, boolean> | null;
  merge_fields?: Record<string, unknown> | null;
}

/** Checked, so that a changed or wrong answer is never read as "nobody" or "not blocked". */
function asMember(value: unknown): Member {
  const one = value as Partial<Member> | null;
  if (
    typeof one?.contact_id !== "string" ||
    !/^[A-Za-z0-9_-]{1,128}$/.test(one.contact_id) ||
    typeof one.status !== "string" ||
    typeof one.email_address !== "string"
  ) {
    throw unexpected();
  }
  return one as Member;
}

const hashOf = (address: string) => createHash("md5").update(address.toLowerCase()).digest("hex");

/** null if the audience does not hold them. */
async function member(context: ContactServiceContext, setup: Setup, id: string): Promise<Member | null> {
  const found = await call(context, "GET", `${setup.list}/members/${id}`);
  if (found) return asMember(found.body);
  // The same 404 answers an audience that does not exist, which is not "nobody".
  if (!(await call(context, "GET", setup.list))) throw invalid("audience ID");
  return null;
}

const TEXT_FIELD_BYTES = 255;

/** Kept as a list of values, as a text merge field holds 255 bytes at most. */
const written = ({ requestedAt, confirmedAt, source, textVersion, policyVersion }: Consent) =>
  JSON.stringify([requestedAt, confirmedAt, source, textVersion, ...(policyVersion === undefined ? [] : [policyVersion])]);

/** null where what is there is not readable as proof. */
function read(value: unknown): Consent | null {
  let kept: unknown;
  try {
    kept = JSON.parse(String(value ?? ""));
  } catch {
    return null;
  }
  if (!Array.isArray(kept) || kept.length < 4 || kept.some((one) => typeof one !== "string")) return null;
  const [requestedAt, confirmedAt, source, textVersion, policyVersion] = kept as string[];
  return {
    requestedAt: requestedAt!,
    confirmedAt: confirmedAt!,
    source: source as Consent["source"],
    textVersion: textVersion!,
    ...(policyVersion === undefined ? {} : { policyVersion }),
  };
}

const grouped = (one: Member, setup: Setup) =>
  [...setup.newsletters].filter(([, { group }]) => one.interests?.[group] === true).map(([newsletter]) => newsletter);

const consentOf = (one: Member, setup: Setup, newsletter: string) =>
  read(one.merge_fields?.[setup.newsletters.get(newsletter)!.field]);

function describe(one: Member, setup: Setup): Contact {
  const blocked = one.status !== "subscribed";
  const newsletters = blocked ? [] : grouped(one, setup);
  const consent: Record<string, Consent> = {};
  for (const newsletter of newsletters) {
    const proof = consentOf(one, setup, newsletter);
    if (proof) consent[newsletter] = proof;
  }
  return { reference: one.contact_id, newsletters, blocked, consent };
}

/** Looked at before anything is written, so that nobody is added where the proof or a group could not be. */
async function checkAudience(context: ContactServiceContext, setup: Setup, newsletters: string[]) {
  const listOf = async (path: string, name: string) => {
    const found = await call(context, "GET", `${path}?count=${MAX_PAGE}`);
    const items = found?.body[name];
    return Array.isArray(items) ? (items as Body[]) : null;
  };
  const groups = await listOf(`${setup.list}/interest-categories/${setup.category}/interests`, "interests");
  const fields = await listOf(`${setup.list}/merge-fields`, "merge_fields");
  for (const newsletter of newsletters) {
    const { group, field } = entryFor(setup, newsletter);
    if (!groups?.some((one) => one["id"] === group)) throw invalid("group IDs");
    if (!fields?.some((one) => one["tag"] === field && one["type"] === "text")) throw invalid("consent fields");
  }
}

const members = (setup: Setup, group: string, query: string) =>
  `${setup.list}/members?interest_category_id=${setup.category}&interest_ids=${group}&interest_match=any${query}`;

/** Mailchimp as the holder of the list. Not yet used by the plugin, and never tried against Mailchimp. */
export function mailchimpContactService(): ContactService {
  return {
    id: "mailchimp",
    name: "Mailchimp",
    allowedHosts: [HOSTS],
    settings: {
      apiKey: { type: "secret", label: "API key", description: "An API key of your Mailchimp account." },
      audienceId: { type: "string", label: "Audience ID" },
      groupCategory: { type: "string", label: "Group category ID" },
      groups: { type: "string", label: "Group IDs", description: 'The group for each newsletter, such as "weekly=9143cf3bd1".' },
      consentFields: {
        type: "string",
        label: "Consent fields",
        description: 'The tag of a text merge field for each newsletter\'s proof of consent, such as "weekly=CONSWEEK".',
      },
    },
    checkSettings(settings, newsletters = []) {
      const setup = setupOf(settings);
      for (const newsletter of newsletters) entryFor(setup, newsletter);
    },
    privacyFacts: () => ({
      heldIn:
        "Our mailing list is held for us by Mailchimp, an email marketing service, which keeps your address, marked as unsubscribed, after you leave.",
    }),

    async find(address, context) {
      const setup = setupOf(context.settings);
      const one = await member(context, setup, hashOf(address));
      return one && describe(one, setup);
    },

    async exportData(address, context) {
      const setup = setupOf(context.settings);
      return (await member(context, setup, hashOf(address))) as Record<string, unknown> | null;
    },

    async activate(address, consent, context) {
      const setup = setupOf(context.settings);
      const newsletters = Object.keys(consent);
      if (!newsletters.length) throw new Error("newsletter: nothing to subscribe to");
      const wanted = newsletters.map((newsletter) => entryFor(setup, newsletter));
      await checkAudience(context, setup, newsletters);

      const path = `${setup.list}/members/${hashOf(address)}`;
      const before = await member(context, setup, hashOf(address));
      const blocked = !!before && before.status !== "subscribed";
      const groups = [...setup.newsletters.values()].map(({ group }) => group);
      // The status is the whole audience's: lifting it must not make mailable what is not this site's.
      if (blocked && Object.entries(before!.interests ?? {}).some(([group, on]) => on && !groups.includes(group))) {
        throw new MailchimpError(
          "MailchimpBlockCoversOtherGroups",
          "Their unsubscribe also covers groups that are not this site's",
          false,
          undefined,
          true,
        );
      }
      // A new member is "subscribed" in no group until the proof is seen to be kept. One already held
      // keeps their status, so that a failure leaves a blocked one blocked.
      const proof = Object.fromEntries(newsletters.map((name, i) => [wanted[i]!.field, written(consent[name]!)]));
      // A longer value is cut short, so it is refused before anyone is written to.
      if (Object.values(proof).some((value) => new TextEncoder().encode(value).length > TEXT_FIELD_BYTES)) {
        throw new MailchimpError("MailchimpConsentNotKept", "The proof of consent does not fit in a merge field");
      }
      await call(context, "PUT", `${path}?skip_merge_validation=true`, {
        email_address: address,
        status_if_new: "subscribed",
        merge_fields: proof,
      });
      let one = await member(context, setup, hashOf(address));
      if (!one) throw unexpected();
      const stored = one;
      if (Object.entries(proof).some(([field, value]) => stored.merge_fields?.[field] !== value)) {
        throw new MailchimpError("MailchimpConsentNotKept", "Mailchimp did not keep the proof of consent");
      }
      // With a block to lift, the groups it was holding back, which were not just confirmed, are left.
      const confirmed = wanted.map(({ group }) => group);
      const interests = Object.fromEntries(
        groups.filter((group) => blocked || confirmed.includes(group)).map((group) => [group, confirmed.includes(group)]),
      );
      // The proof of a newsletter ended here goes with it.
      const ended = [...setup.newsletters.values()].filter(({ group }) => interests[group] === false);
      await call(context, "PATCH", `${path}?skip_merge_validation=true`, {
        interests,
        ...(ended.length ? { merge_fields: Object.fromEntries(ended.map(({ field }) => [field, ""])) } : {}),
      });
      one = await member(context, setup, hashOf(address));
      if (!one) throw unexpected();
      const set = one;
      if (groups.some((group) => group in interests && !!set.interests?.[group] !== interests[group])) throw unexpected();
      if (blocked) {
        // The last write, once all that it makes mailable is known.
        await call(context, "PATCH", `${path}?skip_merge_validation=true`, { status: "subscribed" });
        one = await member(context, setup, hashOf(address));
        if (!one) throw unexpected();
      }
      if (one.status !== "subscribed") throw new MailchimpError("MailchimpStillBlocked", "Mailchimp still blocks them", true);
      return describe(one, setup);
    },

    async unsubscribe(reference, newsletter, context) {
      const setup = setupOf(context.settings);
      const entry = newsletter === null ? null : entryFor(setup, newsletter);
      const done = newsletter === null ? "unsubscribed-all" : "unsubscribed";
      // It goes into the URL, so only what `find` and `recipients` give.
      if (!/^[A-Za-z0-9_-]{1,128}$/.test(reference)) return done;
      const one = await member(context, setup, reference);
      if (!one) return done;
      const ours = grouped(one, setup);
      const ending = newsletter === null ? ours : ours.filter((name) => name === newsletter);
      const left = ours.filter((name) => !ending.includes(name));
      // Ending the last one, one at a time, is the same as ending all of them.
      const noneLeft = !left.length && (!entry || ending.length > 0);
      const block = noneLeft && one.status === "subscribed";
      if (ending.length || block) {
        await call(context, "PATCH", `${setup.list}/members/${reference}?skip_merge_validation=true`, {
          interests: Object.fromEntries(ending.map((name) => [setup.newsletters.get(name)!.group, false])),
          merge_fields: Object.fromEntries(ending.map((name) => [setup.newsletters.get(name)!.field, ""])),
          ...(block ? { status: "unsubscribed" } : {}),
        });
      }
      return entry && left.length ? "unsubscribed" : "unsubscribed-all";
    },

    async suppress(address, context) {
      const setup = setupOf(context.settings);
      const one = await member(context, setup, hashOf(address));
      // One Mailchimp does not hold is not added, and "cleaned" or "unsubscribed" is left as it is.
      if (!one || one.status === "unsubscribed" || one.status === "cleaned") return;
      await call(context, "PATCH", `${setup.list}/members/${hashOf(address)}?skip_merge_validation=true`, {
        status: "unsubscribed",
      });
    },

    async erase(address, context) {
      const setup = setupOf(context.settings);
      // Its 404 says they are not held.
      if (await member(context, setup, hashOf(address))) {
        await call(context, "POST", `${setup.list}/members/${hashOf(address)}/actions/delete-permanent`);
      }
    },

    async recipients(newsletter, { limit, cursor }, context) {
      const setup = setupOf(context.settings);
      const { group } = entryFor(setup, newsletter);
      const offset = cursor === undefined ? 0 : Number(cursor);
      if (!Number.isSafeInteger(offset) || offset < 0) throw new Error("newsletter: not a cursor");
      const size = Math.max(1, Math.min(MAX_PAGE, Math.trunc(limit) || 1));
      // Oldest first, so that people added meanwhile come last.
      const query = `&status=subscribed&count=${size}&offset=${offset}&sort_field=timestamp_opt&sort_dir=ASC`;
      const found = await call(context, "GET", members(setup, group, query));
      if (!found) throw invalid("audience ID");
      const list = found.body["members"];
      if (!Array.isArray(list)) throw unexpected();
      const items = list
        .map(asMember)
        // Checked again here, so that a filter that is not applied sends nothing to the rest.
        .filter((one) => one.status === "subscribed" && one.interests?.[group] === true)
        .map((one) => ({
          reference: one.contact_id,
          address: one.email_address,
          consent: consentOf(one, setup, newsletter),
        }));
      return { items, cursor: list.length < size ? null : String(offset + list.length) };
    },

    async counts(newsletter, context) {
      const setup = setupOf(context.settings);
      const { group } = entryFor(setup, newsletter);
      const count = async (status: string) => {
        const found = await call(context, "GET", members(setup, group, `${status}&count=1&fields=total_items`));
        if (!found) throw invalid("audience ID");
        const total = found.body["total_items"];
        if (!Number.isSafeInteger(total)) throw unexpected();
        return total as number;
      };
      const listed = await count("");
      return { listed, blocked: listed - (await count("&status=subscribed")) };
    },
  };
}
