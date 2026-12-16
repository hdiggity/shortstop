// The fetcher against a real HTTP server on 127.0.0.1. The host rule is swapped for one that
// allows only that server; the real rule is tested on its own at the end, with no network.

import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import type { IncomingHttpHeaders } from 'node:http';
import type { AddressInfo } from 'node:net';
import { after, before, test } from 'node:test';
import { USER_AGENT, allowHosts, makeFetcher } from '../src/fetcher.ts';
import { NotFound, SourceDown } from '../src/model.ts';
import { HOCKEY, HOCKEY_EVENTS } from './fake-adapter.ts';

const LIMIT = 6 * 1024 * 1024;
const GAME = { game: HOCKEY, plays: HOCKEY_EVENTS };

const hits: string[] = [];
let seen: IncomingHttpHeaders = {};
/** Every request with its headers, for the signing tests. */
const log: Array<{ path: string; headers: IncomingHttpHeaders }> = [];

const server = createServer((req, res) => {
  const path = req.url ?? '';
  hits.push(path);
  seen = req.headers;
  log.push({ path, headers: req.headers });
  const json = (status: number, body: unknown, headers: Record<string, string> = {}): void => {
    res.writeHead(status, { 'content-type': 'application/json', ...headers });
    res.end(JSON.stringify(body));
  };
  const hop = /^\/hop\/(\d)$/.exec(path);

  if (path === '/game') json(200, GAME, { 'cache-control': 'public, max-age=5, s-maxage=2', age: '1' });
  else if (path === '/plain') json(200, GAME);
  else if (path === '/own-age') json(200, GAME, { 'cache-control': 'max-age=7', age: 'soon' });
  else if (path === '/missing') json(404, { message: 'no such game in the upstream store' });
  else if (path === '/broken') json(500, { message: 'upstream stack trace at line 12' });
  else if (path === '/page') res.writeHead(200, { 'content-type': 'text/html' }).end('<html>Access denied</html>');
  else if (path === '/moved') res.writeHead(302, { location: '/game' }).end();
  // Four redirects in a row: /hop/4 → /hop/3 → /hop/2 → /hop/1 → /game.
  else if (hop) res.writeHead(307, { location: hop[1] === '1' ? '/game' : `/hop/${Number(hop[1]) - 1}` }).end();
  // The same server under another name, which the host rule does not list.
  else if (path === '/elsewhere') res.writeHead(302, { location: `http://localhost:${port()}/game` }).end();
  else if (path === '/nowhere') res.writeHead(302).end();
  else if (path === '/declared-big') {
    res.writeHead(200, { 'content-type': 'application/json', 'content-length': String(LIMIT + 1) });
    res.end(Buffer.alloc(LIMIT + 1, ' '));
  } else if (path === '/stream-big') {
    // No length given: the reader has to count.
    res.writeHead(200, { 'content-type': 'application/json' });
    for (let i = 0; i < 7; i++) res.write(Buffer.alloc(1024 * 1024, ' '));
    res.end();
  } else if (path === '/at-limit') {
    res.writeHead(200, { 'content-type': 'application/json' });
    res.end(`"${'a'.repeat(LIMIT - 2)}"`);
  } else if (path === '/stalls') {
    res.writeHead(200, { 'content-type': 'application/json' });
    res.write('{"game":');
  }
  // '/silent' is never answered.
});

const port = (): number => (server.address() as AddressInfo).port;
const url = (path: string): string => `http://127.0.0.1:${port()}${path}`;
const local = (target: URL): boolean => target.protocol === 'http:' && target.hostname === '127.0.0.1' && target.port === String(port());
const read = (path: string, timeoutMs?: number) => makeFetcher([], { allow: local, timeoutMs })(url(path));

before(() => new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve)));
after(() => {
  server.closeAllConnections();
  server.close();
});

