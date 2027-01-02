/**
 * The admin's Subscribers page (EmDash Block Kit): who is on the list, what is held about one
 * address, and removing it. Removal is the same as the person unsubscribing from everything, so no
 * admin can undo it. Nothing here adds or confirms anyone, and no address that unsubscribed, bounced
 * or complained is listed. It is served by the plugin's private `admin` route, like the Round-up
 * page. Addresses travel in request and response bodies only, and are never logged. An admin can
 * also show one person's data to copy (access and export requests), and erase it: removal plus
 * their delivery records (person.ts).
 * Anyone but a signed-in person (see caller.ts) is shown the counts and can do nothing else.
 */
import type { RouteContext } from "emdash";
import { banner, record, type Block } from "./blocks.js";
import type { AtService } from "./contact-list.js";
import type { DeliveryRecords } from "./delivery-records.js";
import type { MoveStatus } from "./external-store.js";
import type { Side } from "./move.js";
import { COUNTS_ONLY, isSignedInPerson } from "./caller.js";
import type { ResolvedOptions } from "./options.js";
import { retentionStatements } from "./privacy-policy.js";
import { recordAddress, type RestoreKind } from "./restore-record.js";
import { cleanupsWaiting, eraseAll, forgetAddress, roundupsSentTo, type Erased } from "./person.js";
import { DELIVERY_KEPT_DAYS } from "./send.js";
import { errorName, normaliseEmail, type SignupConfig } from "./signup.js";
import type { Counts, Held, SubscriberProvider } from "./subscriber-provider.js";
import { openVaults, type Vault } from "./vault.js";

export const SUBSCRIBERS_PAGE = { path: "/subscribers", label: "Subscribers" };

const PAGE_SIZE = 25;

type Response = { blocks: Block[]; toast?: { type: "success" | "error"; message: string } };

const HEADER: Block = { type: "header", text: "Subscribers" };
const LOOKUP: Block = {
  type: "form",
  fields: [{ type: "text_input", action_id: "address", label: "Email address" }],
  submit: { label: "Look up", action_id: "lookup" },
};
const BACK_BUTTON = { type: "button", action_id: "back", label: "Back to the list" };
const BACK: Block = { type: "actions", elements: [BACK_BUTTON] };
/** Block Kit takes at most 64 KiB in one string; this leaves room for characters of up to 4 bytes. */
const PART_LENGTH = 16_000;

const day = (time: string) => time.slice(0, 10) || "Not known";

const stats = ({ confirmed, unconfirmed, notEmailed }: Counts): Block => ({
  type: "stats",
  items: [
    { label: "Confirmed", value: confirmed },
    { label: "Not confirmed yet", value: unconfirmed },
    { label: "Not emailed", value: notEmailed },
  ],
});

const nameOf = (id: string, { newsletters }: ResolvedOptions) => newsletters.find((n) => n.id === id)?.name ?? id;

const isConfirmed = ({ subscriptions }: Held) => Object.keys(subscriptions).length > 0;

/** With a contact service the counts are its own, a newsletter at a time. */
async function serviceStats(service: AtService, { newsletters }: ResolvedOptions): Promise<Block> {
  const items = await Promise.all(
    newsletters.map(async ({ id, name }) => {
      const { listed, blocked } = await service.counts(id);
      return [
        { label: `${name}: listed`, value: listed },
        { label: `${name}: blocked`, value: blocked },
      ];
    }),
  );
  return { type: "stats", items: items.flat() };
}

const countsOf = async (subscribers: SubscriberProvider, options: ResolvedOptions, service: AtService | null) =>
  service ? serviceStats(service, options) : stats(await subscribers.counts());

/** The newsletters of one row, saying which are still waiting. */
function newslettersOf({ subscriptions, pending, unproven = [] }: Held, options: ResolvedOptions): string {
  const waiting = Object.keys(pending).filter((id) => !subscriptions[id]);
  return [
    ...Object.keys(subscriptions).map((id) => nameOf(id, options)),
    ...waiting.map((id) => `${nameOf(id, options)} (not confirmed)`),
    ...unproven.map((id) => `${nameOf(id, options)} (no proof of consent)`),
  ].join(", ");
}

