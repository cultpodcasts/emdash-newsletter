export interface MessageBody {
  subject: string;
  text: string;
  html: string;
}

const HTML_ENTITIES: Record<string, string> = { "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" };

export const escapeHtml = (value: string): string => value.replace(/[&<>"']/g, (c) => HTML_ENTITIES[c] as string);

// Nothing a visitor typed goes into these emails, so the form cannot be used to write to others.
function body(subject: string, paragraphs: string[], link?: { url: string; label: string }): MessageBody {
  const text = [...paragraphs.slice(0, 1), ...(link ? [link.url] : []), ...paragraphs.slice(1)].join("\n\n");
  const html = paragraphs.map((p) => `<p>${escapeHtml(p)}</p>`);
  if (link) html.splice(1, 0, `<p><a href="${escapeHtml(link.url)}">${escapeHtml(link.label)}</a></p>`);
  return { subject, text, html: `<!doctype html><html><body>${html.join("")}</body></html>` };
}

export function confirmationMessage(site: string, newsletters: string[], url: string, hours: number): MessageBody {
  return body(
    `Confirm your subscription to ${site}`,
    [
      `Someone, hopefully you, asked for this address to receive ${newsletters.join(", ")} from ${site}. Open this link and press Confirm:`,
      `The link works for ${hours} hours. If you did not ask for this, ignore this email and you will not be subscribed.`,
    ],
    { url, label: "Confirm your subscription" },
  );
}

export function alreadySubscribedMessage(site: string, newsletters: string[]): MessageBody {
  return body(`You are already subscribed to ${site}`, [
    `Someone, hopefully you, signed this address up for ${newsletters.join(", ")} from ${site}. It is already subscribed, so there is nothing to do.`,
  ]);
}
