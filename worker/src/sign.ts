// Web Bot Auth: a read the Worker makes of a source can carry a signature saying it is Shortstop's, made with a
// key published at the directory below (RFC 9421 HTTP message signatures, as draft-ietf-webbotauth-httpsig-protocol
// uses them). The key is the Worker secret BOT_SIGNING_JWK, which scripts/botkey.mjs makes: the base64 of one
// private Ed25519 JWK, or of a JSON list of them during a key change (the first signs, all are published). With
// no secret set nothing is signed, and the directory is not served.

export const SIGNATURE_AGENT = 'https://shortstop.sh';
export const DIRECTORY_PATH = '/.well-known/http-message-signatures-directory';
export const DIRECTORY_TYPE = 'application/http-message-signatures-directory+json';
/** How long a request signature is good for, in seconds. */
export const SIGNATURE_TTL_S = 60;
/** How long the directory's own signature is good for, and how long it may be cached, in seconds. */
const DIRECTORY_TTL_S = 3_600;

/**
 * How Signature-Agent is written. Cloudflare's verifier takes only the string form today (its page of 2026-10-08);
 * draft -01 writes a dictionary keyed by the signature's label. One switch, flipped when Cloudflare's answer changes.
 */
export type AgentForm = 'string' | 'dict';
const FORM = 'string' as AgentForm;
const LABEL = 'sig1';
const MAX_KEYS = 4;

/** Headers that sign one request, for the address it goes to. */
export type Sign = (url: URL) => Promise<Record<string, string>>;

interface Key {
  key: CryptoKey;
  /** RFC 7638 thumbprint of the public key, base64url: the keyid every signature names. */
  kid: string;
  /** The public key, base64url. */
  x: string;
}

/** The key that signs, and every key the directory publishes (the signing key first). */
export interface Signer extends Key {
  keys: Key[];
}

const enc = new TextEncoder();
const b64 = (bytes: ArrayBuffer | Uint8Array): string => btoa(String.fromCharCode(...new Uint8Array(bytes)));
const b64url = (bytes: ArrayBuffer | Uint8Array): string => b64(bytes).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
const B64URL_32 = /^[A-Za-z0-9_-]{43}$/; // 32 bytes, base64url without padding

// One import per secret value per isolate. A secret that cannot be used is dropped from here at once, so it does
// not stick for the isolate's life and a corrected secret takes effect.
const signers = new Map<string, Promise<Signer>>();

/** The fixed words of every key failure. Nothing from the secret is ever in an error or a log line. */
const unusable = (): Error => new Error('BOT_SIGNING_JWK is not a usable Ed25519 key');

export function loadSigner(secret: string): Promise<Signer> {
  let held = signers.get(secret);
  if (!held) {
    if (signers.size >= MAX_KEYS) signers.clear();
    const loading = importSigner(secret);
    held = loading;
    signers.set(secret, loading);
    loading.catch(() => {
      if (signers.get(secret) === loading) signers.delete(secret);
    });
  }
  return held;
}

async function importSigner(secret: string): Promise<Signer> {
  let parsed: unknown;
  try {
    parsed = JSON.parse(atob(secret.trim()));
  } catch {
    throw unusable();
  }
  const list = Array.isArray(parsed) ? parsed : [parsed];
  if (list.length === 0 || list.length > MAX_KEYS) throw unusable();
  const keys: Key[] = [];
  for (const jwk of list) keys.push(await importKey(jwk));
  const [first] = keys as [Key, ...Key[]];
  return { ...first, keys };
}

async function importKey(jwk: unknown): Promise<Key> {
  if (typeof jwk !== 'object' || jwk === null) throw unusable();
  const { kty, crv, x, d } = jwk as Record<string, unknown>;
  if (kty !== 'OKP' || crv !== 'Ed25519' || typeof x !== 'string' || typeof d !== 'string') throw unusable();
  if (!B64URL_32.test(x) || !B64URL_32.test(d)) throw unusable();
  try {
    const key = await crypto.subtle.importKey('jwk', { kty, crv, x, d }, { name: 'Ed25519' }, false, ['sign']);
    // The published half has to belong to this key, or every signature fails at the verifier. One is checked here.
    const pub = await crypto.subtle.importKey('jwk', { kty, crv, x }, { name: 'Ed25519' }, false, ['verify']);
    const probe = enc.encode('shortstop key check');
    const sig = await crypto.subtle.sign({ name: 'Ed25519' }, key, probe);
    if (!(await crypto.subtle.verify({ name: 'Ed25519' }, pub, sig, probe))) throw unusable();
    return { key, kid: await thumbprint(x), x };
  } catch {
    throw unusable();
  }
}

/** RFC 7638 and RFC 8037: SHA-256 over exactly these members, in this order, with no spaces, base64url. */
export async function thumbprint(x: string): Promise<string> {
  return b64url(await crypto.subtle.digest('SHA-256', enc.encode(`{"crv":"Ed25519","kty":"OKP","x":"${x}"}`)));
}

