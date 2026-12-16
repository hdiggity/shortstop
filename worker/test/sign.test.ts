// Web Bot Auth signing, with no network. The draft's published vectors are checked against this code's signature
// bases using only the PUBLIC half of the RFC 9421 test key; everything else signs with a throwaway key made here
// and checks the result the way a verifier would, rebuilding the signed text from the headers alone.

import assert from 'node:assert/strict';
import { test } from 'node:test';
import type { TestContext } from 'node:test';
import { Board } from '../src/board.ts';
import { Room } from '../src/room.ts';
import {
  DIRECTORY_TYPE,
  SIGNATURE_AGENT,
  directory,
  directoryBase,
  directoryParams,
  loadSigner,
  requestBase,
  requestParams,
  requestSigner,
  signatureHeaders,
  thumbprint,
} from '../src/sign.ts';

const enc = new TextEncoder();
const unb64 = (text: string): Uint8Array<ArrayBuffer> => Uint8Array.from(atob(text), (c) => c.charCodeAt(0));

// The public half of the RFC 9421 appendix B.1.4 test key, which signs draft -01's appendix E vectors.
const VECTOR_X = 'JrQLj5P_89iXES9-vFgrIy29clF9CC_oPPsw3c5D0bs';
const VECTOR_KID = 'poqkLGiymh_W0uP6PZFw-dvez3QJT5SolqXBCW38r0U';

async function publicKey(x: string): Promise<CryptoKey> {
  return crypto.subtle.importKey('jwk', { kty: 'OKP', crv: 'Ed25519', x }, { name: 'Ed25519' }, false, ['verify']);
}

async function verifies(key: CryptoKey, base: string, signature: string): Promise<boolean> {
  return crypto.subtle.verify({ name: 'Ed25519' }, key, unb64(signature), enc.encode(base));
}

/** A throwaway key, in the form scripts/botkey.mjs writes: base64 of the private JWK. */
async function newKey(): Promise<{ secret: string; jwk: { kty: string; crv: string; x: string; d: string }; publicKey: CryptoKey }> {
  const pair = (await crypto.subtle.generateKey({ name: 'Ed25519' }, true, ['sign', 'verify'])) as unknown as { privateKey: CryptoKey; publicKey: CryptoKey };
  const full = await crypto.subtle.exportKey('jwk', pair.privateKey);
  const jwk = { kty: 'OKP', crv: 'Ed25519', x: full.x ?? '', d: full.d ?? '' };
  return { secret: btoa(JSON.stringify(jwk)), jwk, publicKey: pair.publicKey };
}

/** What a verifier reads off a request's headers: the parameters as sent, and the signature's bytes. */
function parsed(headers: Record<string, string>): { params: string; signature: string; created: number; expires: number; nonce: string; keyid: string } {
  const input = headers['signature-input'] ?? '';
  const sig = /^sig1=:([A-Za-z0-9+/=]+):$/.exec(headers.signature ?? '');
  assert.ok(input.startsWith('sig1=('), input);
  assert.ok(sig, headers.signature);
  const params = input.slice('sig1='.length);
  const number = (name: string): number => Number(new RegExp(`;${name}=(\\d+)`).exec(params)?.[1]);
  const quoted = (name: string): string => new RegExp(`;${name}="([^"]*)"`).exec(params)?.[1] ?? '';
  return { params, signature: sig[1] ?? '', created: number('created'), expires: number('expires'), nonce: quoted('nonce'), keyid: quoted('keyid') };
}

