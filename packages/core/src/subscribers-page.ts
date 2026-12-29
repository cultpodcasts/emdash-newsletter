/**
 * The admin's Subscribers page (EmDash Block Kit): who is on the list, what is held about one
 * address, and removing it. Removal is the same as the person unsubscribing from everything, so no
 * admin can undo it. Nothing here adds or confirms anyone, and no address that unsubscribed, bounced
 * or complained is listed. It is served by the plugin's private `admin` route, like the Round-up
 * page. Addresses travel in request and response bodies only, and are never logged.
 * Anyone but a signed-in person (see caller.ts) is shown the counts and can do nothing else.
 */
import type { RouteContext } from "emdash";
import { banner, record, type Block } from "./blocks.js";
import { COUNTS_ONLY, isSignedInPerson } from "./caller.js";
import type { ResolvedOptions } from "./options.js";
import { errorName, normaliseEmail, type SignupConfig } from "./signup.js";
import type { Counts, Held, SubscriberProvider } from "./subscriber-provider.js";
import { openVaults } from "./vault.js";

export const SUBSCRIBERS_PAGE = { path: "/subscribers", label: "Subscribers" };

const PAGE_SIZE = 25;

type Response = { blocks: Block[]; toast?: { type: "success" | "error"; message: string } };

const HEADER: Block = { type: "header", text: "Subscribers" };
const LOOKUP: Block = {
  type: "form",
  fields: [{ type: "text_input", action_id: "address", label: "Email address" }],
  submit: { label: "Look up", action_id: "lookup" },
};
const BACK: Block = { type: "actions", elements: [{ type: "button", action_id: "back", label: "Back to the list" }] };

const day = (time: string) => time.slice(0, 10);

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

/** The newsletters of one row, saying which are still waiting. */
function newslettersOf({ subscriptions, pending }: Held, options: ResolvedOptions): string {
  const waiting = Object.keys(pending).filter((id) => !subscriptions[id]);
  return [
    ...Object.keys(subscriptions).map((id) => nameOf(id, options)),
    ...waiting.map((id) => `${nameOf(id, options)} (not confirmed)`),
  ].join(", ");
}

async function list(subscribers: SubscriberProvider, options: ResolvedOptions, cursor?: string): Promise<Response> {
  const [counts, { items, cursor: next }] = await Promise.all([
    subscribers.counts(),
    subscribers.list({ limit: PAGE_SIZE, ...(cursor ? { cursor } : {}) }),
  ]);
  const unreadable = items.some(({ address }) => address === null);
  return {
    blocks: [
      HEADER,
      stats(counts),
      {
        type: "context",
        text: "Newest first. Addresses that unsubscribed, bounced or complained are not listed: look one up on the Suppressions page. Admins cannot add anyone: people sign up and confirm for themselves.",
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
          status: isConfirmed(held) ? "Confirmed" : "Not confirmed",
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

/** One line per newsletter, with the proof of consent. */
function consents({ subscriptions, pending }: Held, options: ResolvedOptions): Block[] {
  const how = (source: string) => (source === "form" ? "the signup form" : "the JSON route");
  return [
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

async function detail(subscribers: SubscriberProvider, options: ResolvedOptions, address: string): Promise<Response> {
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
        BACK,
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
              text: `As if ${address} had unsubscribed from everything: what is held is deleted, except a keyed hash so it is not emailed again and, for up to a day, when it was emailed. You cannot undo this. Only they can, by signing up and confirming.`,
              confirm: "Remove",
              deny: "Keep",
              style: "danger",
            },
          },
          { type: "button", action_id: "back", label: "Back to the list" },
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
    // Before the action is looked at: nothing below this is for a token.
    if (!isSignedInPerson(ctx)) {
      return { blocks: [HEADER, stats(await subscribers.counts()), banner("Counts only", COUNTS_ONLY, "default")] };
    }
    if (action === "lookup" || action === "view" || action === "remove") {
      let address: string;
      try {
        address = normaliseEmail(record(action === "lookup" ? input["values"] : input["value"])["address"]);
      } catch {
        return { blocks: [HEADER, banner("Subscribers", "Enter a valid email address.", "error"), BACK] };
      }
      if (action !== "remove") return await detail(subscribers, config.options, address);
      // Only what is held is removed: this must not record an address nobody signed up with.
      const held = (await subscribers.held(address)).length > 0;
      if (held) {
        await subscribers.suppress(address, "unsubscribe");
        // Never the address, or its hash.
        ctx.log.info("newsletter subscriber removed", { user: ctx.user?.id ?? null });
      }
      return {
        ...(await list(subscribers, config.options)),
        toast: held
          ? { type: "success", message: "Removed from the list." }
          : { type: "error", message: "There was nothing to remove." },
      };
    }
    const cursor = action === "page" ? record(input["value"])["cursor"] : undefined;
    return await list(subscribers, config.options, typeof cursor === "string" ? cursor : undefined);
  } catch (error) {
    ctx.log.error("newsletter subscribers page failed", { error: errorName(error) });
    return { blocks: [HEADER, banner("Subscribers", "Something went wrong. The server log says what kind of error.", "error"), BACK] };
  }
}
