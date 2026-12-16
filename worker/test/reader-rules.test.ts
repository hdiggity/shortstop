// The Worker's ports of scripts/sources.mjs (worker/src/reader/rules.ts) and its robots rules (worker/src/robots.ts),
// held to the script's own results: the same address for every call the registry's examples make, the same
// refusal for every bad value, the same robots verdict for every fixture and path. Then the two checks only the
// Worker makes: which hosts a source may be read from, and that a built address kept its template's host.

import assert from 'node:assert/strict';
import { existsSync, readFileSync, readdirSync } from 'node:fs';
import { join } from 'node:path';
import { test } from 'node:test';
import * as script from '../../scripts/sources.mjs';
import { USER_AGENT, allowHosts } from '../src/fetcher.ts';
import type { RegistryParam, RegistrySource } from '../src/mcp/types.ts';
import { builtUrlOk, callUrl, hostsOf, paramValue, shape, signalsRefuse } from '../src/reader/rules.ts';
import { AGENT, RobotsBook, fetcherMakersRefusing, judge } from '../src/robots.ts';

const FIXTURES = join(import.meta.dirname, 'fixtures', 'reader');
const ROOT = join(import.meta.dirname, '..', '..');
const read = (name: string): string => readFileSync(join(FIXTURES, name), 'utf8');

const fixtureSources = (): RegistrySource[] => (JSON.parse(read('registry.json')) as { sources: RegistrySource[] }).sources;

/** The fixture registry, and the built one when it is there (it is made by `node scripts/sources.mjs index`). */
function registries(): Array<{ name: string; sources: RegistrySource[] }> {
  const out = [{ name: 'fixtures/reader/registry.json', sources: fixtureSources() }];
  const built = join(ROOT, 'site', 'data', 'registry.json');
  if (existsSync(built)) {
    try {
      out.push({ name: 'site/data/registry.json', sources: (JSON.parse(readFileSync(built, 'utf8')) as { sources: RegistrySource[] }).sources });
    } catch {
      // A registry half written by another run: the fixture still holds every rule.
    }
  }
  return out;
}

const callable = (src: RegistrySource) => (src.endpoints ?? []).filter((e) => e.params !== undefined);
const examples = (params: Record<string, RegistryParam>): Record<string, string> =>
  Object.fromEntries(Object.entries(params).filter(([, p]) => p.example !== undefined).map(([name, p]) => [name, String(p.example)]));

// Values a caller might send, good and bad, for every type.
const TRICKY: unknown[] = [
  '', ' ', '  2026  ', '0', '007', '-1', '1e3', '12.5', '2026', '1899', '1800', '2100', '1999',
  '2026-12-14', '2026-02-29', '2028-02-29', '2026-13-01', '2026-00-10', '2026-1-5', ' 2026-12-14 ', '2026-12-14T00:00:00Z', '+002026-12-14',
  'buf', 'BUF', 'a.b', '.hidden', '..', '.', '%2e%2e', '%2E', 'a/b', 'a\\b', 'a b', 'q&a', '100%', 'nhl', 'NHL', 'icehockey_nhl', 'us',
  'Buffalo, NY', "O'Reilly", 'São Paulo', 'Zürich', 'Sabres & Leafs', '1+1', 'x:y', 'under_score', 'a;b', 'a#b', 'a?b', '<b>', '"q"', '{date}',
  'x'.repeat(80), 'x'.repeat(81), 'x'.repeat(100), 'x'.repeat(101), 'x'.repeat(120), 'x'.repeat(121), '9'.repeat(15), '9'.repeat(16),
  'a\u0000b', 'tab\there', 'line\nbreak', '\u{1F600}', 'ﬁ', '١٢٣', null, undefined, 0, 42, 2026, true, {}, [],
];

test('the user agent is the script\'s, exactly', () => {
  assert.equal(USER_AGENT, script.UA);
  assert.equal(USER_AGENT, 'ShortstopBot/0.1 (+https://shortstop.sh/bot)');
});

test('paramValue gives the script\'s value for every parameter and every value', () => {
  let checked = 0;
  for (const { name, sources } of registries()) {
    for (const src of sources) {
      for (const ep of callable(src)) {
        for (const [param, p] of Object.entries(ep.params)) {
          for (const raw of [...TRICKY, p.example, p.default, ...(p.values ?? [])]) {
            assert.equal(paramValue(p, raw), script.paramValue(p, raw), `${name} ${src.id} ${ep.name} ${param} ${JSON.stringify(raw)}`);
            checked++;
          }
        }
      }
    }
  }
  assert.ok(checked > 1000, `only ${checked} values checked`);
});

