/**
 * Who is asking a private route. Only a person signed in to the admin may see an address or anything
 * else about one person; an API or OAuth token gets counts (cultpodcasts/freedomtimes#299).
 */
import type { RouteContext } from "emdash";

export const COUNTS_ONLY =
  "Addresses, and anything about one person, are shown only to someone signed in to the admin, not to an API token.";

/**
 * EmDash does not tell a route that a token was used: `ctx.user` is then the token's owner. It takes
 * a token only from `Authorization`, and asks `X-EmDash-Request: 1` of a signed-in request. So a
 * request is a person's only with that header and no `Authorization` of any kind. Anything else,
 * including headers that did not reach the plugin (EmDash strips both from a sandboxed one), is not.
 */
export function isSignedInPerson({ user, request }: Pick<RouteContext, "user" | "request">): boolean {
  return (
    !!user &&
    request?.headers?.get("authorization") === null &&
    request.headers.get("x-emdash-request") === "1"
  );
}