test("draft -01's vectors: the string form (E.2.2), the dictionary form (E.2.1) and the signed directory (E.2.3)", async () => {
  const key = await publicKey(VECTOR_X);
  assert.equal(await thumbprint(VECTOR_X), VECTOR_KID);

  const stringForm = requestParams({
    keyid: VECTOR_KID,
    created: 1735689600,
    expires: 1735693200,
    nonce: 'e8N7S2MFd/qrd6T2R3tdfAuuANngKI7LFtKYI/vowzk4lAZYadIX6wW25MwG7DCT9RUKAJ0qVkU0mEeLElW1qg==',
  });
  const e22 = 'jdq0SqOwHdyHr9+r5jw3iYZH6aNGKijYp/EstF4RQTQdi5N5YYKrD+mCT1HA1nZDsi6nJKuHxUi/5Syp3rLWBA==';
  assert.equal(await verifies(key, requestBase('example.com', stringForm, 'string', 'sig1', 'https://signature-agent.test'), e22), true);

  const dictForm = requestParams(
    {
      keyid: VECTOR_KID,
      created: 1735689600,
      expires: 4889289600,
      nonce: 'n9p433xm+NJ3ph3upfBIGmsuwHw387YV7Q/F+6BSpGCVjYCqQw6rznNA8PVVLySrAWsv0hQtFioQb6E1YsauiA==',
    },
    'dict',
    'sig2',
  );
  const e21 = 'CGokAoY/FrPpyuzTe1Fb2kLTAH9Idw6qSFd1+D77r1firsMRCxeuLu5e6O+ek3zQgDMAzjiXtLVfqE00xnABCQ==';
  assert.equal(await verifies(key, requestBase('example.com', dictForm, 'dict', 'sig2', 'https://signature-agent.test'), e21), true);

  const dirParams = directoryParams({ created: 1735689600, expires: 4889289600, keyid: VECTOR_KID });
  const dirBase = directoryBase('signature-agent.test', 'sha-256=:CADMT2aBdV/rqQr/NIru64ERQkCobVvllA4V0fLFDu0=:', dirParams);
  const e23 = 'l6P8R67tm3kujAxbHWio7ll01qrEZ0dKD/WWlGhNYEmTnFZM8Wt0VQ9zqGfvo7T/UMkBxsigzChM1Gpz7gOVBg==';
  assert.equal(await verifies(key, dirBase, e23), true);

  // A changed byte fails, so the checks above are not passing on anything.
  assert.equal(await verifies(key, requestBase('example.org', stringForm, 'string', 'sig1', 'https://signature-agent.test'), e22), false);
});

test('a request signature verifies with the public key over the text a verifier rebuilds from the headers', async () => {
  const { secret, publicKey: pub, jwk } = await newKey();
  const before = Math.floor(Date.now() / 1000);
  const headers = await signatureHeaders(new URL('https://api-web.nhle.com/v1/score/2026-12-14'), secret);
  const after = Math.floor(Date.now() / 1000);

  assert.deepEqual(Object.keys(headers).sort(), ['signature', 'signature-agent', 'signature-input']);
  assert.equal(headers['signature-agent'], '"https://shortstop.sh"');
  assert.equal(SIGNATURE_AGENT, 'https://shortstop.sh');
  const got = parsed(headers);
  assert.ok(got.params.startsWith('("@authority" "signature-agent");'), got.params);
  assert.match(got.params, /;alg="ed25519";/);
  assert.match(got.params, /;tag="web-bot-auth"$/);
  assert.equal(got.keyid, await thumbprint(jwk.x));
  assert.ok(got.created >= before && got.created <= after);
  assert.equal(got.expires - got.created, 60);
  assert.equal(unb64(got.nonce).byteLength, 64);

  // Written out by hand, as RFC 9421 section 2.5 builds it: no helper from the code under test.
  const base = `"@authority": api-web.nhle.com\n"signature-agent": "https://shortstop.sh"\n"@signature-params": ${got.params}`;
  assert.equal(await verifies(pub, base, got.signature), true);
  assert.equal(await verifies(pub, base.replace('api-web.nhle.com', 'statsapi.mlb.com'), got.signature), false);
});

test('two calls carry two nonces, and a second host is signed for its own authority, port included', async () => {
  const { secret, publicKey: pub } = await newKey();
  const one = parsed(await signatureHeaders(new URL('https://api-web.nhle.com/a'), secret));
  const two = parsed(await signatureHeaders(new URL('https://api-web.nhle.com/a'), secret));
  assert.notEqual(one.nonce, two.nonce);
  assert.notEqual(one.signature, two.signature);

  const other = parsed(await signatureHeaders(new URL('https://statsapi.mlb.com:8443/api/v1/schedule'), secret)); // gitleaks:allow (a test URL with a port, no key)
  const base = (authority: string): string =>
    `"@authority": ${authority}\n"signature-agent": "https://shortstop.sh"\n"@signature-params": ${other.params}`;
  assert.equal(await verifies(pub, base('statsapi.mlb.com:8443'), other.signature), true);
  assert.equal(await verifies(pub, base('api-web.nhle.com'), other.signature), false);
});