test('callUrl builds the script\'s address, or gives its error, for every callable endpoint', () => {
  let addresses = 0;
  let errors = 0;
  for (const { name, sources } of registries()) {
    for (const src of sources) {
      const same = (endpoint: string, given: Record<string, string>, why: string): void => {
        const ours = callUrl(src, endpoint, given);
        assert.deepEqual(ours, script.callUrl(src, endpoint, given), `${name} ${src.id} ${endpoint} ${why}`);
        if ('error' in ours) errors++;
        else addresses++;
      };
      same('no-such-endpoint', {}, 'unknown endpoint');
      for (const ep of callable(src)) {
        const good = examples(ep.params);
        same(ep.name, good, 'examples');
        same(ep.name, {}, 'defaults only');
        same(ep.name, { ...good, nope: '1' }, 'an unknown parameter');
        for (const param of Object.keys(ep.params)) {
          for (const raw of TRICKY) {
            if (typeof raw !== 'string') continue;
            same(ep.name, { ...good, [param]: raw }, `${param}=${JSON.stringify(raw)}`);
          }
        }
      }
    }
  }
  assert.ok(addresses > 50 && errors > 50, `${addresses} addresses and ${errors} errors`);
});

test('callUrl fills the fixture\'s templates as the script does', () => {
  const sources = fixtureSources();
  const src = sources.find((s) => s.id === 'example-scores-api') as RegistrySource;
  const url = (endpoint: string, given: Record<string, string>): string => {
    const r = callUrl(src, endpoint, given);
    if ('error' in r) throw new Error(r.error);
    return r.url;
  };
  assert.equal(url('scoreboard', { date: '2026-12-14' }), 'https://api.scores.example/v1/scoreboard/2026-12-14');
  assert.equal(url('scoreboard-us', { date: '2026-12-14' }), 'https://api.scores.example/v1/board?d=12/14/2026');
  assert.equal(url('scoreboard-compact', { date: '2026-12-14' }), 'https://api.scores.example/v1/board/20261214.json');
  assert.equal(url('team-season', { team: 'buf' }), 'https://api.scores.example/v1/teams/buf/season/2026'); // the default
  assert.equal(url('league-standings', { league: 'q&a' }), 'https://api.scores.example/v1/leagues/q%26a/standings');
  assert.equal(url('league-standings', { league: '100%' }), 'https://api.scores.example/v1/leagues/100%25/standings');
  assert.equal(url('venue-weather', { location: 'Buffalo, NY', date: '2026-12-14' }), 'https://api.scores.example/v1/timeline/Buffalo%2C%20NY/2026-12-14');
  assert.equal(url('search', { query: 'Sabres & Leafs' }), 'https://api.scores.example/v1/search?q=Sabres%20%26%20Leafs&from=2026-12-01&to=2026-12-01');
  assert.deepEqual(callUrl(src, 'odds', { sport: 'icehockey_nhl' }), { error: 'this source needs the key EXAMPLE_API_KEY, which this deployment does not have' });
  assert.deepEqual(callUrl(src, 'standings-page', {}), script.callUrl(src, 'standings-page', {}));
  assert.match((callUrl(src, 'game', { id: '-1' }) as { error: string }).error, /^parameter "id" must be a int, for example 2026020536$/);
  // A text value may be '..', which, alone in a path segment, climbs out of it once the URL is parsed: that is
  // what builtUrlOk is for.
  const climb = url('venue-weather', { location: '..', date: '2026-12-14' });
  assert.equal(climb, 'https://api.scores.example/v1/timeline/../2026-12-14');
  assert.equal(builtUrlOk(climb, 'https://api.scores.example/v1/timeline/{location}/{date}'), false);
});

test('callUrl differs from the script on purpose: an inherited name is an unknown parameter', () => {
  const sources = fixtureSources();
  const src = sources.find((s) => s.id === 'example-scores-api') as RegistrySource;
  for (const name of ['constructor', 'toString', 'hasOwnProperty', '__proto__']) {
    const given = JSON.parse(`{"date": "2026-12-14", "${name}": "1"}`) as Record<string, string>;
    assert.match((callUrl(src, 'scoreboard', given) as { error: string }).error, new RegExp(`^unknown parameter "${name}"`));
    assert.equal(script.callUrl(src, 'scoreboard', given).url, 'https://api.scores.example/v1/scoreboard/2026-12-14', `the script lets ${name} through`);
  }
});

