import { webcrypto } from "node:crypto";

/**
 * SHA-256 of `value`, base64url-encoded without padding. It names or matches
 * values (a pending record's key, a PKCE S256 challenge) and never stores a
 * credential. It uses `node:crypto`'s Web Crypto, so it also works where no
 * global `crypto` is defined.
 */
export async function sha256Base64Url(value: string): Promise<string> {
  const digest = await webcrypto.subtle.digest("SHA-256", new TextEncoder().encode(value));
  return Buffer.from(digest).toString("base64url");
}