test('a read sends the declared user agent, asks for JSON, and returns the parsed body', async () => {
  const start = Date.now();
  const got = await read('/game');
  assert.deepEqual(got.data, GAME);
  assert.equal(seen['user-agent'], 'ShortstopBot/0.1 (+https://shortstop.sh/bot)');
  assert.equal(seen['user-agent'], USER_AGENT);
  assert.equal(seen.accept, 'application/json');
  assert.equal(seen.cookie, undefined);
  assert.equal(seen.referer, undefined);
  assert.ok(Date.parse(got.received) >= start && Date.parse(got.received) <= Date.now());
  assert.match(got.received, /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/);
});

test('the cache headers: s-maxage wins over max-age, Age is whole seconds, and both are null when absent', async () => {
  const shared = await read('/game');
  assert.equal(shared.maxAge, 2);
  assert.equal(shared.age, 1);
  const own = await read('/own-age');
  assert.equal(own.maxAge, 7);
  assert.equal(own.age, null); // "soon" is not a number of seconds
  const none = await read('/plain');
  assert.equal(none.maxAge, null);
  assert.equal(none.age, null);
});

test('a 404 is NotFound and a 500 is SourceDown, and the message names the host and the status only', async () => {
  await assert.rejects(read('/missing'), (err: Error) => err instanceof NotFound && err.message === '127.0.0.1 answered 404');
  await assert.rejects(read('/broken'), (err: Error) => err instanceof SourceDown && err.message === '127.0.0.1 answered 500');
});

test('a 200 that is not JSON is SourceDown', async () => {
  await assert.rejects(read('/page'), (err: Error) => err instanceof SourceDown && err.message === '127.0.0.1: not JSON');
});

test('a redirect on the list is followed by hand, three at most', async () => {
  assert.deepEqual((await read('/moved')).data, GAME);
  hits.length = 0;
  assert.deepEqual((await read('/hop/3')).data, GAME);
  assert.deepEqual(hits, ['/hop/3', '/hop/2', '/hop/1', '/game']);

  hits.length = 0;
  await assert.rejects(read('/hop/4'), (err: Error) => err instanceof SourceDown && err.message === '127.0.0.1: too many redirects');
  assert.deepEqual(hits, ['/hop/4', '/hop/3', '/hop/2', '/hop/1']); // the fourth redirect is not followed
});

test('a redirect to a host off the list is refused and never requested', async () => {
  hits.length = 0;
  await assert.rejects(read('/elsewhere'), (err: Error) => err instanceof SourceDown && err.message === '127.0.0.1: redirect off the host list');
  assert.deepEqual(hits, ['/elsewhere']);
  await assert.rejects(read('/nowhere'), (err: Error) => err instanceof SourceDown && err.message === '127.0.0.1: redirect off the host list');
});

test('a body over 6 MB is refused, declared or not, and one of exactly 6 MB is read', async () => {
  const tooBig = (err: Error): boolean => err instanceof SourceDown && err.message === '127.0.0.1: body over the size limit';
  await assert.rejects(read('/declared-big'), tooBig);
  await assert.rejects(read('/stream-big'), tooBig);
  const got = await read('/at-limit');
  assert.equal((got.data as string).length, LIMIT - 2);
});

test('the time limit fires on a source that never answers, and on one that stops mid-body', async () => {
  const timedOut = (err: Error): boolean => err instanceof SourceDown && err.message === '127.0.0.1: timed out';
  const started = Date.now();
  await assert.rejects(read('/silent', 150), timedOut);
  await assert.rejects(read('/stalls', 150), timedOut);
  assert.ok(Date.now() - started < 2_000);
});

test('a source that is not there is SourceDown, with no cause in the message', async () => {
  // A port that was open a moment ago and is closed now.
  const gone = createServer();
  await new Promise<void>((resolve) => gone.listen(0, '127.0.0.1', resolve));
  const closed = (gone.address() as AddressInfo).port;
  await new Promise((resolve) => gone.close(resolve));
  const attempt = makeFetcher([], { allow: () => true })(`http://127.0.0.1:${closed}/game`);
  await assert.rejects(attempt, (err: Error) => err instanceof SourceDown && err.message === '127.0.0.1: no answer');
});