test('shape gives the script\'s outline of every fixture and registry', () => {
  const values: unknown[] = [JSON.parse(read('standings.json')), JSON.parse(read('registry.json')), null, [], {}, [[1]], 'x'.repeat(41), 'x'.repeat(40), 3, true];
  const wide: Record<string, number> = {};
  for (let i = 0; i < 45; i++) wide[`k${i}`] = i;
  values.push(wide, { a: { b: { c: { d: { e: 1 } } } } }, [{ a: [{ b: [] }] }]);
  for (const { sources } of registries()) values.push(sources.slice(0, 20));
  for (const value of values) {
    for (const depth of [0, 1, 2, 3, 5]) assert.deepEqual(shape(value, depth), script.shape(value, depth));
    assert.deepEqual(shape(value), script.shape(value));
  }
});

test('shape differs from the script on purpose: a key named __proto__ is kept as a key', () => {
  const value = JSON.parse('{"__proto__": {"x": 1}, "a": 2}') as unknown;
  const ours = shape(value) as Record<string, unknown>;
  assert.deepEqual(Object.keys(ours), ['__proto__', 'a']);
  assert.deepEqual(Object.getOwnPropertyDescriptor(ours, '__proto__')?.value, { x: 1 });
  assert.equal(Object.getPrototypeOf(ours), Object.prototype);
  assert.deepEqual(Object.keys(script.shape(value) as object), ['a']); // the script's assignment set the prototype instead
});

// ---- robots ----

const ROBOTS = readdirSync(join(FIXTURES, 'robots')).sort();
const PATHS = [
  '/', '/robots.txt', '/private/x', '/scores/live', '/scores/live?x=1', '/scores/live/public/1', '/admin', '/admin/', '/admin/status',
  '/admin/status/x', '/doc.pdf', '/doc.pdf?x=1', '/search', '/search?q=a', '/news/1', '/news', '/stats/2', '/archive/2020', '/video/1',
  '/api/v1/odds', '/api/v2/odds', '/api/v1/odds/x', '/x?session=1', '/feed.xml', '/feed.xml?y', '/tie', '/tied', '/tie/1', '/%7Euser', '/a/b/c',
];

test('robots.ts and the script agree on every robots fixture and path', () => {
  const seen = { allowed: 0, disallowed: 0, signals: 0, delays: 0, visits: 0 };
  for (const file of ROBOTS) {
    const text = read(join('robots', file));
    for (const agent of [AGENT, 'examplebot', 'nobody']) {
      const pace = script.robotsPace(text, agent);
      for (const path of PATHS) {
        const where = `${file} ${agent} ${path}`;
        const signals = script.robotsSignals(text, path, agent);
        const verdict = judge(text, path, agent);
        const makers = script.fetcherMakersRefusing(text, path);
        assert.deepEqual(fetcherMakersRefusing(text, path), makers, where);
        assert.equal(verdict.allowed, script.robotsAllows(text, path, agent).allowed && !signals.refuses && !(agent === AGENT && makers.length >= 3), where);
        assert.equal(verdict.delay, pace.delay, where);
        assert.deepEqual(verdict.visit, pace.visit, where);
        if (agent === AGENT) {
          assert.equal(signalsRefuse(text, path), signals.refuses, where);
          if (verdict.allowed) seen.allowed++;
          else seen.disallowed++;
          if (signals.refuses) seen.signals++;
          if (verdict.delay) seen.delays++;
          if (verdict.visit) seen.visits++;
        }
      }
    }
  }
  // The fixtures exercise every outcome, so agreeing means something.
  for (const [outcome, count] of Object.entries(seen)) assert.ok(count > 0, `no fixture path is ${outcome}`);
});