async function list(
  subscribers: SubscriberProvider,
  options: ResolvedOptions,
  service: AtService | null,
  cursor?: string,
): Promise<Response> {
  const [counts, { items, cursor: next }] = await Promise.all([
    countsOf(subscribers, options, service),
    subscribers.list({ limit: PAGE_SIZE, ...(cursor ? { cursor } : {}) }),
  ]);
  const unreadable = items.some(({ address }) => address === null);
  return {
    blocks: [
      HEADER,
      counts,
      {
        type: "context",
        text: service
          ? `${service.name} holds the list, and this shows one newsletter's at a time. Someone with no proof of consent, such as one added at ${service.name}, is not sent newsletters. Admins cannot add anyone here: people sign up and confirm for themselves.`
          : "Newest first. Addresses that unsubscribed, bounced or complained are not listed: look one up on the Suppressions page. Admins cannot add anyone: people sign up and confirm for themselves.",
      },
      ...(unreadable
        ? [banner("Some addresses cannot be read", "The key they were stored under is not in EMDASH_ENCRYPTION_KEY.")]
        : []),
      LOOKUP,
      {
        type: "table",
        page_action_id: "page",
        ...(next ? { next_cursor: next } : {}),
        empty_text: cursor ? "No more subscribers." : "Nobody is on the list yet.",
        columns: [
          { key: "address", label: "Email address" },
          { key: "status", label: "Status", format: "badge" },
          { key: "newsletters", label: "Newsletters" },
          { key: "since", label: "Since" },
          { key: "view", label: "", format: "element" },
        ],
        rows: items.map((held) => ({
          address: held.address ?? "Cannot be read",
          status: isConfirmed(held) ? "Confirmed" : held.unproven?.length ? "No proof of consent" : "Not confirmed",
          newsletters: newslettersOf(held, options),
          since: day(held.createdAt),
          view: held.address
            ? { type: "button", action_id: "view", label: "View", value: { address: held.address } }
            : null,
        })),
      },
      // The table's "Load more" replaces the rows, so there has to be a way back to the first ones.
      ...(cursor ? [BACK] : []),
    ],
  };
}

const PLACES: Record<Side, string> = { site: "this site's database", external: "the separate subscriber database" };

/** Where the list is, with what can be done about moving it. */
function whereItIs({ at, both, move }: MoveStatus): Block[] {
  const to: Side = at === "site" ? "external" : "site";
  const said = (text: string): Block => ({ type: "context", text });
  const button = (action_id: string, label: string, value: object = {}, confirm?: object): Block => ({
    type: "actions",
    elements: [{ type: "button", action_id, label, value, ...(confirm ? { style: "danger", confirm } : {}) }],
  });
  const ask = (title: string, text: string, yes: string) => ({ title, text, confirm: yes, deny: "Cancel", style: "danger" });
  if (both) return [banner("Subscribers in two databases", "Neither is used. See the plugin's README.", "error")];
  if (!move) {
    const text = `Every record is copied to ${PLACES[to]}. Signups and unsubscribes carry on, and the move sends no email. Newsletter sending waits until it is done. The old copy stays until you delete it.`;
    return [said(`The list is in ${PLACES[at]}.`), button("move-list", `Move the list to ${PLACES[to]}`, { to }, ask("Move the list?", text, "Move"))];
  }
  // While there is a move, `to` is the database it came from.
  if (!move.switched) {
    return [
      said(
        `Moving the list to ${PLACES[at]}: ${move.left} records left to copy, ${move.copies} copied. Signups and unsubscribes carry on; no newsletter is sent until it is done. The scheduled task does this every minute, and it takes at least two.`,
      ),
      button("move-step", "Move some now"),
    ];
  }
  if (move.deleting) {
    return [said(`Deleting the old copy in ${PLACES[to]}: ${move.copies} left.`), button("move-step", "Delete some now")];
  }
  return [
    said(
      `The list is in ${PLACES[at]}; every record was copied and checked. The old copy, ${move.copies} records, is still in ${PLACES[to]}: keep it reachable, and do not restore it, until it is deleted.`,
    ),
    button(
      "delete-old-copy",
      "Delete the old copy",
      {},
      ask("Delete the old copy?", `The copy in ${PLACES[to]} is deleted. The list in ${PLACES[at]} stays.`, "Delete"),
    ),
    // Delivery records follow the list, a few at a time.
    button("move-step", "Move delivery records now"),
  ];
}

const MOVE_ACTIONS = ["move-list", "move-step", "delete-old-copy"];

