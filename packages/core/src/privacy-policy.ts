/**
 * The newsletter's part of a site's privacy policy, written from the current options and settings.
 *
 * Every sentence has to be true of this code. What the code cannot know, such as where a database
 * is, how long backups are kept or what an email service does with its own records, is said only if
 * the site supplies it (the `privacy` option) or the part concerned declares it, and is otherwise
 * left out.
 *
 * The result is plain headings, paragraphs and lists, so that a site can set it in its own policy.
 * Each distinct text is a version, kept so that the one recorded with a consent can be read again.
 */
import type { PluginContext, StorageCollection } from "emdash";
import { sha256 } from "./crypto.js";
import type { ResolvedOptions } from "./options.js";
import { RESTORE_KEPT_DAYS } from "./restore-record.js";
import { DELIVERY_KEPT_DAYS } from "./send.js";
import { chosenTransport, type SignupConfig } from "./signup.js";
import { DAY_MS, HOUR_MS, MAX_PENDING_MS } from "./subscribers.js";
import type { SubscriberFacts } from "./subscriber-provider.js";
import type { EmailTransport, TransportPrivacyFacts } from "./transport.js";

export type PolicyBlock =
  /** `link`, if there, goes straight after the text. */
  | { type: "paragraph"; text: string; link?: { url: string; label: string } }
  | { type: "list"; items: string[] };

export interface PolicySection {
  /** Stable, for anchors and for a site that places sections one by one. */
  id: string;
  heading: string;
  blocks: PolicyBlock[];
}

export interface PrivacyPolicy {
  /** Changes whenever any of the text does. Saved with each consent confirmed while it applied. */
  version: string;
  /** When this text became the current one, ISO 8601. */
  updatedAt: string;
  sections: PolicySection[];
}

/** One stored version, or under {@link CURRENT} which one applies now. */
export type PolicyDocument = { sections: PolicySection[]; createdAt: string } | { version: string; updatedAt: string };

export const POLICY_INDEXES: string[] = [];
const CURRENT = "current";
export const VERSION_PATTERN = /^[a-f0-9]{16}$/;
/** What the UK regulator says about keeping a note of who is not to be emailed (cultpodcasts/freedomtimes#318). */
const SUPPRESSION_GUIDANCE = {
  url: "https://ico.org.uk/for-organisations/direct-marketing-and-privacy-and-electronic-communications/direct-marketing-guidance/respect-peoples-preferences",
  label: "ICO guidance: Respect people's preferences",
};

/** Whether `privacy.contact` holds an email address, rather than, say, the address of a web form. */
const EMAIL_IN_TEXT = /[^\s@/]+@[^\s@/]+\.[^\s@/]+/;

const paragraph = (...sentences: (string | false | undefined)[]): Extract<PolicyBlock, { type: "paragraph" }> => ({
  type: "paragraph",
  text: sentences.filter(Boolean).join(" "),
});
const list = (...items: (string | false | undefined)[]): PolicyBlock => ({
  type: "list",
  items: items.filter((item): item is string => !!item),
});
const names = (all: string[]) => (all.length < 2 ? all.join("") : `${all.slice(0, -1).join(", ")} and ${all.at(-1)}`);

export interface PolicyFacts {
  options: ResolvedOptions;
  subscribers: SubscriberFacts;
  /** Set when unsubscribes and erasures are also recorded elsewhere, for restores: what is known of where. */
  restoreRecord?: { dataLocation?: string; backupRetention?: string };
  /** The transport that sends, or none while none is chosen. */
  email?: { id: string; name: string; facts: TransportPrivacyFacts; reports: boolean };
}

