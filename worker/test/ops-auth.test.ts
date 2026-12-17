import assert from 'node:assert/strict';
import { test } from 'node:test';
import { handleOps, isOpsOwner } from '../src/ops.ts';
import type { OpsEnv } from '../src/ops.ts';

const NOW = Date.parse('2026-12-16T18:00:00Z');
const AUDIENCE = 'a'.repeat(64);
const KEY = await crypto.subtle.generateKey({ name: 'RSASSA-PKCS1-v1_5', modulusLength: 2048,
  publicExponent: new Uint8Array([1, 0, 1]), hash: 'SHA-256' }, true, ['sign', 'verify']);
const JWK = { ...await crypto.subtle.exportKey('jwk', KEY.publicKey), kid: 'fixture-owner', alg: 'RS256', use: 'sig' };
let sequence = 0;
const config = (): OpsEnv => ({ OPS_ACCESS_ISSUER: `https://ops-test-${++sequence}.cloudflareaccess.com`,
  OPS_ACCESS_AUDIENCES: AUDIENCE, OPS_OWNER_EMAIL: 'owner@example.com', MIXPANEL_TRANSPORT_READY: 'true' });
const encoded = (value: unknown): string => Buffer.from(JSON.stringify(value)).toString('base64url');
async function token(env: OpsEnv, claims: Record<string, unknown> = {}, header: Record<string, unknown> = {}): Promise<string> {
  const parts = [encoded({ alg: 'RS256', kid: JWK.kid, typ: 'JWT', ...header }), encoded({
    iss: env.OPS_ACCESS_ISSUER, aud: [AUDIENCE], email: 'owner@example.com', iat: NOW / 1000 - 10, exp: NOW / 1000 + 600, ...claims,
  })];
  const signature = await crypto.subtle.sign('RSASSA-PKCS1-v1_5', KEY.privateKey, new TextEncoder().encode(parts.join('.')));
  return `${parts.join('.')}.${Buffer.from(signature).toString('base64url')}`;
}
const request = (jwt?: string, url = 'https://shortstop.sh/api/ops', method = 'GET'): Request => new Request(url, {
  method, headers: jwt ? { 'cf-access-jwt-assertion': jwt } : {},
});
const jwks: typeof fetch = async (_input, init) => {
  assert.equal(init?.redirect, 'manual');
  return Response.json({ keys: [JWK] });
};
const forbidden: typeof fetch = async () => { throw Error('Auth rejected before a network read'); };

test('ops requires a valid owner Access signature rather than spoofable identity headers', async () => {
  const env = config();
  const forged = new Request('https://shortstop.sh/api/ops', { headers: { 'cf-access-authenticated-user-email': 'owner@example.com',
    'x-forwarded-email': 'owner@example.com', authorization: 'Bearer pretend' } });
  assert.equal(await isOpsOwner(forged, env, { fetch: forbidden, now: () => NOW }), false);
  assert.equal(await isOpsOwner(request(await token(env)), env, { fetch: jwks, now: () => NOW }), true);
  assert.equal(await isOpsOwner(request(await token(env, { email: 'someone@example.com' })), env, { fetch: forbidden, now: () => NOW }), false);
});

test('unverified analytics transport prevents JWKS egress and returns an explicit no-store setup response', async t => {
  const env = { ...config(), MIXPANEL_TRANSPORT_READY: undefined }, jwt = await token(env);
  let calls = 0;
  const fetcher: typeof fetch = async () => { calls++; throw Error('Unverified transport must not fetch'); };
  assert.equal(await isOpsOwner(request(jwt), env, { fetch: fetcher, now: () => NOW }), false);
  t.mock.method(globalThis, 'fetch', fetcher);
  for (const method of ['GET', 'HEAD']) {
    const reply = await handleOps(request(jwt, 'https://shortstop.sh/api/ops', method), env);
    assert.equal(reply.status, 503);
    assert.equal(reply.headers.get('cache-control'), 'no-store');
    if (method === 'GET') assert.deepEqual(await reply.json(), { error: 'analytics_transport_not_configured' });
  }
  assert.equal(calls, 0);
});

