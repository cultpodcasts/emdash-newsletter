/**
 * Who sends, as said wherever consent is asked for and in the emails. Canada's CASL asks for the
 * sender's name, a mailing address, a way to make contact and a statement that consent can be
 * withdrawn (SOR/2012-36, sections 2 and 4). All of it comes from the site's settings: nothing is
 * filled in for the site. The "Meet CASL" setting, on unless switched off, decides whether these are
 * required and said. Switched off, the site does not meet CASL for people in Canada.
 *
 * A postal address is asked for by CASL and by the US CAN-SPAM Act, each with its own switch: with
 * both off, nothing needs one. A saved address is still printed in newsletters.
 */
import type { PluginContext } from "emdash";

export interface Sender {
  /** The "From name" setting, or the site's name. */
  name: string;
  /** The "Postal address" setting, or "". */
  postalAddress: string;
  /** The "Contact email or web address" setting, or "" while it is neither or CASL is off. */
  contact: string;
}

export const WITHDRAWAL =
  "You can withdraw your consent at any time: use the unsubscribe link in any of our newsletters, or contact us.";

// The shape only: it keeps out words such as "ask us", which give nobody a way to make contact.
const CONTACT_PATTERN = /^([^\s@<>:/]+@[^\s@<>]+\.[^\s@<>.]+|https?:\/\/[^\s/?#]+\.[^\s]+)$/i;

export const contactOf = (value: string) => (CONTACT_PATTERN.test(value.trim()) ? value.trim() : "");

/** One line naming the sender, leaving out what is not set. */
export const senderLine = ({ name, postalAddress, contact }: Sender) =>
  [`Sent by ${[name, postalAddress].filter(Boolean).join(", ")}.`, contact && `Contact: ${contact}`].filter(Boolean).join(" ");

/** `missing` names what CASL still needs set, never a value: nothing while CASL is off. */
export async function loadSender(
  ctx: PluginContext,
): Promise<{ casl: boolean; addressForRoundups: boolean; sender: Sender; missing: string[] }> {
  // Only a saved "off" switches a law off.
  const on = async (key: string) => (await ctx.settings.get<boolean>(key)) !== false;
  const casl = await on("casl");
  const addressForRoundups = (await on("canSpam")) || casl;
  const read = async (key: string) => ((await ctx.settings.get<string>(key)) ?? "").trim();
  const sender = {
    name: (await read("fromName")) || ctx.site.name.trim(),
    postalAddress: await read("postalAddress"),
    contact: casl ? contactOf(await read("contactDetails")) : "",
  };
  const missing = !casl ? [] : [
    !sender.name && "from name",
    !sender.postalAddress && "postal address",
    !sender.contact && "contact email or web address",
  ].filter((item): item is string => !!item);
  return { casl, addressForRoundups, sender, missing };
}