/** Starts or carries on a move. Gives what the admin is told. */
async function moveAction(
  ctx: RouteContext,
  config: SignupConfig,
  action: string,
  to: unknown,
): Promise<Response["toast"]> {
  if (!config.list) return undefined;
  const user = ctx.user?.id ?? null;
  const now = config.now();
  if (action === "move-list") {
    if (to !== "site" && to !== "external") return undefined;
    const refused = await config.list(ctx).startMove(to, now);
    if (refused) return { type: "error", message: refused };
    ctx.log.info("newsletter list move started", { user, to });
  } else if (action === "delete-old-copy") {
    const refused = await config.list(ctx).deleteOldCopy();
    if (refused) return { type: "error", message: refused };
    ctx.log.info("newsletter list old copy to be deleted", { user });
  }
  // One batch with the request, and the rest by the scheduled task.
  if (!(await config.list(ctx).moveStep(now, config.options.sendBatchSize))) await config.records(ctx).settled(now);
  return { type: "success", message: action === "delete-old-copy" ? "Deleting the old copy." : "Moving." };
}

/** The part of the page about where the list is; nothing without a separate database. */
async function movePart(ctx: RouteContext, config: SignupConfig): Promise<Block[]> {
  if (!config.list) return [];
  try {
    return whereItIs(await config.list(ctx).moveStatus());
  } catch (error) {
    ctx.log.error("newsletter list could not be located", { error: errorName(error) });
    return [banner("Subscriber database", "Where the list is cannot be checked just now.", "error")];
  }
}

/** One line per newsletter, with the proof of consent. */
function consents({ subscriptions, pending, unproven = [] }: Held, options: ResolvedOptions): Block[] {
  const how = (source: string) => (source === "form" ? "the signup form" : "the JSON route");
  return [
    ...unproven.map((id) => ({ label: nameOf(id, options), value: "No proof of consent" })),
    ...Object.entries(subscriptions).map(([id, consent]) => ({
      label: nameOf(id, options),
      value: `Confirmed ${day(consent.confirmedAt)}, asked for ${day(consent.requestedAt)} by ${how(consent.source)}, consent wording ${consent.textVersion}`,
    })),
    ...Object.entries(pending).map(([id, request]) => ({
      label: nameOf(id, options),
      value: `Not confirmed: asked for ${day(request.requestedAt)} by ${how(request.source)}, consent wording ${request.textVersion}`,
    })),
  ];
}

/** The buttons about one person, whether or not the list still holds them. */
function personButtons(address: string, service: AtService | null): Block[] {
  return [
    { type: "button", action_id: "download", label: "Show their data", value: { address } },
    {
      type: "button",
      action_id: "erase",
      label: "Erase their data",
      value: { address },
      style: "danger",
      confirm: {
        title: "Erase this person's data?",
        text: `${address} is removed from the list as if they had unsubscribed from everything, keeping a keyed hash so they are not emailed. Delivery records of round-ups that finished sending are deleted, as are those of a cancelled one once the send task has closed it, ${DELIVERY_KEPT_DAYS} days or more after it was cancelled. For any other still sending, paused or cancelled, which round-up and how it ended stay, so it is not sent twice. ${service ? ` ${service.name} is asked to delete its contact.` : ""} Database backups and the email service's own records are not touched. You cannot undo this.`,
        confirm: "Erase",
        deny: "Keep",
        style: "danger",
      },
    },
  ];
}

/** Everything held about one person, as JSON to copy: EmDash's admin offers a plugin no file download. */
async function download(
  ctx: RouteContext,
  config: SignupConfig,
  records: DeliveryRecords,
  subscribers: SubscriberProvider,
  address: string,
  now: number,
): Promise<Response> {
  const [stored, notEmailed] = await Promise.all([subscribers.stored(address), subscribers.suppression(address)]);
  const references = stored.map(({ subscriber }) => subscriber);
  if (!(await records.settled(now))) {
    // Some would be left out, and it would not say so.
    return {
      blocks: [
        HEADER,
        banner("Not ready", "The list or its delivery records are still being moved between databases. Try again in a few minutes."),
        BACK,
      ],
    };
  }
  const data = JSON.stringify(
    {
      address,
      exportedAt: new Date(now).toISOString(),
      notEmailed,
      list: stored.flatMap(({ record }) => (record ? [record] : [])),
      ...(config.restoreRecord ? { restoreRecord: await config.restoreRecord.find(references) } : {}),
      roundups: await roundupsSentTo(ctx, records, references),
      deletionsWaiting: await cleanupsWaiting(records, references),
      retention: await retentionStatements(ctx, config),
    },
    null,
    2,
  );
  const parts: string[] = [];
  for (let at = 0; at < data.length; at += PART_LENGTH) parts.push(data.slice(at, at + PART_LENGTH));
  return {
    blocks: [
      HEADER,
      {
        type: "context",
        text:
          "Everything this site's list and delivery records hold about them. Copy it into a file to send to them, having checked the request is theirs through that address. Database backups and the email service's records are not included." +
          (parts.length > 1 ? ` It is in ${parts.length} parts: join them in order.` : ""),
      },
      ...parts.map((code): Block => ({ type: "code", code, language: "jsonc" })),
      { type: "actions", elements: [BACK_BUTTON] },
    ],
  };
}