test("the directory: a JWKS of public keys, never 'd', its body's digest and its signature checked as a verifier would", async () => {
  const { secret, publicKey: pub, jwk } = await newKey();
  const res = await directory(new Request('https://shortstop.sh/.well-known/http-message-signatures-directory'), secret);
  assert.equal(res.status, 200);
  assert.equal(res.headers.get('content-type'), DIRECTORY_TYPE);
  assert.equal(res.headers.get('content-type'), 'application/http-message-signatures-directory+json');
  assert.equal(res.headers.get('access-control-allow-origin'), '*');
  const body = await res.text();
  assert.ok(!body.includes('"d"') && !body.includes(jwk.d));
  const { keys } = JSON.parse(body) as { keys: Array<Record<string, string>> };
  assert.equal(keys.length, 1);
  assert.deepEqual(Object.keys(keys[0] ?? {}).sort(), ['crv', 'kid', 'kty', 'use', 'x']);
  assert.equal(keys[0]?.kty, 'OKP');
  assert.equal(keys[0]?.crv, 'Ed25519');
  assert.equal(keys[0]?.x, jwk.x);
  assert.equal(keys[0]?.kid, await thumbprint(jwk.x));

  const digest = `sha-256=:${btoa(String.fromCharCode(...new Uint8Array(await crypto.subtle.digest('SHA-256', enc.encode(body)))))}:`;
  assert.equal(res.headers.get('content-digest'), digest);
  const input = res.headers.get('signature-input') ?? '';
  const sig = /^binding0=:([A-Za-z0-9+/=]+):$/.exec(res.headers.get('signature') ?? '')?.[1] ?? '';
  assert.ok(input.startsWith('binding0=("@authority";req "content-digest");'), input);
  assert.match(input, /;tag="http-message-signatures-directory"$/);
  const params = input.slice('binding0='.length);
  const base = `"@authority";req: shortstop.sh\n"content-digest": ${digest}\n"@signature-params": ${params}`;
  assert.equal(await verifies(pub, base, sig), true);
  const created = Number(/;created=(\d+)/.exec(params)?.[1]);
  assert.equal(Number(/;expires=(\d+)/.exec(params)?.[1]) - created, 3600);
});

test('during a key change both keys are published and both sign the directory; the first signs requests', async () => {
  const fresh = await newKey();
  const old = await newKey();
  const secret = btoa(JSON.stringify([fresh.jwk, old.jwk]));
  const res = await directory(new Request('https://shortstop.sh/.well-known/http-message-signatures-directory'), secret);
  const body = await res.text();
  assert.deepEqual(
    (JSON.parse(body) as { keys: Array<{ x: string }> }).keys.map((k) => k.x),
    [fresh.jwk.x, old.jwk.x],
  );
  const inputs = (res.headers.get('signature-input') ?? '').split(', ');
  const sigs = (res.headers.get('signature') ?? '').split(', ');
  assert.equal(inputs.length, 2);
  for (const [i, pub] of [fresh.publicKey, old.publicKey].entries()) {
    const params = (inputs[i] ?? '').slice(`binding${i}=`.length);
    const sig = /^binding\d=:([A-Za-z0-9+/=]+):$/.exec(sigs[i] ?? '')?.[1] ?? '';
    const base = `"@authority";req: shortstop.sh\n"content-digest": ${res.headers.get('content-digest')}\n"@signature-params": ${params}`;
    assert.equal(await verifies(pub, base, sig), true, `key ${i}`);
  }
  const got = parsed(await signatureHeaders(new URL('https://api-web.nhle.com/a'), secret));
  assert.equal(got.keyid, await thumbprint(fresh.jwk.x));
});

test('a bad secret rejects in fixed words that hold nothing of it, and then a good one signs', async () => {
  const good = await newKey();
  const other = await newKey();
  const mismatched = btoa(JSON.stringify({ ...good.jwk, x: other.jwk.x })); // a published half that is not this key's
  const bad = ['not base64 at all!', btoa('{"kty":"OKP"'), btoa('{"kty":"RSA","n":"x","e":"AQAB"}'), btoa(JSON.stringify({ ...good.jwk, d: 'short' })), btoa('[]'), mismatched];
  for (const secret of bad) {
    await assert.rejects(signatureHeaders(new URL('https://a.example/'), secret), (err: Error) => {
      assert.equal(err.message, 'BOT_SIGNING_JWK is not a usable Ed25519 key');
      assert.ok(!err.message.includes(good.jwk.d));
      return true;
    });
    await assert.rejects(directory(new Request('https://shortstop.sh/x'), secret));
  }
  assert.equal(parsed(await signatureHeaders(new URL('https://a.example/'), good.secret)).keyid, await thumbprint(good.jwk.x));
});

test('a key import that fails is not kept: the next call with the same secret tries again', async (t: TestContext) => {
  const { secret, jwk } = await newKey();
  const real = crypto.subtle.importKey.bind(crypto.subtle);
  let failures = 1;
  t.mock.method(crypto.subtle, 'importKey', (...args: Parameters<SubtleCrypto['importKey']>) => {
    if (failures > 0) {
      failures--;
      return Promise.reject(new Error('the platform refused'));
    }
    return real(...args);
  });
  await assert.rejects(loadSigner(secret), /not a usable Ed25519 key/);
  assert.equal((await loadSigner(secret)).kid, await thumbprint(jwk.x));
  // Once loaded, it is kept: no further import for this secret.
  const calls = (crypto.subtle.importKey as unknown as { mock: { callCount(): number } }).mock.callCount();
  await loadSigner(secret);
  assert.equal((crypto.subtle.importKey as unknown as { mock: { callCount(): number } }).mock.callCount(), calls);
});

