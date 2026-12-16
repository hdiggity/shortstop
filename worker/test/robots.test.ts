// robots.txt and usage preferences: the rules on their own, the book of copies with a fake reader and a
// fake clock, and the real reader against a server on 127.0.0.1.

import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import { after, before, test } from 'node:test';
import { makeFetcher } from '../src/fetcher.ts';
import { RobotsBook, headerRefuses, judge, makeRobotsReader, parsePrefs, prefsRefuse } from '../src/robots.ts';
import type { RobotsFile } from '../src/robots.ts';

const FILE = `
# A site with a group for everyone and one for this reader.
User-agent: *
Disallow: /private
Allow: /private/scores
Disallow: /*.pdf$

User-agent: ShortstopBot
User-agent: OtherBot
Disallow: /feeds/raw
Allow: /feeds
Crawl-delay: 4
`;

test('the group that names the reader is the only one it follows', () => {
  assert.equal(judge(FILE, '/private/thing').allowed, true);
  assert.equal(judge(FILE, '/feeds/raw/1').allowed, false);
  assert.match(judge(FILE, '/feeds/raw/1').reason, /robots\.txt disallows it \(group ShortstopBot\)/);
  assert.equal(judge(FILE, '/feeds/live').allowed, true);
  assert.equal(judge(FILE, '/feeds/raw/1', 'someone').allowed, true);
  assert.equal(judge(FILE, '/private/thing', 'someone').allowed, false);
  assert.equal(judge(FILE, '/private/scores/today', 'someone').allowed, true);
  assert.equal(judge(FILE, '/docs/a.pdf', 'someone').allowed, false);
  assert.equal(judge(FILE, '/docs/a.pdf?x=1', 'someone').allowed, true);
  assert.equal(judge(FILE, '/x').delay, 4);
  assert.equal(judge(FILE, '/x', 'someone').delay, null);
});

test('the longest rule decides, an Allow wins a tie, and an empty Disallow says nothing', () => {
  const tie = 'User-agent: *\nDisallow: /a\nAllow: /a\n';
  assert.equal(judge(tie, '/a/b').allowed, true);
  assert.equal(judge('User-agent: *\nDisallow:\n', '/anything').allowed, true);
  assert.equal(judge('User-agent: *\nDisallow: /\n', '/').allowed, false);
  assert.equal(judge('user-agent: SHORTSTOPBOT\ndisallow: /\n', '/x').allowed, false);
  assert.equal(judge('', '/x').allowed, true);
});

test('usage preferences: a no to AI input or to search refuses, a no to training alone does not', () => {
  const trainOnly = 'User-agent: *\nContent-Signal: search=yes, ai-train=no\nAllow: /\n';
  assert.equal(judge(trainOnly, '/game').allowed, true);

  const noSearch = 'User-agent: *\nContent-Signal: search=no, ai-train=no\n';
  assert.equal(judge(noSearch, '/game').allowed, false);
  assert.equal(judge(noSearch, '/game').reason, 'robots.txt says no to search');

  const inputYes = 'User-agent: *\nContent-Signal: search=no, ai-input=yes\n';
  assert.equal(judge(inputYes, '/game').allowed, true);

  const inputNo = 'Content-Usage: ai-input=n\nUser-agent: *\nAllow: /\n';
  assert.equal(judge(inputNo, '/game').allowed, false, 'a line above every group speaks to every reader');

  const scoped = 'User-agent: *\nContent-Signal: search=yes\nContent-Signal: /members search=no\n';
  assert.equal(judge(scoped, '/scores').allowed, true);
  assert.equal(judge(scoped, '/members/1').allowed, false);
});

test('pace: Request-rate becomes seconds between requests, and Visit-time is read in UTC', () => {
  assert.equal(judge('User-agent: *\nRequest-rate: 1/10s\n', '/').delay, 10);
  assert.equal(judge('User-agent: *\nRequest-rate: 6/1m\n', '/').delay, 10);
  assert.equal(judge('User-agent: *\nCrawl-delay: 2\nRequest-rate: 1/5\n', '/').delay, 5);
  assert.equal(judge('User-agent: *\nCrawl-delay: soon\n', '/').delay, null);
  assert.deepEqual(judge('User-agent: *\nVisit-time: 0100-0430\n', '/').visit, { from: 60, to: 270, text: '0100-0430' });
});

