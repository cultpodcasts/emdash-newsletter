// For the site's own privacy page: asks the plugin, in-process, for the newsletter's sections.
import { getPublicPluginApiRouteHandler, type PublicPluginRuntimeLocals } from "emdash/plugin-utils";
import { PLUGIN_ID } from "./plugin.js";
import type { PrivacyPolicy } from "./privacy-policy.js";

export type { PolicyBlock, PolicySection, PrivacyPolicy } from "./privacy-policy.js";

/**
 * The sections to set inside the site's privacy policy, with their version and last-updated date.
 * Null if the plugin cannot be asked: do not show the page as complete then. Call it from a page
 * the site renders on request, with `Astro.locals` and `Astro.url`.
 */
export async function newsletterPrivacyPolicy(
  locals: PublicPluginRuntimeLocals | undefined,
  url: URL,
): Promise<PrivacyPolicy | null> {
  const handler = getPublicPluginApiRouteHandler(locals);
  if (!handler) return null;
  const request = new Request(new URL(`/_emdash/api/plugins/${PLUGIN_ID}/privacy-policy`, url));
  const result = await handler(PLUGIN_ID, "GET", "/privacy-policy", request);
  return result.success ? (result.data as PrivacyPolicy) : null;
}