export function policySections({ options, subscribers, restoreRecord, email }: PolicyFacts): PolicySection[] {
  const { privacy, newsletters, confirmHours } = options;
  const supplied = email ? privacy.emailServices?.[email.id] : undefined;
  const service = email?.name;
  const trackingOff = email?.facts.tracking === "off" || supplied?.trackingOff === true;
  const days = Math.ceil(MAX_PENDING_MS / DAY_MS);
  // No link outlasts its request (builtin-subscribers.ts), and a repeated request's link lasts less.
  const hours = Math.min(confirmHours, Math.floor(MAX_PENDING_MS / HOUR_MS));
  const { separate, service: holder } = subscribers;
  // `privacy.dataLocation` and `backupRetention` are about the site's database, which is not the
  // only one when the list has its own.
  const backups = separate
    ? [
        "Backups of these databases may still hold your details after they are deleted from the mailing list.",
        separate.backupRetention && `Backups of the mailing list database are kept for ${separate.backupRetention}.`,
        privacy.backupRetention && `Backups of this website's database are kept for ${privacy.backupRetention}.`,
      ]
    : [
        "Backups of our database may still hold your details after they are deleted from the mailing list.",
        privacy.backupRetention && `Backups are kept for ${privacy.backupRetention}.`,
      ];

  const sections: PolicySection[] = [
    {
      id: "newsletter-information",
      heading: "Email newsletters",
      blocks: [
        paragraph(
          `If you sign up to ${names(newsletters.map(({ name }) => name))}, we email you a link, and you are subscribed only after you press the confirmation button on the page it opens.`,
          "We keep:",
        ),
        list(
          "your email address, stored encrypted;",
          "a code calculated from your address with a secret key, used to find your record;",
          "when your address was first recorded;",
          "which newsletters you chose, when you asked for and confirmed each, whether the request was sent as a web form or as data (JSON), and which versions of the signup wording and of this privacy information applied;",
          "what is needed to make your confirmation link work and to limit repeat emails, including when we recently emailed you;",
          "for each newsletter we send, whether it was sent to you, when, and if it failed, the type of error.",
        ),
        paragraph(
          "Our mailing list holds no names or IP addresses.",
          "The servers that run this website may record your IP address and the links you open in their own logs.",
          "The pictures in our newsletters are attached to each email, so showing them fetches nothing from this website. Where a newsletter has too many to attach, the rest load from this website when you open it, and our servers may record that as they do a visit.",
          !!email &&
            (trackingOff
              ? "We do not track whether you open our emails or which links you click."
              : `We add no tracking of our own to our emails. Whether ${service} records that you opened an email or clicked a link depends on how our account there is set up.`),
        ),
      ],
    },
    {
      id: "newsletter-providers",
      heading: "Who holds the mailing list and sends the emails",
      blocks: [
        paragraph(
          subscribers.heldIn,
          ...(separate
            ? [
                separate.dataLocation && `The mailing list database is held in ${separate.dataLocation}.`,
                separate.holdsRecords
                  ? "The records of which newsletters were sent to you are kept in the same database as the mailing list."
                  : "The records of which newsletters were sent to you are kept in this website's own database.",
                privacy.dataLocation && `This website's database is held in ${privacy.dataLocation}.`,
              ]
            : [privacy.dataLocation && `That database is held in ${privacy.dataLocation}.`]),
        ),
        // Only what the site says: the code cannot know where its services send what they hold.
        ...(privacy.transferCountries
          ? [
              paragraph(
                `Your personal information is sent to ${privacy.transferCountries}.`,
                privacy.transferSafeguards && `It is protected there by ${privacy.transferSafeguards}.`,
              ),
            ]
          : []),
        ...(email
          ? [
              paragraph(
                `Our emails are sent through ${service}, which receives your email address and the contents of each email we send you, including any unsubscribe links in them.`,
                email.facts.region && `We send through its ${email.facts.region} region.`,
                supplied?.location && `${service} processes this information in ${supplied.location}.`,
                supplied?.retention
                  ? `${service} keeps its own records of those emails for ${supplied.retention}.`
                  : `What ${service} records about those emails, and for how long, is governed by its own terms.`,
                email.reports &&
                  `If ${service} tells us that your address cannot receive email, that you marked a message as spam or that you unsubscribed there, we stop emailing you.`,
              ),
            ]
          : []),
      ],
    },
    {
      id: "newsletter-retention",
      heading: "How long we keep newsletter information",
      blocks: [
        list(
          `A request to subscribe that you do not confirm is deleted within ${days} days. The confirmation link works for at most ${hours} ${hours === 1 ? "hour" : "hours"}.`,
          "While you are subscribed, we keep your details until you unsubscribe or we remove you.",
          "If you unsubscribe from all newsletters, or we remove you, we delete your address and the rest of your mailing list entry, and keep the code calculated from your address, a label for the secret key used and a note not to email you. We keep these without a set time limit, and email you again only if someone signs your address up again: then we send a confirmation email, and you stay unsubscribed unless you confirm.",
          `When you unsubscribe, we also delete our records of which finished newsletters were sent to you, for the newsletters you left; this may not happen at once. For a newsletter still being sent, or whose sending is paused or was cancelled, we keep which one it was and whether it reached you, without the time, so that you are not sent it twice. That record is deleted if the sending later finishes, or ${DELIVERY_KEPT_DAYS} days or more after it is cancelled. While the sending is paused it can be kept without a set time limit.`,
          "If your address is reported as unable to receive email, or a message as spam, we delete your address and keep the code, with the reason. The report itself does not delete our records of which newsletters were sent to you; you can ask us to erase them.",
          `We delete the records of who a newsletter was sent to ${DELIVERY_KEPT_DAYS} days after it has finished sending, or after its sending is cancelled; this may not happen at once. While it is still being sent, or if its sending is paused, they are kept with no set time limit.`,
          "We keep a copy of each newsletter we send, with no set time limit. These copies contain no subscriber's address.",
          backups.filter(Boolean).join(" "),
          !!restoreRecord &&
            `So that it can be done again after a backup is restored, we also note in a separate database each unsubscribe, erasure, and report that an address cannot receive email or that a message was spam: the code calculated from your address, a label for the secret key used, which of these it was, the newsletter if only one, and the date, but not your address. A note is deleted after ${RESTORE_KEPT_DAYS} days; this may not happen at once.`,
          restoreRecord?.dataLocation && `That separate database is held in ${restoreRecord.dataLocation}.`,
          restoreRecord?.backupRetention && `Backups of it are kept for ${restoreRecord.backupRetention}.`,
        ),
        {
          ...paragraph(
            "What we keep of an address that has unsubscribed from all newsletters, or been erased or removed, so that we do not email it, is a minimal suppression record: the code calculated from the address and the notes described above, not the address itself, unless that address is signed up again: then we keep it too until the request is confirmed or deleted.",
            "The UK Information Commissioner's Office says that such a record should hold only what is needed, and that there is no automatic right to be removed from a suppression list.",
          ),
          link: SUPPRESSION_GUIDANCE,
        },
      ],
    },
    {
      id: "newsletter-choices",
      heading: "Unsubscribing, access and erasure",
      blocks: [
        paragraph(
          "Each newsletter we send has links to unsubscribe from it or from all of our newsletters. You do not need to sign in.",
          "You can also ask us for a copy of the information we hold about your address, or ask us to erase it.",
          privacy.contact && `To ask, contact ${privacy.contact}.`,
          // Not said to be by email where the site gives no email address to write to.
          privacy.contact && EMAIL_IN_TEXT.test(privacy.contact)
            ? "Make your request by email from the address you signed up with: we use that address to check that the request is yours."
            : "We use the address you signed up with to check that a request is yours.",
        ),
        paragraph("Erasing your information does not remove:"),
        list(
          "the code calculated from your address, with any note that it could not receive email or reported spam;",
          "the limited record of a newsletter that has not finished sending, described above;",
          "database backups;",
          !!restoreRecord && `the note kept for ${RESTORE_KEPT_DAYS} days in case a backup is restored;`,
          `what ${service ?? "our email service"} holds, the servers' own logs, or emails already in your mailbox.`,
        ),
      ],
    },
  ];
  return holder ? sections.map((section) => atContactService(section, holder, subscribers.heldIn, options, email)) : sections;
}