/**
 * Records ahead of the change, so that one stopped part way is still in the record. False if it could
 * not be recorded, which does not stop the change.
 */
async function recorded(
  ctx: RouteContext,
  config: SignupConfig,
  vaults: Vault[],
  address: string,
  kinds: RestoreKind[],
): Promise<boolean> {
  try {
    for (const kind of kinds) await recordAddress(ctx, config, vaults, address, kind);
    return true;
  } catch {
    return false;
  }
}

/** Done on this site, but not in the record that a restore needs. */
const NOT_RECORDED = "but not recorded for restores, as that database could not be reached";

async function erase(
  ctx: RouteContext,
  config: SignupConfig,
  subscribers: SubscriberProvider,
  vaults: Vault[],
  address: string,
): Promise<Response> {
  const records = config.records(ctx);
  const { options } = config;
  const service = (await config.atService?.(ctx)) ?? null;
  const now = config.now();
  // Off the list first, so that no batch takes them up afterwards. An address the list does not
  // hold is not recorded.
  const held = (await subscribers.held(address)).length > 0;
  // Nothing is written about an address that was never on the list. "unsubscribe" is what keeps them
  // unemailed; "erase" also takes their delivery records.
  const known = (await subscribers.stored(address)).some(({ record }) => record);
  const written = !known || (await recorded(ctx, config, vaults, address, held ? ["unsubscribe", "erase"] : ["erase"]));
  if (held) await subscribers.suppress(address, "unsubscribe");
  const references = (await subscribers.stored(address)).map(({ subscriber }) => subscriber);
  const erased: Erased = await eraseAll(ctx, records, references, now);
  const { deleted, kept, busy, moving } = erased;
  // Never the address, or its hash.
  if (held || deleted || kept) ctx.log.info("newsletter subscriber data erased", { user: ctx.user?.id ?? null });
  // After their references are read, which it would take with it.
  let atService: Awaited<ReturnType<AtService["erase"]>> | "failed" | null = null;
  if (service) {
    try {
      atService = await service.erase(address, vaults);
    } catch {
      atService = "failed";
    }
  }
  const page = await detail(subscribers, options, service, address);
  if (atService === "failed" || atService === "blocked") {
    const message =
      atService === "failed"
        ? `Erased here, but ${service!.name} did not delete its contact. Erase again.`
        : `Erased here, but ${service!.name} could not confirm its contact is deleted. Check, and delete it in ${service!.name}'s own screens.`;
    return { ...page, toast: { type: "error", message } };
  }
  if (!written) {
    return { ...page, toast: { type: "error", message: `Erased here, ${NOT_RECORDED}. Erase again.` } };
  }
  if (moving) {
    const message = "Partly erased: delivery records are still being moved. Erase again in a few minutes.";
    return { ...page, toast: { type: "error", message } };
  }
  if (busy) {
    return {
      ...page,
      toast: { type: "error", message: "Partly erased: an email may still be on its way. Erase again in a few minutes." },
    };
  }
  const any = held || deleted || kept || atService === "deleted";
  return { ...page, toast: { type: any ? "success" : "error", message: any ? "Erased." : "There was nothing to erase." } };
}

