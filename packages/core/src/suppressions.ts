/**
 * The admin's Suppressions page (EmDash Block Kit): look up an address to see whether, and why, it
 * is not emailed, and lift a bounce or complaint, never someone's own unsubscribe. Only keyed hashes of suppressed addresses are kept, so there is no
 * list to show: the admin enters the address. It is served by the plugin's private `admin` route,
 * like the Round-up page.
 */
import type { RouteContext } from "emdash";
import { banner, record, type Block } from "./blocks.js";
import { errorName, normaliseEmail, type SignupConfig } from "./signup.js";
import type { SubscriberProvider, SuppressionReason } from "./subscriber-provider.js";
import { openVaults } from "./vault.js";

export const SUPPRESSIONS_PAGE = { path: "/suppressions", label: "Suppressions" };

type Response = { blocks: Block[]; toast?: { type: "success" | "error"; message: string } };

const UNSUBSCRIBED = "Unsubscribed: asked for on this site or at the email service";
const NOT_LIFTED = "Someone who unsubscribed stays unsubscribed: this cannot be lifted.";

/** The reasons that can be lifted. */
const LIFTABLE: Record<Exclude<SuppressionReason, "unsubscribe">, { label: string; warning: string }> = {
  bounce: {
    label: "Bounce: the email service reported that it cannot take email",
    warning: "Lift it if the address works, or what caused the bounce is fixed.",
  },
  complaint: {
    label: "Complaint: an email to it was marked as spam",
    warning: "Lift it only if they ask: more complaints can get the sending account suspended.",
  },
};

const HEADER: Block[] = [
  { type: "header", text: "Suppressions" },
  {
    type: "context",
    text: "Addresses that are not emailed: they bounced, complained or unsubscribed. Only a keyed hash of each is kept, so there is no list. Enter an address to look it up.",
  },
  {
    type: "form",
    fields: [{ type: "text_input", action_id: "address", label: "Email address" }],
    submit: { label: "Look up", action_id: "lookup" },
  },
];

function found(address: string, reason: SuppressionReason | null): Block[] {
  if (!reason) return [banner("Not suppressed", `Nothing stops ${address} being signed up and emailed.`, "default")];
  const why = (label: string): Block => ({
    type: "fields",
    fields: [
      { label: "Address", value: address },
      { label: "Why it is not emailed", value: label },
    ],
  });
  if (reason === "unsubscribe") return [why(UNSUBSCRIBED), { type: "context", text: NOT_LIFTED }];
  const { label, warning } = LIFTABLE[reason];
  return [
    why(label),
    {
      type: "context",
      text: `${warning} Lifting subscribes nobody and sends nothing: they have to sign up and confirm again. If the email service suppresses it too, remove it there as well.`,
    },
    {
      type: "actions",
      elements: [
        {
          type: "button",
          action_id: "lift",
          label: "Lift suppression",
          value: { address },
          style: "danger",
          confirm: {
            title: "Lift this suppression?",
            text: `${address} will be able to sign up and be emailed again. ${warning}`,
            confirm: "Lift",
            deny: "Keep it",
            style: "danger",
          },
        },
      ],
    },
  ];
}

const page = (...blocks: Block[]): Response => ({ blocks: [...HEADER, ...blocks] });

async function show(subscribers: SubscriberProvider, address: string): Promise<Response> {
  return page(...found(address, await subscribers.suppression(address)));
}

/** Handles a Block Kit interaction on the Suppressions page. */
export async function suppressionsAdmin(ctx: RouteContext, config: SignupConfig): Promise<Response> {
  const input = record(ctx.input);
  const action = input["action_id"];
  if (action !== "lookup" && action !== "lift") return page();
  try {
    const vaults = await openVaults();
    if (!vaults.length) return page(banner("Suppressions", "Set EMDASH_ENCRYPTION_KEY first.", "error"));
    let address: string;
    try {
      address = normaliseEmail(record(action === "lookup" ? input["values"] : input["value"])["address"]);
    } catch {
      return page(banner("Suppressions", "Enter a valid email address.", "error"));
    }
    const subscribers = config.subscribers(ctx, { vaults });
    if (action === "lookup") return await show(subscribers, address);
    const reason = await subscribers.lift(address);
    if (reason === "unsubscribe") {
      return { ...(await show(subscribers, address)), toast: { type: "error", message: NOT_LIFTED } };
    }
    // Never the address, or its hash.
    if (reason) ctx.log.info("newsletter suppression lifted", { reason, user: ctx.user?.id ?? null });
    return {
      ...(await show(subscribers, address)),
      toast: reason
        ? { type: "success", message: "Suppression lifted." }
        : { type: "error", message: "There was no suppression to lift." },
    };
  } catch (error) {
    ctx.log.error("newsletter suppressions page failed", { error: errorName(error) });
    return page(banner("Suppressions", "Something went wrong. The server log says what kind of error.", "error"));
  }
}