test('ops binds issuer, audience, expiry, not-before and future issue time before fetching keys', async () => {
  const env = config();
  for (const claims of [{ iss: 'https://attacker.example' }, { aud: ['b'.repeat(64)] }, { aud: [] }, { exp: NOW / 1000 },
    { exp: 'tomorrow' }, { exp: null }, { nbf: NOW / 1000 + 1 }, { nbf: 'now' }, { iat: NOW / 1000 + 31 }, { iat: null }, { email: null }]) {
    assert.equal(await isOpsOwner(request(await token(env, claims)), env, { fetch: forbidden, now: () => NOW }), false);
  }
  assert.equal(await isOpsOwner(request(await token(env, { aud: AUDIENCE })), env, { fetch: jwks, now: () => NOW }), true);
});

test('ops accepts only RS256 and ignores token-supplied key URLs', async () => {
  const env = config();
  for (const header of [{ alg: 'none' }, { alg: 'HS256' }, { crit: ['custom'] }, { kid: 'x'.repeat(201) }]) {
    assert.equal(await isOpsOwner(request(await token(env, {}, header)), env, { fetch: forbidden, now: () => NOW }), false);
  }
  let loads = 0;
  const jwt = await token(env, {}, { jku: 'https://attacker.example/jwks', x5u: 'https://attacker.example/key' });
  assert.equal(await isOpsOwner(request(jwt), env, { now: () => NOW, fetch: async (input, init) => {
    loads++;
    assert.equal(String(input), `${env.OPS_ACCESS_ISSUER}/cdn-cgi/access/certs`);
    return jwks(input, init);
  } }), true);
  assert.equal(loads, 1);
});

test('a payload tamper and unrelated signature cannot produce owner access', async () => {
  const env = config(), original = await token(env);
  const parts = original.split('.');
  parts[1] = encoded({ iss: env.OPS_ACCESS_ISSUER, aud: [AUDIENCE], email: 'owner@example.com', exp: NOW / 1000 + 601 });
  assert.equal(await isOpsOwner(request(parts.join('.')), env, { fetch: jwks, now: () => NOW }), false);
  assert.equal(await isOpsOwner(request(await token(env, {}, { kid: 'not-in-certificate-set' })), env, { fetch: jwks, now: () => NOW }), false);
  assert.equal(await isOpsOwner(request(`${original.split('.').slice(0, 2).join('.')}.%%%`), env, { fetch: jwks, now: () => NOW }), false);
});

test('missing or malformed owner setup fails closed without remote reads', async () => {
  const env = config(), jwt = await token(env);
  const patches: OpsEnv[] = [{ OPS_ACCESS_ISSUER: 'https://attacker.example' }, { OPS_ACCESS_ISSUER: `${env.OPS_ACCESS_ISSUER}/extra` },
    { OPS_ACCESS_ISSUER: 'http://test.cloudflareaccess.com' }, { OPS_ACCESS_AUDIENCES: 'not-an-access-audience' },
    { OPS_ACCESS_AUDIENCES: Array.from({ length: 5 }, () => AUDIENCE).join(',') }, { OPS_OWNER_EMAIL: 'not an email' },
    { OPS_OWNER_EMAIL: undefined }];
  for (const patch of patches) assert.equal(await isOpsOwner(request(jwt), { ...env, ...patch }, { fetch: forbidden, now: () => NOW }), false);
});

test('malformed/oversized tokens are bounded and fail closed', async () => {
  const env = config();
  for (const jwt of ['x', 'x.y', 'x.y.z.extra', '%%%.%%%.%%%', 'a'.repeat(16385)]) {
    assert.equal(await isOpsOwner(request(jwt), env, { fetch: forbidden, now: () => NOW }), false);
  }
});

test('key loads coalesce, cache only until their original expiry and never use stale keys after failure', async () => {
  const env = config(), jwt = await token(env, { exp: NOW / 1000 + 86400 });
  let loads = 0;
  const fetcher: typeof fetch = async (input, init) => { loads++; await new Promise(resolve => setTimeout(resolve, 10)); return jwks(input, init); };
  assert.deepEqual(await Promise.all(Array.from({ length: 6 }, () => isOpsOwner(request(jwt), env, { fetch: fetcher, now: () => NOW }))), Array(6).fill(true));
  assert.equal(loads, 1);
  assert.equal(await isOpsOwner(request(jwt), env, { fetch: forbidden, now: () => NOW + 599999 }), true);
  assert.equal(await isOpsOwner(request(jwt), env, { fetch: async () => new Response(null, { status: 503 }), now: () => NOW + 600001 }), false);
});