/** What differs where a contact service holds the list (contact-list.ts). */
function atContactService(
  section: PolicySection,
  { name, location, agreement }: NonNullable<SubscriberFacts["service"]>,
  heldIn: string,
  { confirmHours }: ResolvedOptions,
  email: PolicyFacts["email"],
): PolicySection {
  const blocks = [...section.blocks];
  if (section.id === "newsletter-information") {
    const [intro, , more] = blocks as Extract<PolicyBlock, { type: "paragraph" }>[];
    return {
      ...section,
      blocks: [
        intro!,
        list(
          "until you confirm: a code calculated from your address with a secret key, and when we emailed you. Your address and what you chose are carried, encrypted, in the link we send you;",
          `once you confirm, ${name} is given your email address and, for each newsletter, when you asked for and confirmed it, whether the request was sent as a web form or as data (JSON), and which versions of the signup wording and of this privacy information applied;`,
          "for each newsletter we send, whether it was sent to you, when, and if it failed, the type of error, against the reference the service gives you.",
        ),
        paragraph(
          "We give the service no name or IP address.",
          more!.text.replace("Our mailing list holds no names or IP addresses. ", ""),
        ),
      ],
    };
  }
  if (section.id === "newsletter-providers") {
    blocks[0] = paragraph(
      heldIn,
      location && `${name} holds this information in ${location}.`,
      agreement,
    );
    return { ...section, blocks };
  }
  if (section.id === "newsletter-retention") {
    const [kept, suppression] = blocks as [Extract<PolicyBlock, { type: "list" }>, PolicyBlock];
    const hours = Math.min(confirmHours, Math.floor(MAX_PENDING_MS / HOUR_MS));
    const items = kept.items.map((item) => {
      if (item.startsWith("A request to subscribe")) {
        return `A request to subscribe that you do not confirm leaves only the code and the times, which are deleted within ${Math.ceil(MAX_PENDING_MS / DAY_MS)} days. The confirmation link works for at most ${hours} ${hours === 1 ? "hour" : "hours"}.`;
      }
      if (item.startsWith("While you are subscribed")) {
        return `While you are subscribed, ${name} keeps your details until you unsubscribe or we remove you.`;
      }
      if (item.startsWith("If you unsubscribe from all")) {
        return `If you unsubscribe from all newsletters, or we remove you, ${name} keeps your address, marked as not to be emailed, with no set time limit unless it is erased, and you are emailed again only if someone signs your address up again: then we send a confirmation email, and you stay unsubscribed unless you confirm.`;
      }
      if (item.startsWith("When you unsubscribe")) {
        return `${item} So that an earlier confirmation link stops working, we also note the reference the service gives you, and when you unsubscribed, for ${Math.ceil(MAX_PENDING_MS / DAY_MS)} days.`;
      }
      if (item.startsWith("If your address is reported")) {
        return `If your address is reported as unable to receive email, or a message as spam, we keep the code, with the reason, and ${name} keeps your address marked as not to be emailed. The report itself does not delete our records of which newsletters were sent to you; you can ask us to erase them.`;
      }
      return item;
    });
    const record = {
      ...paragraph(
        `If we remove you, erase your information while you are on the list, or learn from our email service that you unsubscribed, we also keep the code calculated from your address with a note not to email it. We keep the code too where your address is reported as unable to receive email, or a message as spam.`,
        "The UK Information Commissioner's Office says that such a record should hold only what is needed, and that there is no automatic right to be removed from a suppression list.",
      ),
      link: (suppression as Extract<PolicyBlock, { type: "paragraph" }>).link!,
    };
    return { ...section, blocks: [{ type: "list", items }, record] };
  }
  const [intro, , remaining] = blocks as [PolicyBlock, PolicyBlock, Extract<PolicyBlock, { type: "list" }>];
  return {
    ...section,
    blocks: [
      intro,
      paragraph(
        `If you ask us to erase your information, we ask ${name} to delete it, after which it no longer keeps your address. Where ${name} does not let us, or cannot confirm that it has, your address stays there, marked as not to be emailed where it can be, until we delete it in its own screens. Erasing does not remove:`,
      ),
      list(...remaining.items.filter((item) => !item.startsWith("what "))),
      paragraph(`It also does not remove what ${email?.name ?? "our email service"} holds, the servers' own logs, or emails already in your mailbox.`),
    ],
  };
}