test('prefs: yes and no in their spellings, unknown values left out, a no never undone', () => {
  assert.deepEqual(parsePrefs('search=yes, ai-train=no'), { search: true, 'ai-train': false });
  assert.deepEqual(parsePrefs('train-ai=n; q=1, bots=?0, x=maybe'), { 'train-ai': false, bots: false });
  assert.deepEqual(parsePrefs('search=no, search=yes'), { search: false });
  assert.equal(prefsRefuse({ 'ai-train': false }), null);
  assert.equal(prefsRefuse({ 'ai-input': false, search: true }), 'AI input');
  assert.equal(prefsRefuse({ bots: false }), 'bots');
});

test('a response header can refuse too', () => {
  assert.equal(headerRefuses(new Headers({ 'content-signal': 'search=yes, ai-train=no' })), null);
  assert.equal(headerRefuses(new Headers({ 'content-usage': 'ai-input=n' })), 'content-usage says no to AI input');
  assert.equal(headerRefuses(new Headers()), null);
});

/** A book with a reader that answers from a list and counts its calls, and a clock the test moves. */
function book(answers: Array<RobotsFile | null | Error>) {
  let clock = Date.UTC(2026, 11, 15, 20, 0, 0);
  const asked: string[] = [];
  const robots = new RobotsBook(
    async (address) => {
      asked.push(address);
      const next = answers.length > 1 ? answers.shift() : answers[0];
      if (next instanceof Error) throw next;
      return next ?? null;
    },
    () => clock,
  );
  return { robots, asked, pass: (ms: number) => (clock += ms) };
}

const at = (path: string) => new URL(`https://api.example.test${path}`);

test('a copy is kept for a day, and checks at the same time share one read', async () => {
  const { robots, asked, pass } = book([{ status: 200, text: 'User-agent: *\nDisallow: /secret\n' }]);
  const [one, two] = await Promise.all([robots.check(at('/game')), robots.check(at('/secret/x'))]);
  assert.equal(one.allowed, true);
  assert.equal(two.allowed, false);
  assert.equal(asked.length, 1);
  assert.equal(asked[0], 'https://api.example.test/robots.txt');

  pass(23 * 3_600_000);
  await robots.check(at('/game'));
  assert.equal(asked.length, 1);
  pass(3_600_000);
  await robots.check(at('/game'));
  assert.equal(asked.length, 2);
});

test('no file (a 404) disallows nothing; a 500 or no answer disallows everything until it can be read', async () => {
  assert.equal((await book([{ status: 404, text: '' }]).robots.check(at('/game'))).allowed, true);
  assert.equal((await book([{ status: 403, text: '' }]).robots.check(at('/game'))).allowed, true);

  for (const answer of [{ status: 503, text: '' }, null, new Error('reset')]) {
    const { robots } = book([answer]);
    const verdict = await robots.check(at('/game'));
    assert.equal(verdict.allowed, false);
    assert.match(verdict.reason, /^robots\.txt could not be read/);
  }

  // The file itself may always be read.
  assert.equal((await book([null]).robots.check(at('/robots.txt'))).allowed, true);
});

test('a 429 is no file, as RFC 9309 reads a 4xx, but only for a minute, and an earlier copy stands in', async () => {
  const fresh = book([{ status: 429, text: 'No access' }, { status: 200, text: 'User-agent: *\nDisallow: /\n' }]);
  assert.equal((await fresh.robots.check(at('/game'))).allowed, true, 'a 429 with no earlier copy disallows nothing');
  fresh.pass(59_000);
  await fresh.robots.check(at('/game'));
  assert.equal(fresh.asked.length, 1, 'held for a minute');
  fresh.pass(2_000);
  assert.equal((await fresh.robots.check(at('/game'))).allowed, false, 'asked again after a minute, and the new file rules');
  assert.equal(fresh.asked.length, 2);

  const held = book([{ status: 200, text: 'User-agent: *\nDisallow: /secret\n' }, { status: 429, text: '' }]);
  await held.robots.check(at('/game'));
  held.pass(86_400_000);
  assert.equal((await held.robots.check(at('/secret/1'))).allowed, false, 'the earlier copy stands in for a 429');
  assert.equal((await held.robots.check(at('/game'))).allowed, true);
  assert.equal(held.asked.length, 2);
});

