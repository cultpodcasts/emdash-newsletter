/**
 * Keeps addresses unreadable, without the key, in the database and its backups. Three keys are derived from
 * `EMDASH_ENCRYPTION_KEY`, which lives in the site's secrets and never in the database: one
 * encrypts, one turns an address into its document id, and one signs unsubscribe links.
 */
import { resolvePluginEncryptionKeys } from "emdash";

/** An encrypted value, bound to the document that holds it. */
export interface Sealed {
  iv: string;
  data: string;
}

/** The keys derived from one `EMDASH_ENCRYPTION_KEY` entry. */
export interface Vault {
  /** Which entry they came from. Stored on records, so they survive adding a new key. */
  keyId: string;
  /** The same address always gives the same id; without the key it cannot be worked out. */
  idFor(email: string): Promise<string>;
  seal(value: string, context: string): Promise<Sealed>;
  open(sealed: Sealed, context: string): Promise<string>;
  /** A signature for a link, 43 URL-safe characters. */
  sign(value: string): Promise<string>;
  /** Whether `signature` is this key's signature of `value`, compared in constant time. */
  verify(value: string, signature: string): Promise<boolean>;
}

const PREFIX = "@cultpodcasts/emdash-newsletter/v1/";
const utf8 = new TextEncoder();
const toBase64 = (bytes: Uint8Array) => btoa(String.fromCharCode(...bytes));
const fromBase64 = (text: string) => Uint8Array.from(atob(text), (c) => c.charCodeAt(0));

async function createVault(keyId: string, key: Uint8Array): Promise<Vault> {
  const base = await crypto.subtle.importKey("raw", new Uint8Array(key), "HKDF", false, ["deriveKey"]);
  const derive = (purpose: string) => ({
    name: "HKDF",
    hash: "SHA-256",
    salt: new Uint8Array(),
    info: utf8.encode(PREFIX + purpose),
  });
  const cipher = await crypto.subtle.deriveKey(derive("encrypt"), base, { name: "AES-GCM", length: 256 }, false, [
    "encrypt",
    "decrypt",
  ]);
  const mac = await crypto.subtle.deriveKey(
    derive("id"),
    base,
    { name: "HMAC", hash: "SHA-256", length: 256 },
    false,
    ["sign"],
  );
  const signer = await crypto.subtle.deriveKey(
    derive("unsubscribe"),
    base,
    { name: "HMAC", hash: "SHA-256", length: 256 },
    false,
    ["sign", "verify"],
  );
  const gcm = (iv: Uint8Array<ArrayBuffer>, context: string) => ({ name: "AES-GCM", iv, additionalData: utf8.encode(context) });
  return {
    keyId,
    async idFor(email) {
      const signature = await crypto.subtle.sign("HMAC", mac, utf8.encode(email));
      return Array.from(new Uint8Array(signature), (byte) => byte.toString(16).padStart(2, "0")).join("");
    },
    async seal(value, context) {
      const iv = crypto.getRandomValues(new Uint8Array(12));
      const data = await crypto.subtle.encrypt(gcm(iv, context), cipher, utf8.encode(value));
      return { iv: toBase64(iv), data: toBase64(new Uint8Array(data)) };
    },
    async open({ iv, data }, context) {
      const plain = await crypto.subtle.decrypt(gcm(fromBase64(iv), context), cipher, fromBase64(data));
      return new TextDecoder().decode(plain);
    },
    async sign(value) {
      const signature = await crypto.subtle.sign("HMAC", signer, utf8.encode(value));
      return toBase64(new Uint8Array(signature)).replaceAll("+", "-").replaceAll("/", "_").replace("=", "");
    },
    async verify(value, signature) {
      let bytes;
      try {
        bytes = fromBase64(signature.replaceAll("-", "+").replaceAll("_", "/"));
      } catch {
        return false;
      }
      return crypto.subtle.verify("HMAC", signer, bytes, utf8.encode(value));
    },
  };
}

/** One vault per configured key, the one for new records first. Empty when there is no key. */
export async function openVaults(): Promise<Vault[]> {
  const keys = (await resolvePluginEncryptionKeys()) ?? [];
  return Promise.all(keys.map(({ kid, key }) => createVault(kid, key)));
}