test('the robots fixtures say what they are for', () => {
  const t = (file: string): string => read(join('robots', file));
  assert.equal(judge(t('groups.txt'), '/private/x').allowed, true, 'the named group is followed, not *');
  assert.equal(judge(t('groups.txt'), '/admin/status').allowed, true);
  assert.equal(judge(t('groups.txt'), '/admin/status/x').allowed, false);
  assert.equal(judge(t('groups.txt'), '/doc.pdf').allowed, false);
  assert.equal(judge(t('groups.txt'), '/doc.pdf?x=1').allowed, true);
  assert.equal(judge(t('groups.txt'), '/').delay, 1.5);
  assert.equal(judge(t('pace.txt'), '/').delay, 10);
  assert.deepEqual(judge(t('pace.txt'), '/').visit, { from: 360, to: 525, text: '0600-0845' });
  assert.equal(judge(t('rate.txt'), '/').delay, 30, 'two a minute is slower than three seconds');
  assert.equal(signalsRefuse(t('signals.txt'), '/news/1'), 'AI input');
  assert.equal(signalsRefuse(t('signals.txt'), '/stats/2'), null, 'yes to AI input answers it, whatever else');
  assert.equal(signalsRefuse(t('signals.txt'), '/archive/2020'), 'bots');
  assert.equal(signalsRefuse(t('signals.txt'), '/video/1'), null, 'a line about training is not about this reader');
  assert.equal(signalsRefuse(t('signals.txt'), '/'), null);
  assert.equal(signalsRefuse(t('signals.txt'), '/tie/1'), 'AI input', 'a no wins a tie');
  assert.equal(signalsRefuse(t('named-signals.txt'), '/'), 'AI input');
  assert.equal(judge(t('api-disallow.txt'), '/v1/x').allowed, false);
  assert.equal(signalsRefuse(t('api-disallow.txt'), '/v1/x'), null, 'a disallow alone: a documented API may still be read');
  assert.equal(signalsRefuse(t('api-disallow-signal.txt'), '/v1/x'), 'AI input', 'judge stops at the disallow; signalsRefuse still sees this');
  assert.equal(judge(t('wildcards.txt'), '/tie').allowed, true, 'an Allow wins a tie');
  assert.equal(judge(t('not-robots.html'), '/anything').allowed, true);
});

test('a whole robots.txt answer reads the same in the Worker and the script, a file of usage lines alone included', async (t) => {
  const bodies: Record<string, string> = {
    'signals-only.example': 'Content-Signal: ai-input=no\n',
    'usage-only.example': 'Content-Usage: search=n\n',
    'page.example': '<!doctype html><title>Home</title><p>Welcome</p>\n',
    'plain.example': 'User-agent: *\nDisallow: /private\n',
  };
  t.mock.method(globalThis, 'fetch', async (input: string | URL) => new Response(bodies[new URL(String(input)).hostname] ?? '', { status: 200 }));
  for (const [host, text] of Object.entries(bodies)) {
    for (const path of ['/', '/private/x']) {
      const worker = await new RobotsBook(async () => ({ status: 200, text })).check(new URL(`https://${host}${path}`));
      const scripted = await script.robotsVerdict(`https://${host}${path}`);
      assert.equal(worker.allowed, scripted.verdict !== 'disallowed', `${host}${path}: the script said ${scripted.verdict} (${scripted.note})`);
    }
  }
  // The cases mean something: usage lines alone refuse, and a page with no directive is no file at all.
  assert.equal((await script.robotsVerdict('https://signals-only.example/')).verdict, 'disallowed');
  assert.equal((await script.robotsVerdict('https://usage-only.example/')).verdict, 'disallowed');
  assert.equal((await script.robotsVerdict('https://page.example/')).verdict, 'none');
});

// ---- the Worker's own checks ----

test('hostsOf: the endpoint and homepage hosts, lower case, never one with a placeholder, a port or no https', () => {
  const sources = fixtureSources();
  const byId = (id: string) => sources.find((s) => s.id === id) as RegistrySource;
  assert.deepEqual(hostsOf(byId('example-scores-api')), ['api.scores.example', 'www.scores.example']);
  assert.deepEqual(hostsOf(byId('example-stream')), ['stream.scores.example']); // wss counts; :8443, {region} and http do not
  const odd = { ...byId('example-stream'), homepage: 'https://user:secret@data.example/', endpoints: [] } as RegistrySource;
  assert.deepEqual(hostsOf(odd), []);
  const none = { ...byId('example-stream'), homepage: undefined, endpoints: undefined } as unknown as RegistrySource;
  assert.deepEqual(hostsOf(none), []);
});