/** How long things are kept, as the text says it, for one person's copy of their data (Swiss FADP art. 25). */
export async function retentionStatements(ctx: PluginContext, config: SignupConfig): Promise<string[]> {
  const sections = policySections(await factsFor(ctx, config));
  const { blocks } = sections.find(({ id }) => id === "newsletter-retention")!;
  return blocks.flatMap((block) => (block.type === "list" ? block.items : [block.text]));
}

async function factsFor(ctx: PluginContext, config: SignupConfig): Promise<PolicyFacts> {
  const facts: PolicyFacts = {
    options: config.options,
    subscribers: await config.subscriberFacts(ctx),
    ...(config.restoreRecord ? { restoreRecord: config.restoreRecord.privacyFacts ?? {} } : {}),
  };
  const transport = await chosenTransport(ctx, config);
  if (!transport) return facts;
  const { id, name } = transport;
  return {
    ...facts,
    email: { id, name, reports: await actsOnReports(ctx, transport), facts: await transportFacts(ctx, transport) },
  };
}

/** Reports are refused until the settings that authenticate them are filled in. */
async function actsOnReports(ctx: PluginContext, transport: EmailTransport): Promise<boolean> {
  if (!transport.webhook) return false;
  for (const key of transport.webhookSettings ?? []) {
    if (!(await ctx.settings.get(`${transport.id}_${key}`))) return false;
  }
  return true;
}

