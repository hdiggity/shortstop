// The profile store's secrets and codes: tokens (`sst_a_`, `sst_r_`, `sst_k_`), ids, sign-in codes, link codes and
// hashes. Only WebCrypto, so the same code runs in the Worker, in the Profiles object and under node in tests.
// Randomness is passed in, so a test can fix every byte; the store passes crypto.getRandomValues.
//
// A token is `sst_<kind>_`, 32 random bytes in base64url (43 characters), then the first 8 bytes of
// HMAC-SHA-256 under TOKEN_MAC_KEY over those 49 characters, in base64url (11): 60 characters, the shape
// contracts.ts's TOKEN_SHAPE reads and its tokenCheck verifies. The store keeps only each token's SHA-256.

import { tokenCheck } from '../mcp/contracts.ts';

export type Random = (bytes: number) => Uint8Array;

const encoder = new TextEncoder();

/** Unpadded base64url, the alphabet tokens and codes use. */
export function base64url(bytes: Uint8Array): string {
  let text = '';
  for (const byte of bytes) text += String.fromCharCode(byte);
  return btoa(text).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
}

/** Crockford's base32 alphabet: no I, L, O or U, so a code read aloud or typed by hand has one reading. */
const CROCKFORD = '0123456789ABCDEFGHJKMNPQRSTVWXYZ';

function base32(bytes: Uint8Array): string {
  let bits = 0;
  let value = 0;
  let out = '';
  for (const byte of bytes) {
    value = ((value << 8) | byte) & 0xffff;
    bits += 8;
    while (bits >= 5) {
      out += CROCKFORD[(value >>> (bits - 5)) & 31];
      bits -= 5;
    }
  }
  if (bits > 0) out += CROCKFORD[(value << (5 - bits)) & 31];
  return out;
}

/** Exactly `n` bytes from the source, refusing a short one rather than minting a weaker secret. */
function take(random: Random, n: number): Uint8Array {
  const bytes = random(n);
  if (!(bytes instanceof Uint8Array) || bytes.length < n) throw new Error(`random source gave fewer than ${n} bytes`);
  return bytes.length === n ? bytes : bytes.subarray(0, n);
}

/** A new token of one kind: 32 random bytes and the MAC that tokenCheck verifies. */
export async function mintToken(kind: 'a' | 'r' | 'k', random: Random, key: CryptoKey): Promise<string> {
  if (kind !== 'a' && kind !== 'r' && kind !== 'k') throw new Error('token kind must be a, r or k');
  const head = `sst_${kind}_${base64url(take(random, 32))}`;
  const mac = new Uint8Array(await crypto.subtle.sign('HMAC', key, encoder.encode(head)));
  const token = head + base64url(mac.subarray(0, 8));
  // The shape and the MAC are checked by the same code every reader uses, so a mint and a check can never drift.
  if ((await tokenCheck(token, key)) !== kind) throw new Error('minted token failed its own check');
  return token;
}

/** Hex SHA-256 of a text. Tokens and codes carry 128 bits or more of randomness, so a plain hash at rest is enough. */
export async function sha256hex(text: string): Promise<string> {
  const digest = new Uint8Array(await crypto.subtle.digest('SHA-256', encoder.encode(text)));
  let out = '';
  for (const byte of digest) out += byte.toString(16).padStart(2, '0');
  return out;
}

/** The PKCE S256 challenge of a verifier: base64url of its SHA-256 (RFC 7636 4.2). */
export async function pkceChallenge(verifier: string): Promise<string> {
  return base64url(new Uint8Array(await crypto.subtle.digest('SHA-256', encoder.encode(verifier))));
}

/** An id with its prefix: 16 random bytes in Crockford base32, 26 characters (prf_, grt_, cli_). */
export function mintId(prefix: 'prf' | 'grt' | 'cli', random: Random): string {
  return `${prefix}_${base32(take(random, 16))}`;
}

/** The shape of every id mintId makes, for a given prefix. */
export const ID_OF = Object.freeze({
  prf: /^prf_[0-9A-HJKMNP-TV-Z]{26}$/,
  grt: /^grt_[0-9A-HJKMNP-TV-Z]{26}$/,
  cli: /^cli_[0-9A-HJKMNP-TV-Z]{26}$/,
});

/** An authorization code or a pending approval's handle: 32 random bytes in base64url, 43 characters. */
export function mintCode(random: Random): string {
  return base64url(take(random, 32));
}

/** A link code: 40 bits as eight Crockford characters, shown as XXXX-XXXX (EP9K-WAFV). */
export function mintLinkCode(random: Random): string {
  const code = base32(take(random, 5));
  return `${code.slice(0, 4)}-${code.slice(4)}`;
}

/**
 * What a person typed, read the forgiving way: any case, any spacing or hyphens, O as 0, I and L as 1. The eight
 * characters with no hyphen, or null when it cannot be a code (U is never in one).
 */
export function readLinkCode(input: string): string | null {
  if (typeof input !== 'string' || input.length > 40) return null;
  const text = input.toUpperCase().replace(/[\s-]/g, '').replace(/O/g, '0').replace(/[IL]/g, '1');
  return /^[0-9A-HJKMNP-TV-Z]{8}$/.test(text) ? text : null;
}