test('the real host rule: https, the default port, no credentials, a listed host, and nothing is fetched otherwise', async (t) => {
  const allow = allowHosts(['api.example.test', 'Stats.Example.TEST']);
  assert.equal(allow(new URL('https://api.example.test/v1/score/2026-12-14')), true);
  assert.equal(allow(new URL('https://stats.example.test/')), true);
  assert.equal(allow(new URL('http://api.example.test/')), false);
  assert.equal(allow(new URL('https://api.example.test:8443/')), false);
  assert.equal(allow(new URL('https://user:pass@api.example.test/')), false);
  assert.equal(allow(new URL('https://api.example.test.evil.test/')), false);
  assert.equal(allow(new URL('https://example.test/')), false);
  assert.equal(allow(new URL('https://api.example.test./')), false);

  const fetched = t.mock.method(globalThis, 'fetch', async () => new Response('{}'));
  const fetcher = makeFetcher(['api.example.test'], { robots: null });
  const refused = (err: Error): boolean => err instanceof SourceDown && err.message.endsWith(': not on the host list');
  await assert.rejects(fetcher('http://api.example.test/'), refused);
  await assert.rejects(fetcher('https://other.example.test/'), refused);
  await assert.rejects(fetcher(url('/game')), refused);
  await assert.rejects(fetcher('not an address'), refused);
  assert.equal(fetched.mock.callCount(), 0);

  // A listed host that redirects off the list: one request, and the second is never made.
  fetched.mock.mockImplementation(async () => new Response(null, { status: 302, headers: { location: 'https://other.example.test/' } }));
  await assert.rejects(fetcher('https://api.example.test/'), (err: Error) => err.message === 'api.example.test: redirect off the host list');
  assert.equal(fetched.mock.callCount(), 1);
});

test("a signer adds its headers to every hop, signed for that hop's own address, and never replaces the user agent", async () => {
  const asked: string[] = [];
  const sign = async (target: URL): Promise<Record<string, string>> => {
    asked.push(target.href);
    return {
      'signature-agent': '"https://shortstop.sh"',
      'signature-input': `sig1=("@authority" "signature-agent");tag="web-bot-auth";for="${target.host}${target.pathname}"`,
      signature: `sig1=:${btoa(target.pathname)}:`,
      'User-Agent': 'Mozilla/5.0 (a browser)', // a signer cannot change the name the read goes by
    };
  };
  log.length = 0;
  const got = await makeFetcher([], { allow: local, sign })(url('/hop/3'));
  assert.deepEqual(got.data, GAME);
  assert.deepEqual(asked, ['/hop/3', '/hop/2', '/hop/1', '/game'].map(url));
  assert.deepEqual(log.map((one) => one.path), ['/hop/3', '/hop/2', '/hop/1', '/game']);
  for (const { path, headers } of log) {
    assert.equal(headers['signature-agent'], '"https://shortstop.sh"');
    assert.equal(headers['signature-input'], `sig1=("@authority" "signature-agent");tag="web-bot-auth";for="127.0.0.1:${port()}${path}"`);
    assert.equal(headers.signature, `sig1=:${btoa(path)}:`);
    assert.equal(headers['user-agent'], USER_AGENT);
    assert.equal(headers.accept, 'application/json');
  }
});

test('without a signer no hop carries a signature', async () => {
  log.length = 0;
  await read('/hop/2');
  assert.equal(log.length, 3);
  for (const { headers } of log) {
    assert.equal(headers['signature-agent'], undefined);
    assert.equal(headers['signature-input'], undefined);
    assert.equal(headers.signature, undefined);
  }
});

test('a signer that fails stops the read before any request, with no cause in the message', async () => {
  log.length = 0;
  const sign = async (): Promise<Record<string, string>> => {
    throw new Error('key material in a message');
  };
  await assert.rejects(
    makeFetcher([], { allow: local, sign })(url('/game')),
    (err: Error) => err instanceof SourceDown && err.message === '127.0.0.1: request not signed',
  );
  assert.equal(log.length, 0);
});