/** The transport is given its settings except the secrets, which have no place in a public text. */
async function transportFacts(ctx: PluginContext, transport: EmailTransport): Promise<TransportPrivacyFacts> {
  if (!transport.privacyFacts) return {};
  const settings: Record<string, unknown> = {};
  for (const [key, field] of Object.entries(transport.settings ?? {})) {
    if (field.type !== "secret") settings[key] = await ctx.settings.get(`${transport.id}_${key}`);
  }
  return transport.privacyFacts(settings);
}

const policiesOf = (ctx: PluginContext) => ctx.storage["policies"] as StorageCollection<PolicyDocument>;

/** The text that applies now. Stored when it is new, with the time, which is its last-updated date. */
export async function currentPolicy(ctx: PluginContext, config: SignupConfig): Promise<PrivacyPolicy> {
  const sections = policySections(await factsFor(ctx, config));
  const version = (await sha256(JSON.stringify(sections))).slice(0, 16);
  const policies = policiesOf(ctx);
  for (let attempt = 0; attempt < 3; attempt++) {
    const current = await policies.getVersioned(CURRENT);
    const held = current?.value as { version: string; updatedAt: string } | undefined;
    if (held?.version === version) return { version, updatedAt: held.updatedAt, sections };
    const updatedAt = new Date(config.now()).toISOString();
    // The text first, so that the current version can always be read. One seen before is left as it is.
    await policies.compareAndSet(version, null, { sections, createdAt: updatedAt });
    if ((await policies.compareAndSet(CURRENT, current?.revision ?? null, { version, updatedAt })).applied) {
      return { version, updatedAt, sections };
    }
  }
  throw new Error("newsletter: the privacy text could not be recorded");
}

/** An earlier text, such as the one a consent record names, or null. `createdAt` is when it first applied. */
export async function policyVersion(ctx: PluginContext, version: string) {
  if (!VERSION_PATTERN.test(version)) return null;
  const found = (await policiesOf(ctx).get(version)) as { sections: PolicySection[]; createdAt: string } | null;
  return found ? { version, createdAt: found.createdAt, sections: found.sections } : null;
}
