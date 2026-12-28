/** Web Crypto only, no Node APIs; so far run only on Node. For confirmation tokens; see vault.ts for addresses. */

export async function sha256(value: string): Promise<string> {
  const digest = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(value));
  return Array.from(new Uint8Array(digest), (byte) => byte.toString(16).padStart(2, "0")).join("");
}

/** 256 random bits as 43 URL-safe characters. */
export function createToken(): string {
  const bytes = crypto.getRandomValues(new Uint8Array(32));
  return btoa(String.fromCharCode(...bytes))
    .replaceAll("+", "-")
    .replaceAll("/", "_")
    .replace("=", "");
}

export const TOKEN_PATTERN = /^[A-Za-z0-9_-]{43}$/;