async function detail(
  subscribers: SubscriberProvider,
  options: ResolvedOptions,
  service: AtService | null,
  address: string,
): Promise<Response> {
  const [found, standing] = await Promise.all([subscribers.held(address), subscribers.suppression(address)]);
  const suppressed = standing.unsubscribed || standing.reported !== null;
  const notEmailed: Block = {
    type: "context",
    text: "This address unsubscribed, bounced or complained. The Suppressions page says which. An admin cannot subscribe it again.",
  };
  if (!found.length) {
    return {
      blocks: [
        HEADER,
        banner("Not on the list", `Nothing is held on the list about ${address}.`, "default"),
        ...(suppressed ? [notEmailed] : []),
        { type: "actions", elements: [...personButtons(address, service), BACK_BUTTON] },
      ],
    };
  }
  return {
    blocks: [
      HEADER,
      ...(suppressed ? [notEmailed] : []),
      ...found.flatMap((held): Block[] => [
        {
          type: "fields",
          fields: [
            { label: "Address", value: address },
            { label: "First signed up", value: day(held.createdAt) },
            ...consents(held, options),
          ],
        },
      ]),
      {
        type: "actions",
        elements: [
          {
            type: "button",
            action_id: "remove",
            label: "Remove from the list",
            value: { address },
            style: "danger",
            confirm: {
              title: "Remove this address?",
              text: service
                ? `As if ${address} had unsubscribed from everything: ${service.name} keeps the address, marked as not to be emailed, and delivery records of round-ups that finished sending are deleted. You cannot undo this. Only they can, by signing up and confirming.`
                : `As if ${address} had unsubscribed from everything: what is held is deleted, except a keyed hash so it is not emailed again, and so are delivery records of round-ups that finished sending. You cannot undo this. Only they can, by signing up and confirming.`,
              confirm: "Remove",
              deny: "Keep",
              style: "danger",
            },
          },
          ...personButtons(address, service),
          BACK_BUTTON,
        ],
      },
    ],
  };
}

/** Handles a Block Kit interaction on the Subscribers page. */
export async function subscribersAdmin(ctx: RouteContext, config: SignupConfig): Promise<Response> {
  const input = record(ctx.input);
  const action = input["action_id"];
  try {
    const vaults = await openVaults();
    if (!vaults.length) {
      return { blocks: [HEADER, banner("Subscribers", "Set EMDASH_ENCRYPTION_KEY first.", "error")] };
    }
    const subscribers = config.subscribers(ctx, { vaults });
    const service = (await config.atService?.(ctx)) ?? null;
    // Before the action is looked at: nothing below this is for a token.
    if (!isSignedInPerson(ctx)) {
      return { blocks: [HEADER, await countsOf(subscribers, config.options, service), banner("Counts only", COUNTS_ONLY, "default")] };
    }
    if (["lookup", "view", "remove", "download", "erase"].includes(action as string)) {
      let address: string;
      try {
        address = normaliseEmail(record(action === "lookup" ? input["values"] : input["value"])["address"]);
      } catch {
        return { blocks: [HEADER, banner("Subscribers", "Enter a valid email address.", "error"), BACK] };
      }
      if (action === "download") {
        const page = await download(ctx, config, config.records(ctx), subscribers, address, config.now());
        ctx.log.info("newsletter subscriber data shown", { user: ctx.user?.id ?? null });
        return page;
      }
      if (action === "erase") {
        return await erase(ctx, config, subscribers, vaults, address);
      }
      if (action !== "remove") return await detail(subscribers, config.options, service, address);
      // Only what is held is removed: this must not record an address nobody signed up with.
      const held = (await subscribers.held(address)).length > 0;
      if (held) {
        const written = await recorded(ctx, config, vaults, address, ["unsubscribe"]);
        await subscribers.suppress(address, "unsubscribe");
        // Never the address, or its hash.
        ctx.log.info("newsletter subscriber removed", { user: ctx.user?.id ?? null });
        await forgetAddress(ctx, config.records(ctx), subscribers, address, config.now());
        if (!written) {
          const message = `Removed, ${NOT_RECORDED}. Use Erase their data on this address to record it.`;
          return { ...(await detail(subscribers, config.options, service, address)), toast: { type: "error", message } };
        }
      }
      return {
        ...(await list(subscribers, config.options, service)),
        toast: held
          ? { type: "success", message: "Removed from the list." }
          : { type: "error", message: "There was nothing to remove." },
      };
    }
    const toast = MOVE_ACTIONS.includes(action as string)
      ? await moveAction(ctx, config, action as string, record(input["value"])["to"])
      : undefined;
    const cursor = action === "page" ? record(input["value"])["cursor"] : undefined;
    const move = await movePart(ctx, config);
    // Made after the move's step, so that it shows what is there now.
    const after = config.subscribers(ctx, { vaults });
    const page = await list(after, config.options, service, typeof cursor === "string" ? cursor : undefined);
    const blocks = [page.blocks[0]!, ...move, ...page.blocks.slice(1)];
    return { blocks, ...(toast ? { toast } : {}) };
  } catch (error) {
    ctx.log.error("newsletter subscribers page failed", { error: errorName(error) });
    return { blocks: [HEADER, banner("Subscribers", "Something went wrong. The server log says what kind of error.", "error"), BACK] };
  }
}