test('oversized key sets and wrong key algorithms cannot enter the trust cache', async () => {
  for (const body of [{ keys: Array.from({ length: 33 }, () => JWK) }, { keys: [{ ...JWK, alg: 'HS256' }] },
    { keys: [{ ...JWK, use: 'enc' }] }, { keys: [{ ...JWK, kty: 'oct' }] }, { keys: 'private' }]) {
    const env = config();
    assert.equal(await isOpsOwner(request(await token(env)), env, { fetch: async () => Response.json(body), now: () => NOW }), false);
  }
  const env = config();
  assert.equal(await isOpsOwner(request(await token(env)), env, { fetch: async () => new Response('x'.repeat(65537)), now: () => NOW }), false);
  const advertised = config();
  assert.equal(await isOpsOwner(request(await token(advertised)), advertised, {
    fetch: async () => new Response('{}', { headers: { 'content-length': '65537' } }), now: () => NOW,
  }), false);
});

test('ops routes restrict methods and require signed owner access before revealing configuration', async () => {
  const denied = await handleOps(request(), config());
  assert.equal(denied.status, 403);
  assert.equal(denied.headers.get('cache-control'), 'no-store');
  assert.deepEqual(await denied.json(), { error: 'owner_access_required' });
  for (const method of ['POST', 'PUT', 'PATCH', 'DELETE', 'OPTIONS']) {
    const reply = await handleOps(request(undefined, undefined, method), config());
    assert.equal(reply.status, 405);
    assert.equal(reply.headers.get('allow'), 'GET, HEAD');
  }
});

test('ops rejects arbitrary and duplicate report selectors, and HEAD never queries Mixpanel', async t => {
  const env = config(), current = Date.now();
  const jwt = await token(env, { iat: current / 1000 - 10, exp: current / 1000 + 600 });
  let calls = 0;
  t.mock.method(globalThis, 'fetch', async (input: Parameters<typeof fetch>[0], init?: RequestInit) => { calls++; return jwks(input, init); });
  for (const query of ['period=90d', 'scope=owner', 'url=https%3A%2F%2Fattacker.example', 'period=7d&period=30d', 'scope=internal&scope=all']) {
    const reply = await handleOps(request(jwt, `https://shortstop.sh/api/ops?${query}`), env);
    assert.equal(reply.status, 400, query);
  }
  const head = await handleOps(request(jwt, 'https://shortstop.sh/api/ops?period=30d&scope=internal', 'HEAD'), env);
  assert.equal(head.status, 200);
  assert.equal(await head.text(), '');
  assert.equal(head.headers.get('cache-control'), 'no-store');
  assert.equal(calls, 1);
});

test('a key fetcher ignoring abort still reaches the independent authorization deadline', async () => {
  const env = config(), jwt = await token(env), start = Date.now();
  assert.equal(await isOpsOwner(request(jwt), env, { fetch: () => new Promise(() => {}), now: () => NOW }), false);
  assert.ok(Date.now() - start < 5500);
});

test('the owner key loader rejects redirects without forwarding the trust request', async () => {
  for (const status of [301, 302, 303, 307, 308]) {
    const env = config(), jwt = await token(env);
    let calls = 0;
    assert.equal(await isOpsOwner(request(jwt), env, { now: () => NOW, fetch: async (_input, init) => {
      calls++;
      assert.equal(init?.redirect, 'manual');
      return new Response(null, { status, headers: { location: 'https://untrusted.example/jwks' } });
    } }), false);
    assert.equal(calls, 1);
  }
});

test('a stalled or errored certificate body cannot authorize or enter a later key cache', async () => {
  const env = config(), jwt = await token(env), start = Date.now();
  const stream = new ReadableStream<Uint8Array>();
  assert.equal(await isOpsOwner(request(jwt), env, { fetch: async () => new Response(stream), now: () => NOW }), false);
  assert.ok(Date.now() - start < 5500);
  const errored = config();
  assert.equal(await isOpsOwner(request(await token(errored)), errored, { fetch: async () => new Response(new ReadableStream({
    start(controller) { controller.error(new Error('private body error')); },
  })), now: () => NOW }), false);
});