test('every example call in the registries builds an address the reader may read', (t) => {
  let checked = 0;
  for (const { name, sources } of registries()) {
    for (const src of sources) {
      const allow = allowHosts(hostsOf(src));
      for (const ep of callable(src)) {
        const r = callUrl(src, ep.name, examples(ep.params));
        if ('error' in r || r.url.startsWith('wss:') || !ep.url.startsWith('https:')) continue;
        if (/^[a-z]+:\/\/[^/?#]*\{/i.test(ep.url)) continue; // a host from a value ({region}, {publication}): refused by hostsOf above
        assert.ok(builtUrlOk(r.url, ep.url), `${name} ${src.id} ${ep.name}: ${r.url}`);
        assert.ok(allow(new URL(r.url)), `${name} ${src.id} ${ep.name}: ${new URL(r.url).hostname}`);
        checked++;
      }
    }
  }
  t.diagnostic(`${checked} example addresses checked`);
  assert.ok(checked >= 8);
});

test('builtUrlOk refuses a climb, a dot segment, another host or scheme, credentials and control characters', () => {
  const template = 'https://host.example/a/{x}';
  const ok = (url: string): boolean => builtUrlOk(url, template);
  assert.equal(ok(template), true, 'the template\'s own URL');
  assert.equal(ok('https://host.example/a/b'), true);
  assert.equal(ok('https://HOST.example/a/b'), true);
  assert.equal(ok('https://host.example/a/..b'), true, 'not a dot segment');
  assert.equal(ok('https://host.example/a/b?x=../..'), true, 'the query is not a path');
  assert.equal(ok('https://host.example/a/../b'), false);
  assert.equal(ok('https://host.example/./b'), false);
  assert.equal(ok('https://host.example/a/..'), false);
  assert.equal(ok('https://host.example/a/%2e%2e/b'), false);
  assert.equal(ok('https://host.example/a/%2E/b'), false);
  assert.equal(ok('https://host.example/a/.%2e/b'), false);
  assert.equal(ok('https://host.example/a\\..\\b'), false);
  assert.equal(ok('https://other.example/a/b'), false);
  assert.equal(ok('https://host.example.other.example/a/b'), false);
  assert.equal(ok('http://host.example/a/b'), false);
  assert.equal(ok('https://host.example:443/a/b'), false);
  assert.equal(ok('https://user:pw@host.example/a/b'), false);
  assert.equal(ok('https://host.example/a/b c'), false);
  assert.equal(ok('https://host.example/a/b\tc'), false);
  assert.equal(ok('https://host.example/a/.\n./b'), false);
  assert.equal(ok('not a url'), false);
  assert.equal(builtUrlOk('https://host.example/a', 'not a template'), false);
});

// ---- Fixes after the 2026-12-16 review ----

test('the three-makers rule: three makers\' fetchers refused by name refuse ShortstopBot too; two do not', () => {
  const text = read(join('robots', 'makers.txt'));
  assert.deepEqual(fetcherMakersRefusing(text, '/scores/live'), ['OpenAI', 'Anthropic', 'Perplexity']);
  const scores = judge(text, '/scores/live');
  assert.equal(scores.allowed, false);
  assert.equal(scores.aimed, true);
  assert.match(scores.reason, /refuses by name the agents that fetch for a person's AI question from 3 makers/);
  assert.equal(judge(text, '/news/1').allowed, true, 'two makers named is about those makers');
  assert.equal(judge(text, '/').allowed, true);
  // Whom a refusal is aimed at decides whether a documented API's own documentation still counts.
  const t = (file: string): string => read(join('robots', file));
  assert.equal(judge(t('api-disallow.txt'), '/v1/x').aimed, false, 'the group for every crawler');
  assert.equal(judge(t('api-disallow-signal.txt'), '/v1/x').aimed, true, 'a usage preference with the disallow');
  assert.equal(judge('User-agent: ShortstopBot\nDisallow: /\n', '/x').aimed, true, 'a group that names this reader');
  // The script's own rule for documented APIs agrees.
  assert.equal(script.apiExcepted({ access: { basis: 'documented-api' } }, { verdict: 'disallowed', aimed: false }), true);
  assert.equal(script.apiExcepted({ access: { basis: 'documented-api' } }, { verdict: 'disallowed', aimed: true }), false);
});

test('signalsRefuse matches robots patterns in linear time, however many wildcards a source writes', () => {
  const text = `User-agent: *\nContent-Signal: /*a*a*a*a*a*a*a*a*b ai-input=no\n`;
  const started = performance.now();
  assert.equal(signalsRefuse(text, `/${'a'.repeat(300)}`), null);
  assert.equal(signalsRefuse(text, `/${'a'.repeat(300)}b`), 'AI input');
  assert.ok(performance.now() - started < 200, 'a backtracking match takes minutes here');
});
