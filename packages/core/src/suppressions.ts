/**
 * The admin's Suppressions page (EmDash Block Kit): look up an address to see whether, and why, it
 * is not emailed, and lift a bounce or complaint, never someone's own unsubscribe. Only keyed hashes
 * of suppressed addresses are kept, so there is no
 * list to show: the admin enters the address. It is served by the plugin's private `admin` route,
 * like the Round-up page.
 */
import type { RouteContext } from "emdash";
import { banner, record, type Block } from "./blocks.js";
import { COUNTS_ONLY, isSignedInPerson } from "./caller.js";
import { catchUp, forgetReports, isBehind, RESTORE_KEPT_DAYS } from "./restore-record.js";
import { errorName, normaliseEmail, type SignupConfig } from "./signup.js";
import type { Standing, SubscriberProvider } from "./subscriber-provider.js";
import type { Report } from "./subscribers.js";
import { openVaults } from "./vault.js";

export const SUPPRESSIONS_PAGE = { path: "/suppressions", label: "Suppressions" };

type Response = { blocks: Block[]; toast?: { type: "success" | "error"; message: string } };

const UNSUBSCRIBED = "Unsubscribed: asked for on this site or at the email service, or removed by an admin";
const NOT_LIFTED = "An admin cannot lift an unsubscribe. They can subscribe again themselves, by signing up and confirming.";

/** The reasons that can be lifted. */
const LIFTABLE: Record<Report, { label: string; warning: string }> = {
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

function found(address: string, { unsubscribed, reported }: Standing): Block[] {
  if (!reported && !unsubscribed) return [banner("Not suppressed", `Nothing stops ${address} being signed up and emailed.`, "default")];
  const why = (label: string): Block => ({
    type: "fields",
    fields: [
      { label: "Address", value: address },
      { label: "Why it is not emailed", value: label },
    ],
  });
  if (!reported) return [why(UNSUBSCRIBED), { type: "context", text: NOT_LIFTED }];
  const { label, warning } = LIFTABLE[reported];
  const effect = unsubscribed
    ? "Lifting leaves their unsubscribe in place and sends nothing: they can then sign up and confirm again."
    : "Lifting subscribes nobody and sends nothing: they have to sign up and confirm again.";
  return [
    why(unsubscribed ? `${label}. Also unsubscribed` : label),
    {
      type: "context",
      text: `${warning} ${effect} If the email service suppresses it too, remove it there as well.`,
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
            text: `${address} will be able to sign up again. ${warning}`,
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

const REAPPLY = "reapply";

/** What the admin is told, and can do, about restoring the subscriber database. */
function restores(recorded: boolean, behind = false): Block[] {
  if (!recorded) {
    return [
      {
        type: "context",
        text: "No record is kept for restores: after restoring the subscriber database, unsubscribes and erasures since the restore point are lost, so do not send to the restored list. See the plugin's README.",
      },
    ];
  }
  return [
    ...(behind
      ? [
          banner(
            "The list is older than the record",
            "Nothing is sent or confirmed until the record has been applied. The scheduled tasks are doing it; pressing the button does more now.",
          ),
        ]
      : []),
    {
      type: "context",
      text: `A restore of the subscriber database is noticed, and the unsubscribes, erasures, bounces and complaints of the last ${RESTORE_KEPT_DAYS} days are applied to it again by itself.`,
    },
    {
      type: "actions",
      elements: [{ type: "button", action_id: REAPPLY, label: "Re-apply now", value: {} }],
    },
  ];
}

async function show(subscribers: SubscriberProvider, address: string): Promise<Response> {
  return page(...found(address, await subscribers.suppression(address)));
}

/** Handles a Block Kit interaction on the Suppressions page. */
export async function suppressionsAdmin(ctx: RouteContext, config: SignupConfig): Promise<Response> {
  // Every lookup and lift is about one person, and there is nothing to count here.
  if (!isSignedInPerson(ctx)) {
    return { blocks: [{ type: "header", text: "Suppressions" }, banner("Signed-in admins only", COUNTS_ONLY, "default")] };
  }
  const input = record(ctx.input);
  const action = input["action_id"];
  const recorded = !!config.restoreRecord;
  if (action !== "lookup" && action !== "lift" && !(action === REAPPLY && recorded)) {
    // The page still opens if the record cannot be reached.
    const behind = await isBehind(ctx, config).catch(() => false);
    return page(...restores(recorded, behind));
  }
  try {
    const vaults = await openVaults();
    if (!vaults.length) return page(banner("Suppressions", "Set EMDASH_ENCRYPTION_KEY first.", "error"));
    if (action === REAPPLY) {
      const done = await catchUp(ctx, config, true);
      ctx.log.info("newsletter restore record applied", { user: ctx.user?.id ?? null, changed: done.changed });
      const applied = `${done.read} entries checked, ${done.changed} changed the list.`;
      const message = done.done ? `${applied} That was the last of them.` : `${applied} There are more: press again.`;
      return {
        ...page(banner("Restore record", message, "default"), ...restores(true, !done.done)),
        toast: { type: "success", message },
      };
    }
    let address: string;
    try {
      address = normaliseEmail(record(action === "lookup" ? input["values"] : input["value"])["address"]);
    } catch {
      return page(banner("Suppressions", "Enter a valid email address.", "error"));
    }
    const subscribers = config.subscribers(ctx, { vaults });
    if (action === "lookup") return await show(subscribers, address);
    const reason = await subscribers.lift(address);
    await forgetReports(ctx, config, vaults, address);
    // Never the address, or its hash.
    if (reason) ctx.log.info("newsletter suppression lifted", { reason, user: ctx.user?.id ?? null });
    const standing = await subscribers.suppression(address);
    return {
      ...page(...found(address, standing)),
      toast: reason
        ? { type: "success", message: "Suppression lifted." }
        : { type: "error", message: standing.unsubscribed ? NOT_LIFTED : "There was no suppression to lift." },
    };
  } catch (error) {
    ctx.log.error("newsletter suppressions page failed", { error: errorName(error) });
    return page(banner("Suppressions", "Something went wrong. The server log says what kind of error.", "error"));
  }
}