test('when the file cannot be read again, the earlier copy stands in, and it is asked for again a minute later', async () => {
  const { robots, asked, pass } = book([
    { status: 200, text: 'User-agent: *\nDisallow: /secret\n' },
    { status: 500, text: '' },
    { status: 200, text: 'User-agent: *\nDisallow: /\n' },
  ]);
  await robots.check(at('/game'));
  pass(86_400_000);
  assert.equal((await robots.check(at('/game'))).allowed, true, 'the earlier copy, not a refusal');
  assert.equal((await robots.check(at('/secret/1'))).allowed, false);
  assert.equal(asked.length, 2);
  pass(30_000);
  await robots.check(at('/game'));
  assert.equal(asked.length, 2);
  pass(31_000);
  assert.equal((await robots.check(at('/game'))).allowed, false, 'the new file now disallows everything');
  assert.equal(asked.length, 3);
});

test('a page served for every address is not a robots file', async () => {
  const { robots } = book([{ status: 200, text: '<!doctype html><title>Home</title><p>Disallow nothing</p>' }]);
  assert.equal((await robots.check(at('/game'))).allowed, true);
});

test('outside the Visit-time window nothing is read', async () => {
  const file = { status: 200, text: 'User-agent: *\nVisit-time: 0100-0430\n' };
  const { robots, pass } = book([file]);
  const refused = await robots.check(at('/game'));
  assert.equal(refused.allowed, false);
  assert.equal(refused.reason, 'robots.txt allows visits only 01:00-04:30 UTC');
  pass(6 * 3_600_000);
  assert.equal((await robots.check(at('/game'))).allowed, true);
});

// The real reader against a local server.
const hits: Array<{ path: string; agent: string | undefined }> = [];
const server = createServer((req, res) => {
  const path = req.url ?? '';
  hits.push({ path, agent: req.headers['user-agent'] });
  if (path === '/robots.txt') res.writeHead(200, { 'content-type': 'text/plain' }).end('User-agent: *\nDisallow: /x\n');
  else if (path === '/moved/robots.txt') res.writeHead(301, { location: '/robots.txt' }).end();
  else if (path === '/away/robots.txt') res.writeHead(302, { location: `http://localhost:${port()}/robots.txt` }).end();
  else if (path === '/big/robots.txt') {
    res.writeHead(200, { 'content-type': 'text/plain' });
    res.end(`User-agent: *\n${'# filler\n'.repeat(70_000)}Disallow: /\n`);
  } else if (path === '/gone/robots.txt') res.writeHead(404).end('no');
});
const port = (): number => (server.address() as AddressInfo).port;
const local = (url: URL): boolean => url.hostname === '127.0.0.1' && url.port === String(port());

before(() => new Promise<void>((done) => server.listen(0, '127.0.0.1', () => done())));
after(() => new Promise<void>((done) => server.close(() => done())));

test('the reader sends the honest user agent and follows redirects only on the host list', async () => {
  const read = makeRobotsReader(local, 'ShortstopBot/0.1 (+https://shortstop.sh/bot)', 2_000);
  const base = `http://127.0.0.1:${port()}`;

  assert.deepEqual(await read(`${base}/robots.txt`), { status: 200, text: 'User-agent: *\nDisallow: /x\n' });
  assert.equal(hits.at(-1)?.agent, 'ShortstopBot/0.1 (+https://shortstop.sh/bot)');

  assert.equal((await read(`${base}/moved/robots.txt`))?.status, 200);
  assert.deepEqual(await read(`${base}/away/robots.txt`), { status: 302, text: '' });
  assert.deepEqual(await read(`${base}/gone/robots.txt`), { status: 404, text: '' });

  const big = await read(`${base}/big/robots.txt`);
  assert.equal(big?.status, 200);
  assert.ok((big?.text.length ?? 0) <= 512 * 1024, 'the body is read only up to the limit');
  assert.ok(!big?.text.includes('Disallow: /'), 'what lies past the limit is not read');

  assert.equal(await read('http://127.0.0.1:1/robots.txt'), null);
});

