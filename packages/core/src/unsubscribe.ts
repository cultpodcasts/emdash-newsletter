/**
 * Signed unsubscribe links. A link names a subscriber (the provider's reference, never the address)
 * and one newsletter or all of them, under a key derived from `EMDASH_ENCRYPTION_KEY`, so it works
 * without signing in and cannot be made or altered by anyone else. Links do not expire: an old
 * email must still be able to unsubscribe.
 */
import { PLUGIN_ID } from "./plugin.js";
import type { Vault } from "./vault.js";

/** The scope of a link for every newsletter. A newsletter id cannot contain "_". */
const ALL = "_all";

const TOKEN = /^(u1\.([A-Za-z0-9_-]{1,128})\.(_all|[a-z0-9-]{1,32}))\.([A-Za-z0-9_-]{43})$/;

export interface UnsubscribeTarget {
  subscriber: string;
  /** Null for every newsletter. */
  newsletter: string | null;
}

async function createToken(vault: Vault, { subscriber, newsletter }: UnsubscribeTarget): Promise<string> {
  const signed = `u1.${subscriber}.${newsletter ?? ALL}`;
  return `${signed}.${await vault.sign(signed)}`;
}

/** What a token stands for, or null unless one of the site's keys signed it. */
export async function readUnsubscribeToken(vaults: Vault[], token: unknown): Promise<UnsubscribeTarget | null> {
  const match = typeof token === "string" ? TOKEN.exec(token) : null;
  if (!match) return null;
  const [, signed, subscriber, scope, signature] = match as unknown as [string, string, string, string, string];
  for (const vault of vaults) {
    if (await vault.verify(signed, signature)) return { subscriber, newsletter: scope === ALL ? null : scope };
  }
  return null;
}

export interface UnsubscribeLinks {
  /** The page with the buttons, for the body of an email. Opening it changes nothing. */
  url: string;
  /**
   * `List-Unsubscribe` headers (RFC 2369 and, for one click, RFC 8058) for the email that carries
   * this link. Empty unless the site is on https.
   */
  headers: Record<string, string>;
}

export async function unsubscribeLinks(
  vault: Vault,
  site: { url: (path: string) => string; pagePath: string },
  target: UnsubscribeTarget,
): Promise<UnsubscribeLinks> {
  const token = await createToken(vault, target);
  const oneClick = site.url(`/_emdash/api/plugins/${PLUGIN_ID}/unsubscribe?token=${token}`);
  const headers: Record<string, string> = oneClick.startsWith("https://")
    ? { "List-Unsubscribe": `<${oneClick}>`, "List-Unsubscribe-Post": "List-Unsubscribe=One-Click" }
    : {};
  return { url: site.url(`${site.pagePath}?unsubscribe=${token}`), headers };
}
