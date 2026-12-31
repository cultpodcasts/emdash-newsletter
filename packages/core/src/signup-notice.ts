// For the site's own signup form: asks the plugin, in-process, who is asking for consent.
import { getPublicPluginApiRouteHandler, type PublicPluginRuntimeLocals } from "emdash/plugin-utils";
import { PLUGIN_ID } from "./plugin.js";
import type { Sender } from "./sender.js";

export type { Sender } from "./sender.js";

export interface SignupNotice {
  sender: Sender;
  /** Sentences to show with the form: who is asking, and that consent can be withdrawn. */
  text: string[];
}

/**
 * What the signup form must show beside its button. Null while the settings are incomplete or the
 * plugin cannot be asked: do not show the form then. Call it from a page the site renders on
 * request, with `Astro.locals` and `Astro.url`.
 */
export async function newsletterSignupNotice(
  locals: PublicPluginRuntimeLocals | undefined,
  url: URL,
): Promise<SignupNotice | null> {
  const handler = getPublicPluginApiRouteHandler(locals);
  if (!handler) return null;
  const request = new Request(new URL(`/_emdash/api/plugins/${PLUGIN_ID}/signup-notice`, url));
  const result = await handler(PLUGIN_ID, "GET", "/signup-notice", request);
  return result.success ? (result.data as SignupNotice) : null;
}