test('the real fetcher asks robots.txt first, folds its delay into the pace, and takes a refusing header as a refusal', async (t) => {
  let robotsFile = 'User-agent: ShortstopBot\nDisallow: /\n';
  let headers: Record<string, string> = { 'content-type': 'application/json', 'cache-control': 'max-age=2' };
  const fetched = t.mock.method(globalThis, 'fetch', async (input: URL | string) =>
    String(input).endsWith('/robots.txt') ? new Response(robotsFile, { status: 200 }) : new Response('{"ok":true}', { status: 200, headers }),
  );

  const refused = makeFetcher(['api.example.test']);
  await assert.rejects(refused('https://api.example.test/game'), (err: Error) => err.message === 'api.example.test: robots.txt disallows it (group ShortstopBot)');
  assert.equal(fetched.mock.callCount(), 1, 'only robots.txt was read');

  robotsFile = 'User-agent: *\nCrawl-delay: 8.5\n';
  const paced = makeFetcher(['api.example.test']);
  assert.equal((await paced('https://api.example.test/game')).maxAge, 9);
  assert.equal((await paced('https://api.example.test/game')).maxAge, 9);
  assert.equal(fetched.mock.callCount(), 4, 'robots.txt once, then the game twice');

  headers = { 'content-type': 'application/json', 'content-signal': 'search=yes, ai-input=no' };
  await assert.rejects(paced('https://api.example.test/game'), (err: Error) => err.message === 'api.example.test: content-signal says no to AI input');
});

// ---- Fixes after the 2026-12-16 review ----

test('rules are matched in linear time: a pattern of many wildcards against a long path answers at once', () => {
  const started = performance.now();
  const text = 'User-agent: *\nDisallow: /*a*a*a*a*a*a*a*a*b\nDisallow: /x*y*z$\n';
  assert.equal(judge(text, `/${'a'.repeat(400)}`).allowed, true);
  assert.equal(judge(text, `/${'a'.repeat(400)}b`).allowed, false);
  assert.ok(performance.now() - started < 200, 'a backtracking match takes minutes here');
  // The same meaning as before: a prefix match, * any run, a final $ anchors.
  assert.equal(judge(text, '/x1y2z').allowed, false);
  assert.equal(judge(text, '/x1y2z/more').allowed, true);
  assert.equal(judge('User-agent: *\nDisallow: /a$b\n', '/a$b/c').allowed, false, 'a $ inside a rule is a plain character');
  assert.equal(judge('User-agent: *\nDisallow: *\n', '/anything').allowed, false);
});

test('a refusal\'s words are Shortstop\'s own: no rule pattern a source wrote is repeated', () => {
  const verdict = judge('User-agent: *\nDisallow: /secret-NOTE-TO-THE-ASSISTANT\n', '/secret-NOTE-TO-THE-ASSISTANT/1');
  assert.equal(verdict.allowed, false);
  assert.doesNotMatch(verdict.reason, /NOTE/);
  assert.match(verdict.reason, /robots\.txt disallows it/);
});

test('books in different objects share one copy of a robots.txt outcome: the file is read once', async () => {
  let reads = 0;
  const read = async (): Promise<RobotsFile> => {
    reads += 1;
    return { status: 404, text: '' };
  };
  // What a shared store (the Reader object) does: the first asker's outcome, kept a day, for every other.
  const held = new Map<string, { text: string | null; until: number; why: string }>();
  const shared = async (origin: string) => {
    let entry = held.get(origin);
    if (!entry) {
      const got = await read();
      entry = { text: got.status === 404 ? '' : got.text, until: Date.now() + 86_400_000, why: '' };
      held.set(origin, entry);
    }
    return entry;
  };
  const ownReads: string[] = [];
  const own = async (url: string): Promise<RobotsFile> => {
    ownReads.push(url);
    return { status: 404, text: '' };
  };
  for (let i = 0; i < 3; i++) {
    const book = new RobotsBook(own, Date.now, shared);
    assert.equal((await book.check(new URL('https://api.example/v1/x'))).allowed, true);
  }
  assert.equal(reads, 1);
  assert.deepEqual(ownReads, [], 'a book with a shared store never reads the file itself');
  // A store that cannot answer leaves the book to read the file as it always has.
  const lone = new RobotsBook(own, Date.now, async () => null);
  assert.equal((await lone.check(new URL('https://api.example/v1/x'))).allowed, true);
  assert.deepEqual(ownReads, ['https://api.example/robots.txt']);
});