function agentComponent(form: AgentForm, label: string): string {
  return form === 'dict' ? `"signature-agent";key="${label}"` : '"signature-agent"';
}

/** A request signature's covered components and parameters, in the order draft -01's examples write them. */
export function requestParams(
  sig: { created: number; expires: number; keyid: string; nonce: string },
  form: AgentForm = FORM,
  label = LABEL,
): string {
  return `("@authority" ${agentComponent(form, label)});created=${sig.created};keyid="${sig.keyid}";alg="ed25519";expires=${sig.expires};nonce="${sig.nonce}";tag="web-bot-auth"`;
}

/** The exact text signed for a request to `authority` (RFC 9421, section 2.5). */
export function requestBase(authority: string, params: string, form: AgentForm = FORM, label = LABEL, agent = SIGNATURE_AGENT): string {
  return `"@authority": ${authority}\n${agentComponent(form, label)}: "${agent}"\n"@signature-params": ${params}`;
}

/** The directory's signature parameters, as draft -01's appendix example writes them. */
export function directoryParams(sig: { created: number; expires: number; keyid: string }): string {
  return `("@authority";req "content-digest");created=${sig.created};expires=${sig.expires};keyid="${sig.keyid}";tag="http-message-signatures-directory"`;
}

/** The exact text the directory's signature covers: the authority asked for and the body's digest. */
export function directoryBase(authority: string, digest: string, params: string): string {
  return `"@authority";req: ${authority}\n"content-digest": ${digest}\n"@signature-params": ${params}`;
}

/**
 * The three headers that sign one request. Every hop is signed on its own: @authority changes with the host.
 * Each call has a fresh nonce and lasts 60 seconds. Rejects when the secret is not a usable key.
 */
export async function signatureHeaders(url: URL, secret: string): Promise<Record<string, string>> {
  const { key, kid } = await loadSigner(secret);
  const created = Math.floor(Date.now() / 1000);
  const nonce = b64(crypto.getRandomValues(new Uint8Array(64)));
  const params = requestParams({ created, expires: created + SIGNATURE_TTL_S, keyid: kid, nonce });
  const sig = await crypto.subtle.sign({ name: 'Ed25519' }, key, enc.encode(requestBase(url.host, params)));
  return {
    'signature-agent': FORM === 'dict' ? `${LABEL}="${SIGNATURE_AGENT}"` : `"${SIGNATURE_AGENT}"`,
    'signature-input': `${LABEL}=${params}`,
    signature: `${LABEL}=:${b64(sig)}:`,
  };
}

/**
 * The signer a room or the board hands its fetcher: none when no secret is set. A secret that cannot be used is
 * logged once and the read goes out unsigned, as every read went before signing: a broken key must not stop the
 * games, and an unsigned read still names itself in its user agent. The directory is not served then either
 * (directory() rejects), so /bot's "until that address answers, requests are unsigned" stays true.
 */
export function requestSigner(secret: string | undefined): Sign | undefined {
  if (!secret) return undefined;
  let warned = false;
  return async (url) => {
    try {
      return await signatureHeaders(url, secret);
    } catch {
      if (!warned) console.warn('request sent unsigned: BOT_SIGNING_JWK is not a usable Ed25519 key');
      warned = true;
      return {};
    }
  };
}

/**
 * GET /.well-known/http-message-signatures-directory: the public keys as a JWKS (never `d`), the response signed by
 * each key over the authority asked for and the body's digest (draft -01, appendix B). Rejects when the secret is
 * not a usable key.
 */
export async function directory(request: Request, secret: string): Promise<Response> {
  const { keys } = await loadSigner(secret);
  const body = JSON.stringify({ keys: keys.map(({ kid, x }) => ({ kty: 'OKP', crv: 'Ed25519', kid, x, use: 'sig' })) });
  const digest = `sha-256=:${b64(await crypto.subtle.digest('SHA-256', enc.encode(body)))}:`;
  const authority = new URL(request.url).host;
  const created = Math.floor(Date.now() / 1000);
  const inputs: string[] = [];
  const signatures: string[] = [];
  for (const [i, { key, kid }] of keys.entries()) {
    const params = directoryParams({ created, expires: created + DIRECTORY_TTL_S, keyid: kid });
    const sig = await crypto.subtle.sign({ name: 'Ed25519' }, key, enc.encode(directoryBase(authority, digest, params)));
    inputs.push(`binding${i}=${params}`);
    signatures.push(`binding${i}=:${b64(sig)}:`);
  }
  return new Response(body, {
    headers: {
      'content-type': DIRECTORY_TYPE,
      'cache-control': `public, max-age=${DIRECTORY_TTL_S}`,
      'access-control-allow-origin': '*',
      'x-content-type-options': 'nosniff',
      'content-digest': digest,
      'signature-input': inputs.join(', '),
      signature: signatures.join(', '),
    },
  });
}
