import { senderLine, WITHDRAWAL, type Sender } from "./sender.js";

export interface MessageBody {
  subject: string;
  text: string;
  html: string;
}

export interface MessageContext {
  site: string;
  newsletters: string[];
  /** Absolute URL of the site's privacy notice, or "". */
  privacyUrl: string;
  /** Named at the foot, with the right to withdraw. Left out while CASL is off. */
  sender?: Sender;
}

const HTML_ENTITIES: Record<string, string> = { "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" };

export const escapeHtml = (value: string): string => value.replace(/[&<>"']/g, (c) => HTML_ENTITIES[c] as string);

/** `named` puts the label in the plain text too, where links would otherwise look alike. */
type Part = string | { url: string; label: string; named?: boolean };

// Nothing a visitor typed goes into these emails, so the form cannot be used to write to others.
function body(subject: string, parts: Part[], { privacyUrl, sender }: MessageContext): MessageBody {
  if (sender) parts.push(senderLine(sender), WITHDRAWAL);
  if (privacyUrl) parts.push("How we handle your address:", { url: privacyUrl, label: "Privacy notice" });
  const text = parts.map((part) => (typeof part === "string" ? part : part.named ? `${part.label}: ${part.url}` : part.url)).join("\n\n");
  const html = parts.map((part) =>
    typeof part === "string"
      ? `<p>${escapeHtml(part)}</p>`
      : `<p><a href="${escapeHtml(part.url)}">${escapeHtml(part.label)}</a></p>`,
  );
  return { subject, text, html: `<!doctype html><html><body>${html.join("")}</body></html>` };
}

export function confirmationMessage(
  context: MessageContext,
  url: string,
  consentText: string,
  lifetimeMs: number,
): MessageBody {
  const { site, newsletters } = context;
  // Rounded down, so the link never lasts less than the email says.
  const [count, unit] =
    lifetimeMs >= 3_600_000 ? [Math.floor(lifetimeMs / 3_600_000), "hour"] : [Math.floor(lifetimeMs / 60_000), "minute"];
  return body(
    `Confirm your subscription to ${site}`,
    [
      `Someone, hopefully you, asked for this address to receive ${newsletters.join(", ")} from ${site}. By pressing Confirm on the page this link opens, you agree to this:`,
      `"${consentText}"`,
      { url, label: "Confirm your subscription" },
      `The link works for ${count} ${unit}${count === 1 ? "" : "s"}. If you did not ask for this, ignore this email and you will not be subscribed.`,
    ],
    context,
  );
}

export interface UnsubscribeChoice {
  /** What the link ends, such as a newsletter's name. */
  label: string;
  url: string;
}

export function alreadySubscribedMessage(context: MessageContext, choices: UnsubscribeChoice[]): MessageBody {
  const { site, newsletters } = context;
  return body(
    `You are already subscribed to ${site}`,
    [
      `Someone, hopefully you, signed this address up for ${newsletters.join(", ")} from ${site}. It is already subscribed, so there is nothing to do.`,
      "If you no longer want these emails, unsubscribe. The link opens a page where you press a button.",
      ...choices.map(({ label, url }) => ({ url, label: `Unsubscribe from ${label}`, named: true })),
    ],
    context,
  );
}
