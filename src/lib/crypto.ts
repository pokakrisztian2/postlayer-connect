/**
 * Crypto helpers. Uses the standard Web Crypto API, which is available as the
 * global `crypto` in Node 20+ — the same code the Cloudflare Worker build ran,
 * now on plain Node. No native addons, no OpenSSL bindings.
 *
 *  - encryptSecret / decryptSecret : AES-256-GCM at-rest encryption for the
 *    stored OAuth tokens (the local token file).
 *  - hmacSha1Base64                : X / Twitter OAuth 1.0a request signing.
 *  - makeId                        : short random ids (OAuth nonces, state).
 */

const enc = new TextEncoder();

function b64encode(buf: Uint8Array): string {
  let s = "";
  for (let i = 0; i < buf.length; i++) s += String.fromCharCode(buf[i]);
  return btoa(s);
}

function b64decode(s: string): Uint8Array {
  const bin = atob(s);
  const out = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i++) out[i] = bin.charCodeAt(i);
  return out;
}

// ---- Symmetric token encryption (AES-256-GCM) ---------------------------
// The key is derived from a passphrase (SHA-256 -> 32 bytes). Ciphertext
// format: "v1:" + base64( iv[12] || ciphertext+tag ), so the scheme can be
// rotated later without ambiguity.

const ENC_PREFIX = "v1:";

async function aesKeyFromSecret(secret: string) {
  const raw = await crypto.subtle.digest("SHA-256", enc.encode(secret));
  return crypto.subtle.importKey("raw", raw, { name: "AES-GCM" }, false, ["encrypt", "decrypt"]);
}

/** Encrypt a token/secret string under a passphrase. Returns an opaque string. */
export async function encryptSecret(secret: string, plaintext: string): Promise<string> {
  const key = await aesKeyFromSecret(secret);
  const iv = crypto.getRandomValues(new Uint8Array(12));
  const ct = new Uint8Array(await crypto.subtle.encrypt({ name: "AES-GCM", iv }, key, enc.encode(plaintext)));
  const packed = new Uint8Array(iv.length + ct.length);
  packed.set(iv, 0);
  packed.set(ct, iv.length);
  return ENC_PREFIX + b64encode(packed);
}

/** Decrypt a string produced by encryptSecret. Throws if the key/blob is wrong. */
export async function decryptSecret(secret: string, blob: string): Promise<string> {
  if (!blob.startsWith(ENC_PREFIX)) throw new Error("unrecognized ciphertext format");
  const packed = b64decode(blob.slice(ENC_PREFIX.length));
  const iv = packed.slice(0, 12);
  const ct = packed.slice(12);
  const key = await aesKeyFromSecret(secret);
  const pt = await crypto.subtle.decrypt({ name: "AES-GCM", iv }, key, ct);
  return new TextDecoder().decode(pt);
}

/** HMAC-SHA1 base64 (needed for X / Twitter OAuth 1.0a request signing). */
export async function hmacSha1Base64(secret: string, data: string): Promise<string> {
  const key = await crypto.subtle.importKey("raw", enc.encode(secret), { name: "HMAC", hash: "SHA-1" }, false, ["sign"]);
  const sig = await crypto.subtle.sign("HMAC", key, enc.encode(data));
  return b64encode(new Uint8Array(sig));
}

/** A short random alphanumeric id (OAuth state, nonces, etc.). */
export function makeId(len = 16): string {
  const alphabet = "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789";
  const bytes = crypto.getRandomValues(new Uint8Array(len));
  let out = "";
  for (let i = 0; i < len; i++) out += alphabet[bytes[i] % alphabet.length];
  return out;
}