test('the fetcher signer: none without a secret; a bad secret sends the read unsigned and says so once', async (t: TestContext) => {
  assert.equal(requestSigner(undefined), undefined);
  assert.equal(requestSigner(''), undefined);

  const { secret } = await newKey();
  const sign = requestSigner(secret);
  assert.ok(sign);
  assert.equal((await sign(new URL('https://a.example/'))) ['signature-agent'], '"https://shortstop.sh"');

  const warned = t.mock.method(console, 'warn', () => {});
  const broken = requestSigner('bm90IGEga2V5'); // "not a key"
  assert.ok(broken);
  assert.deepEqual(await broken(new URL('https://a.example/')), {});
  assert.deepEqual(await broken(new URL('https://b.example/')), {});
  assert.equal(warned.mock.callCount(), 1);
  assert.equal(warned.mock.calls[0]?.arguments.join(' '), 'request sent unsigned: BOT_SIGNING_JWK is not a usable Ed25519 key');
});

/** A Durable Object's storage, as a map. */
function kv() {
  const rows = new Map<string, unknown>();
  return {
    get: <T = unknown>(key: string): T | undefined => rows.get(key) as T | undefined,
    put: <T>(key: string, value: T): void => void rows.set(key, value),
    delete: (key: string): boolean => rows.delete(key),
    list: <T = unknown>(): Iterable<[string, T]> => [...rows] as Array<[string, T]>,
  };
}

/** Every request the objects make, with its headers. robots.txt answers 404 (no file); everything else 503. */
function recordFetches(t: TestContext): Array<{ url: URL; headers: Headers }> {
  const seen: Array<{ url: URL; headers: Headers }> = [];
  t.mock.method(globalThis, 'fetch', async (input: string | URL | Request, init?: RequestInit) => {
    const url = new URL(input instanceof Request ? input.url : String(input));
    seen.push({ url, headers: new Headers(init?.headers) });
    return new Response(url.pathname === '/robots.txt' ? 'none' : '{}', { status: url.pathname === '/robots.txt' ? 404 : 503 });
  });
  t.mock.method(console, 'warn', () => {});
  return seen;
}

async function signedFor(pub: CryptoKey, request: { url: URL; headers: Headers }): Promise<boolean> {
  const params = (request.headers.get('signature-input') ?? '').slice('sig1='.length);
  const sig = /^sig1=:([A-Za-z0-9+/=]+):$/.exec(request.headers.get('signature') ?? '')?.[1] ?? '';
  const base = `"@authority": ${request.url.host}\n"signature-agent": "https://shortstop.sh"\n"@signature-params": ${params}`;
  return request.headers.get('signature-agent') === '"https://shortstop.sh"' && (await verifies(pub, base, sig));
}

const GAME = 'nhl.nhl.2026020536'; // a game's key in the room address, not a credential

test('a room and the board built with the secret sign every read of a source; robots.txt reads stay unsigned', async (t: TestContext) => {
  const seen = recordFetches(t);
  const { secret, publicKey: pub } = await newKey();
  const env = { BOT_SIGNING_JWK: secret };

  await new Room({ storage: { kv: kv() } } as never, env).fetch(new Request(`https://room/state?key=${GAME}`));
  await new Board({ storage: { kv: kv() } } as never, env).fetch(new Request('https://board/slate'));

  const robots = seen.filter((r) => r.url.pathname === '/robots.txt');
  const reads = seen.filter((r) => r.url.pathname !== '/robots.txt');
  assert.ok(robots.length >= 2 && reads.length >= 3, `${robots.length} robots reads, ${reads.length} source reads`);
  for (const r of robots) assert.equal(r.headers.get('signature'), null, String(r.url));
  for (const r of reads) {
    assert.equal(await signedFor(pub, r), true, String(r.url));
    assert.equal(r.headers.get('user-agent'), 'ShortstopBot/0.1 (+https://shortstop.sh/bot)');
  }
  assert.ok(new Set(reads.map((r) => r.url.host)).size >= 2, 'both adapters were read');
});

test('a room and the board built without it, as every test and deployment before signing, send no signature', async (t: TestContext) => {
  const seen = recordFetches(t);
  await new Room({ storage: { kv: kv() } } as never).fetch(new Request(`https://room/state?key=${GAME}`));
  await new Board({ storage: { kv: kv() } } as never, {}).fetch(new Request('https://board/slate'));
  assert.ok(seen.length >= 4);
  for (const r of seen) {
    assert.equal(r.headers.get('signature'), null);
    assert.equal(r.headers.get('signature-input'), null);
    assert.equal(r.headers.get('signature-agent'), null);
  }
});
