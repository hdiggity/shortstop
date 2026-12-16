// The registry reader and find_sports_sources, on fixtures: a six-source registry, an index that adds blocked, dead
// and unchecked sources, and a small sport list. A fake assets binding stands in for the Worker's static files and
// records every path asked for. The last tests read the real site/data/registry.json when it has been built.

import assert from 'node:assert/strict';
import { existsSync, readFileSync } from 'node:fs';
import { beforeEach, test } from 'node:test';
import { ANSWER_SCHEMA } from '../src/mcp/answer.ts';
import { makeAskSports } from '../src/mcp/ask.ts';
import { findSportsSources, makeFindSportsSources, REGISTRY_CITE } from '../src/mcp/sources.ts';
import type { McpEnv, ToolContext, ToolResult } from '../src/mcp/types.ts';
import {
  DATA, INDEX_URL, NEEDS_KEY, RegistryUnavailable, SPORTS, competitionOf, dataOf, endpointFit, loadRegistry, makeSportBook, matchSources,
  resetRegistryCache, searchSources, searchWant, sportOf,
} from '../src/registry.ts';
import type { SportsVocab } from '../src/registry.ts';
import { assertSchema, dialectErrors } from './schema-check.ts';

const here = (name: string) => new URL(name, import.meta.url);
const fixture = (name: string) => readFileSync(here(`./fixtures/${name}`), 'utf8');
const REGISTRY = fixture('registry.json');
const INDEX = fixture('sources-index.json');
const BOOK = makeSportBook(JSON.parse(fixture('sports.json')) as SportsVocab);
const tool = makeFindSportsSources(BOOK);
const NOW = Date.parse('2026-12-15T23:00:00Z');
const BUILT = '2026-12-15T22:12:59Z';
const PLANTED = 'planted-value-never-shown'; // stands in for a key in the environment

type Body = string | number; // a file's text, or an HTTP status to answer with
type Json = Record<string, any>;

/** The assets binding over a few files. A path given a list answers its items in turn, then repeats the last. */
function assets(files: Record<string, Body | Body[]> = { '/data/registry.json': REGISTRY, '/data/sources.json': INDEX }) {
  const asked: string[] = [];
  const turns = new Map<string, number>();
  const env = {
    THE_ODDS_API_KEY: PLANTED, // a key in the environment must never reach an answer
    ASSETS: {
      async fetch(request: Request): Promise<Response> {
        const path = new URL(request.url).pathname;
        asked.push(path);
        const entry = files[path];
        const list = Array.isArray(entry) ? entry : [entry ?? 404];
        const turn = turns.get(path) ?? 0;
        turns.set(path, turn + 1);
        const body = list[Math.min(turn, list.length - 1)];
        return typeof body === 'number' ? new Response('<h1>Not found</h1>', { status: body }) : new Response(body, { headers: { 'content-type': 'application/json' } });
      },
    },
  };
  return { env, asked };
}

function ctxOf(env: object): ToolContext {
  return { env: env as unknown as McpEnv, now: () => NOW, registry: () => loadRegistry(env as McpEnv), admit: async () => true };
}

/** One call, checked the way every answer must be: schema, answer equal to the text, the registry cited. */
async function call(args: Record<string, unknown>, world = assets(), t = tool, built = BUILT): Promise<{ r: ToolResult; text: string; sc: Json }> {
  const r = await t.run(args, ctxOf(world.env));
  const text = r.content[0].text;
  assertSchema(r.structuredContent, t.def.outputSchema, 'structuredContent');
  assert.equal(r.structuredContent.answer, text);
  const sc = r.structuredContent as Json;
  if (!r.isError) {
    assert.deepEqual(sc.sources, [REGISTRY_CITE]);
    assert.equal(sc.as_of, built);
    assert.equal(sc.type, 'sources');
    assert.ok(text.endsWith(`\nSource: Shortstop source registry, https://shortstop.sh/data/sources.json, built ${built.slice(0, 10)} ${built.slice(11, 19)}Z.`), text.slice(-120));
  }
  const all = JSON.stringify(r);
  assert.ok(!all.includes(PLANTED), 'a key value reached an answer');
  return { r, text, sc };
}

const ids = (sc: Json) => (sc.results as Json[]).map((x) => x.id);

beforeEach(() => resetRegistryCache());

test('the tool definition: name, annotations, the small input dialect, an output schema built on the contract', () => {
  const d = findSportsSources.def;
  assert.equal(d.name, 'find_sports_sources');
  assert.equal(d.title, 'Find sports data sources');
  assert.deepEqual(d.annotations, { title: d.title, readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false });
  assert.deepEqual(dialectErrors(d.inputSchema), []);
  assert.ok(d.description.length < 1200);
  assert.match(d.description, /^Searches Shortstop's registry of sports data sources/);
  assert.deepEqual((d.outputSchema as Json).required, (ANSWER_SCHEMA as Json).required);
  assert.ok((d.outputSchema as Json).properties.results);
});

test('the data enum is DATA in scripts/sources.mjs, word for word', () => {
  const text = readFileSync(here('../../scripts/sources.mjs'), 'utf8');
  const m = /const DATA = \[([^\]]*)\]/.exec(text);
  assert.ok(m, 'DATA not found in scripts/sources.mjs');
  const fromScript = [...m[1].matchAll(/'([^']+)'/g)].map((x) => x[1]);
  assert.deepEqual([...DATA], fromScript);
  assert.deepEqual((findSportsSources.def.inputSchema as Json).properties.data.enum, fromScript);
});

test('A3: cricket live names the readable source with its freshness, endpoints and an example read', async () => {
  const { text, sc } = await call({ sport: 'cricket', data: 'live' });
  const lines = text.split('\n');
  assert.equal(lines[0], 'Sources for cricket · live: 1 matches.');
  assert.equal(lines[1], 'cricket-live-site · Cricket Live (official) · cricket: live, scores · about 60 s behind · endpoints: scoreboard(date)');
  assert.ok(text.includes('Example: read_sports_source {"source":"cricket-live-site","endpoint":"scoreboard","params":["date=2026-12-14"]}'));
  assert.deepEqual(ids(sc), ['cricket-live-site']);
  assert.equal(sc.results[0].usable, true);
  assert.deepEqual(sc.results[0].endpoints, [{ name: 'scoreboard', format: 'html', params: { date: 'date' } }]); // not the pdf
  assert.deepEqual(sc.next, { tool: 'read_sports_source', arguments: { source: 'cricket-live-site', endpoint: 'scoreboard', params: ['date=2026-12-14'] }, why: sc.next.why });
  assert.equal(sc.total, 1);
});

test('A3: one source in full, with operator, freshness, attribution, every parameter, and the example', async () => {
  const { text, sc } = await call({ source: 'nhl-api-web' });
  assert.ok(text.startsWith('nhl-api-web · NHL web API (official) · verified, readable now\nOperator: National Hockey League · Home: https://www.nhl.com · Docs: none listed'));
  assert.ok(text.includes('Freshness: about 30 s behind · Access: no key (public-endpoint) · Limits: none published'));
  assert.ok(text.includes('Attribution: none asked'));
  assert.ok(text.includes('- scoreboard(date) (json, changes about every 10 s): Every NHL game on one date with score, period and clock\n  date: date as YYYY-MM-DD, required, e.g. 2026-12-14. The league\'s game day'));
  assert.ok(text.includes('- club-stats(team, season?) (json)'));
  assert.ok(text.includes('  season: four-digit year, default 2026, e.g. 2026'));
  assert.ok(text.includes('Example: read_sports_source {"source":"nhl-api-web","endpoint":"standings"}'));
  assert.ok(text.length <= 4000);
  const item = sc.results[0];
  assert.equal(item.endpoints.length, 3);
  assert.deepEqual(item.endpoints[2].params.season, { type: 'year', required: false, default: '2026', example: '2026' });
  assert.deepEqual(item.call, { source: 'nhl-api-web', endpoint: 'standings' });
});

test('registry text is cleaned: no link or bidi control from an attribution reaches the answer', async () => {
  const { text, sc } = await call({ source: 'cricket-live-site' });
  assert.ok(text.includes('Attribution: Data from Cricket Live, terms at (link removed)'));
  assert.ok(!text.includes('‮') && !JSON.stringify(sc).includes('‮'));
  assert.ok(!text.includes('cricket.example.org/terms'));
  assert.ok(text.includes('- fixtures-pdf (pdf, not read here)'));
  assert.ok(text.includes('read_sports_source reads 1'));
});

test('ordering: readability first, then endpoints for the requested data, then tier and latency', async () => {
  const { text, sc } = await call({ data: 'scores', include_unusable: true });
  // Direct score endpoints precede MLB's generic feed; unreadable sources still follow all readable ones.
  assert.deepEqual(ids(sc), ['nhl-api-web', 'cricket-live-site', 'mlb-stats-api', 'bbl-site', 'all-sports-wire', 'candidate-darts-api', 'blocked-cricket-site']);
  assert.ok(text.startsWith('Sources for scores: 7 match, 3 readable now.'));
  const usable = (sc.results as Json[]).map((x) => x.usable);
  assert.deepEqual(usable, [true, true, true, false, false, false, false]);
  // Tier before latency: official before community whatever the lag.
  const baseball = await call({ sport: 'baseball' });
  assert.deepEqual(ids(baseball.sc), ['mlb-stats-api', 'baseball-csv']);
});

test('ordering: a source that names the sport comes before one that covers every sport, whatever its tier', async () => {
  const m = await matchSources(await loadRegistry(assets().env), { sport: 'darts', includeUnusable: true, limit: 10 }, BOOK);
  // candidate-darts-api is community and all-sports-wire official, but only the first names darts.
  assert.deepEqual(m.hits.map((h) => [h.id, h.match]), [['the-odds-api', 'every-sport'], ['candidate-darts-api', 'sport'], ['all-sports-wire', 'every-sport']]);
  const { text } = await call({ sport: 'cricket', include_unusable: true });
  assert.ok(text.startsWith('Sources for cricket: 5 match, 1 readable now (3 name cricket, 2 cover every sport).'));
});

test('needs-key sources are listed only on request, as unusable, with the reason and no example read', async () => {
  const hidden = await call({ data: 'odds' });
  assert.equal(hidden.r.isError, true);
  assert.equal(hidden.sc.error.code, 'no-match');
  assert.ok(hidden.text.includes('1 source matches but cannot be read now; include_unusable true lists them'));
  assert.ok(hidden.text.includes('Next: find_sports_sources {"data":"odds","include_unusable":true}'));
  const { text, sc } = await call({ data: 'odds', include_unusable: true });
  assert.deepEqual(ids(sc), ['the-odds-api']);
  assert.equal(sc.results[0].usable, false);
  assert.equal(sc.results[0].reason, NEEDS_KEY);
  assert.ok(text.includes(`the-odds-api · The Odds API (market) · all sports: odds · ${NEEDS_KEY}`));
  assert.ok(!text.includes('Example:') && sc.next === undefined && sc.results[0].call === undefined);
});

test('no {NAME} placeholder is ever filled, and a keyed source in full offers no read', async () => {
  const { text, sc } = await call({ source: 'the-odds-api' });
  assert.ok(text.startsWith(`the-odds-api · The Odds API (market) · needs-key, ${NEEDS_KEY}`));
  assert.ok(text.includes('Access: a key (documented-api)'));
  assert.equal(sc.results[0].endpoints[0].url, 'https://api.odds.example.org/v4/sports/{sport}/odds?apiKey={THE_ODDS_API_KEY}');
  assert.ok(!text.includes('Example:') && sc.next === undefined);
});

test('the list says how many more match but cannot be read, without reading the index', async () => {
  const world = assets();
  const { text } = await call({ sport: 'cricket' }, world);
  assert.ok(text.includes('2 more sources match but cannot be read now: include_unusable true lists them.'));
  assert.deepEqual(world.asked, ['/data/registry.json']);
});

test('sources.json is read only when include_unusable is true, then kept', async () => {
  const world = assets();
  await call({ sport: 'ice-hockey' }, world);
  await call({ source: 'nhl-api-web' }, world);
  await call({ source: 'dead-hockey-feed' }, world); // not in the callable registry: no-match, and still no index read
  assert.deepEqual(world.asked, ['/data/registry.json']);
  const { sc } = await call({ sport: 'ice-hockey', include_unusable: true }, world);
  // Readable first; then the registry's keyed source (it covers every sport); then unchecked, blocked, dead.
  assert.deepEqual(ids(sc), ['nhl-api-web', 'the-odds-api', 'all-sports-wire', 'refused-hockey-site', 'dead-hockey-feed']);
  await call({ sport: 'hockey', include_unusable: true }, world);
  assert.deepEqual(world.asked, ['/data/registry.json', '/data/sources.json']);
});

test('include_unusable shows blocked, dead and unchecked sources with the reason', async () => {
  const { text, sc } = await call({ sport: 'ice-hockey', include_unusable: true });
  const reason = Object.fromEntries((sc.results as Json[]).map((x) => [x.id, x.reason ?? null]));
  assert.deepEqual(reason, {
    'nhl-api-web': null,
    'the-odds-api': NEEDS_KEY,
    'all-sports-wire': 'candidate: not checked yet',
    'refused-hockey-site': 'blocked: a usage preference or its servers refuse this reader',
    'dead-hockey-feed': 'dead: gone',
  });
  assert.ok(text.includes('dead-hockey-feed · Old Hockey Feed (official) · ice-hockey: live · dead: gone'));
  const blocked = await call({ source: 'blocked-cricket-site', include_unusable: true });
  assert.ok(blocked.text.startsWith('blocked-cricket-site · Cricket Scores Hub (aggregator) · blocked, blocked: its robots.txt disallows this reader'));
  assert.ok(blocked.text.includes('Not readable through Shortstop: blocked: its robots.txt disallows this reader.'));
  assert.equal(blocked.sc.results[0].robots, 'disallowed');
});

test('a registry that is not built is source-down, is not kept, and the next call reads it', async () => {
  const world = assets({ '/data/registry.json': [404, REGISTRY], '/data/sources.json': INDEX });
  const first = await call({ sport: 'cricket' }, world);
  assert.equal(first.r.isError, true);
  assert.equal(first.sc.error.code, 'source-down');
  assert.ok(first.text.startsWith('The registry is not built: node scripts/sources.mjs index.'));
  const second = await call({ sport: 'cricket' }, world);
  assert.equal(second.r.isError, undefined);
  assert.deepEqual(ids(second.sc), ['cricket-live-site']);
  assert.deepEqual(world.asked, ['/data/registry.json', '/data/registry.json']);
  // loadRegistry itself rejects with the reason.
  resetRegistryCache();
  await assert.rejects(loadRegistry(assets({}).env), (err: unknown) => err instanceof RegistryUnavailable && /not built: node scripts\/sources\.mjs index/.test(err.message));
  resetRegistryCache();
  await assert.rejects(loadRegistry(assets({ '/data/registry.json': '<!doctype html>' }).env), RegistryUnavailable);
});

test('an index that cannot be read leaves the registry answering, says so, and is asked again next time', async () => {
  const world = assets({ '/data/registry.json': REGISTRY, '/data/sources.json': [404, INDEX] });
  const first = await call({ sport: 'ice-hockey', include_unusable: true }, world);
  assert.deepEqual(ids(first.sc), ['nhl-api-web', 'the-odds-api']);
  assert.ok(first.text.includes('The index of blocked, dead and unchecked sources could not be read this time'));
  const second = await call({ sport: 'ice-hockey', include_unusable: true }, world);
  assert.equal(second.sc.results.length, 5);
});

test('refusals: no filter, an unknown sport, an unknown source, an address', async () => {
  for (const args of [{}, { include_unusable: true, limit: 5 }, { sport: '  ' }]) {
    const { sc, text } = await call(args);
    assert.equal(sc.error.code, 'bad-argument', JSON.stringify(args));
    assert.ok(text.includes('Give sport, data, competition, query or source.'));
  }
  const sport = await call({ sport: 'crickett' });
  assert.equal(sport.sc.error.code, 'bad-argument');
  assert.ok(sport.text.includes("'Cricket' (cricket)"), sport.text);
  assert.ok(sport.text.includes('Next: find_sports_sources {"sport":"cricket"}'));
  const source = await call({ source: 'nhl-api' });
  assert.equal(source.sc.error.code, 'no-match');
  assert.ok(source.text.includes('Nearest ids: nhl-api-web'), source.text);
  assert.ok(source.text.includes('include_unusable true'));
  const address = await call({ query: 'https://example.org/scores' });
  assert.equal(address.sc.error.code, 'refused');
  const pattern = await call({ source: 'NHL API' });
  assert.equal(pattern.sc.error.code, 'bad-argument');
  const none = await call({ competition: 'AHL' });
  assert.equal(none.sc.error.code, 'no-match');
});

test('competition and query filters', async () => {
  const bbl = await call({ competition: 'Big Bash League', include_unusable: true });
  assert.deepEqual(ids(bbl.sc), ['cricket-live-site', 'bbl-site', 'blocked-cricket-site']);
  const phrase = await call({ competition: 'big bash' });
  assert.deepEqual(ids(phrase.sc), ['cricket-live-site']);
  assert.deepEqual(ids((await call({ query: 'national hockey league' })).sc), ['nhl-api-web']); // operator
  assert.deepEqual(ids((await call({ query: 'hockey' })).sc), ['nhl-api-web']); // an alias names the sport
  assert.deepEqual(ids((await call({ query: 'standings' })).sc), ['nhl-api-web']); // a data word: rankings
  assert.deepEqual(ids((await call({ query: 'mlb stats' })).sc), ['mlb-stats-api']);
  assert.deepEqual(ids((await call({ query: 'cricket data sources' })).sc), ['cricket-live-site']);
});

test('limit cuts the list and says how many more match', async () => {
  const { text, sc } = await call({ data: 'scores', limit: 1 });
  assert.deepEqual(ids(sc), ['nhl-api-web']);
  assert.equal(sc.total, 3);
  assert.equal(sc.shown, 1);
  assert.ok(text.startsWith('Sources for scores: 3 match; the first 1 shown.'));
  assert.ok(text.includes('2 more: narrow with sport, data, competition or query, or raise limit (most 25).'));
  const top = await searchSources(await loadRegistry(assets().env), { data: 'scores', limit: 2 }, BOOK);
  assert.deepEqual(top.map((h) => h.id), ['nhl-api-web', 'cricket-live-site']);
});

test('the sport list: ids, names, aliases, accents, plurals and families', () => {
  assert.equal(BOOK.of('hockey'), 'ice-hockey');
  assert.equal(BOOK.of('Ice Hockey'), 'ice-hockey');
  assert.equal(BOOK.of('ice-hockey'), 'ice-hockey');
  assert.equal(BOOK.of('ice_hockey'), 'ice-hockey');
  assert.equal(BOOK.of('table tennis'), 'table-tennis');
  assert.equal(BOOK.of('Ping Pong'), 'table-tennis');
  assert.equal(BOOK.of('fútbol'), 'soccer');
  assert.equal(BOOK.of('futbol'), 'soccer');
  assert.equal(BOOK.of('dart'), 'darts');
  assert.equal(BOOK.of('CS2'), 'counter-strike');
  assert.equal(BOOK.of('curling'), null);
  assert.equal(BOOK.of('x'.repeat(200)), null);
  assert.deepEqual([...BOOK.family('soccer')].sort(), ['futsal', 'soccer']);
  assert.deepEqual([...BOOK.family('futsal')].sort(), ['futsal', 'soccer']);
  assert.deepEqual([...BOOK.family('esports')].sort(), ['counter-strike', 'esports']);
  assert.deepEqual(BOOK.nearest('crickett', 1), ['cricket']);
  assert.equal(dataOf('standings'), 'rankings');
  assert.equal(dataOf('transfers'), 'transactions');
  assert.equal(dataOf('Play-by-play'), 'play-by-play');
  assert.equal(dataOf('odds'), 'odds');
  assert.equal(dataOf('score'), 'scores');
  assert.equal(dataOf('banana'), null);
});

test('the bundled sources/sports.json: every id names itself, every name and alias its sport', () => {
  const vocab = JSON.parse(readFileSync(here('../../sources/sports.json'), 'utf8')) as SportsVocab;
  for (const [id, sport] of Object.entries(vocab)) {
    assert.equal(sportOf(id), id);
    assert.equal(sportOf(sport.name), id, sport.name);
    for (const alias of sport.aliases ?? []) assert.equal(sportOf(alias), id, alias);
    if (sport.parent) assert.ok(vocab[sport.parent], `${id} has an unknown parent ${sport.parent}`);
  }
  assert.equal(SPORTS.ids.length, Object.keys(vocab).length);
});

// ---- The real registry, when `node scripts/sources.mjs index` has written it ----

const REAL = here('../../site/data/registry.json');
const REAL_INDEX = here('../../site/data/sources.json');
const built = existsSync(REAL) && existsSync(REAL_INDEX);
const realWorld = () => assets({ '/data/registry.json': readFileSync(REAL, 'utf8'), '/data/sources.json': readFileSync(REAL_INDEX, 'utf8') });

test('the real registry loads whole: every source, every endpoint with a format and a params object', { skip: !built && 'site/data/registry.json is not built' }, async () => {
  const file = JSON.parse(readFileSync(REAL, 'utf8')) as Json;
  const reg = await loadRegistry(realWorld().env);
  assert.equal(reg.sources.length, file.sources.length);
  assert.equal(reg.byId.size, file.sources.length);
  for (const s of reg.sources) {
    for (const ep of s.endpoints) {
      assert.equal(typeof ep.format, 'string', `${s.id}/${ep.name}`);
      assert.ok(ep.params && typeof ep.params === 'object' && !Array.isArray(ep.params), `${s.id}/${ep.name}`);
    }
  }
});

test('the real registry stays inside the budgets: 170 a source, 4,500 a list, 4,000 one source', { skip: !built && 'site/data/registry.json is not built' }, async () => {
  const world = realWorld();
  const reg = await loadRegistry(world.env);
  // The real registry is rebuilt as sources change, so its own build time is the one every answer must carry.
  const run = (args: Record<string, unknown>) => call(args, world, findSportsSources, reg.built);
  const queries: Array<Record<string, unknown>> = [{ sport: 'ice-hockey', limit: 25 }, { sport: 'soccer', limit: 25, include_unusable: true },
    { data: 'odds', limit: 25 }, { sport: 'cricket', data: 'live' }, { data: 'news', limit: 25, include_unusable: true }, { query: 'league', limit: 25 }];
  for (const q of queries) {
    const { r, text } = await run(q);
    if (r.isError) continue;
    assert.ok(text.length <= 4500, `${JSON.stringify(q)}: ${text.length}`);
    const lines = text.split('\n');
    for (const line of lines.slice(1, 1 + (r.structuredContent.shown as number))) assert.ok(line.length <= 170, `${JSON.stringify(q)}: ${line.length} ${line}`);
    assert.ok(JSON.stringify(r.content).length + JSON.stringify(r.structuredContent).length < 30_000);
  }
  let longest = 0;
  for (const s of reg.sources) {
    const { r, text } = await run({ source: s.id });
    assert.equal(r.isError, undefined, s.id);
    assert.ok(text.length <= 4000, `${s.id}: ${text.length}`);
    assert.ok(JSON.stringify(r.content).length + JSON.stringify(r.structuredContent).length < 30_000, s.id);
    longest = Math.max(longest, text.length);
  }
  assert.ok(longest > 0);
});

// ---- Search quality, on sources copied from the real registry (fixtures/registry-search.json) and the bundled sport list ----

const SEARCH = fixture('registry-search.json');
const SEARCH_BUILT = (JSON.parse(SEARCH) as Json).built as string;
const searchWorld = () => assets({ '/data/registry.json': SEARCH, '/data/sources.json': INDEX });
const find = (args: Record<string, unknown>) => call(args, searchWorld(), findSportsSources, SEARCH_BUILT);
/** The line a list gives one source. */
const lineOf = (text: string, id: string) => text.split('\n').find((l) => l.startsWith(`${id} · `)) ?? '';
/** League values a call's parameters carry ('tag=nba' carries nba). */
const LEAGUE_VALUES = new Set(['nba', 'wnba', 'nfl', 'nhl', 'mlb', 'mls', 'epl', 'ahl', 'khl', 'ufc', 'atp', 'wta', 'ipl', 'bbl', 'f1', 'nascar']);
const leaguesIn = (args: Json | undefined) => ((args?.params ?? []) as string[]).map((p) => p.slice(p.indexOf('=') + 1).toLowerCase()).filter((v) => LEAGUE_VALUES.has(v));

test('competitionOf, searchWant and endpointFit: competitions named as sports, and the endpoint for a kind of data', () => {
  assert.equal(competitionOf('F1')?.sport, 'motorsport');
  assert.equal(competitionOf('formula one')?.names[0], 'Formula 1');
  assert.equal(competitionOf('Premier League')?.sport, 'soccer');
  assert.equal(competitionOf('cricket'), null);
  const w = searchWant({ sport: 'NBA', query: 'standings' });
  assert.equal(w.sport, 'basketball');
  assert.ok(w.comps.includes('nba') && w.comps.includes('national basketball association'));
  assert.equal(w.kind, 'rankings');
  assert.deepEqual(searchWant({ query: 'formula 1 lap times' }).words, ['lap', 'times']);
  const ep = (name: string, about: string) => ({ name, url: 'https://x.example.org/', format: 'json', about, cadence_s: null, params: {} });
  assert.ok(endpointFit(ep('standings', ''), { kind: 'rankings', words: [] }) > endpointFit(ep('scoreboard-now', 'Every game today'), { kind: 'rankings', words: [] }));
  assert.equal(endpointFit(ep('injury-table', 'Injuries by club'), { kind: 'rankings', words: [] }), 0);
  assert.ok(endpointFit(ep('laps', 'Every lap one driver drove: lap time, sector times'), { kind: null, words: ['lap', 'times'] }) >= 3);
});

test('an NHL standings search lists and reads a standings endpoint first, never scoreboard-now', async () => {
  // The searches ask_sports makes for "NHL standings", narrowest first, and the same question as words.
  for (const args of [{ sport: 'ice-hockey', data: 'rankings', competition: 'NHL' }, { sport: 'ice-hockey', data: 'rankings' }, { query: 'nhl standings' }]) {
    const { text, sc } = await find(args);
    const nhl = (sc.results as Json[]).find((h) => h.id === 'nhl-api-web');
    assert.ok(nhl, JSON.stringify(args));
    assert.deepEqual(nhl.call, { source: 'nhl-api-web', endpoint: 'standings' }, JSON.stringify(args));
    assert.equal(nhl.endpoints[0].name, 'standings'); // ask_sports finds the call's endpoint among those listed
    assert.match(lineOf(text, 'nhl-api-web'), /endpoints: standings(?:,| |$)/);
  }
  const { text, sc } = await find({ sport: 'ice-hockey', data: 'rankings', competition: 'NHL' });
  assert.deepEqual(ids(sc).slice(0, 3), ['nhl-api-web', 'cbs-sports', 'nhl-edge']);
  assert.ok(text.includes('Example: read_sports_source {"source":"nhl-api-web","endpoint":"standings"}'), text);
  assert.deepEqual(sc.next.arguments, { source: 'nhl-api-web', endpoint: 'standings' });
  // A source whose standings need the league gets the league asked about from its own list of values.
  assert.deepEqual((sc.results as Json[]).find((h) => h.id === 'cbs-sports')?.call, { source: 'cbs-sports', endpoint: 'standings', params: ['league=nhl'] });
});

test('ask_sports keeps the NHL standings endpoint in its fallback when the Reader cannot answer', async () => {
  const world = searchWorld();
  const env = { ...world.env, BOARD: { getByName: () => ({ fetch: async () => Response.json({ error: 'source_down', message: 'down' }, { status: 502 }) }) } };
  const r = await makeAskSports().run({ question: 'NHL standings' }, ctxOf(env));
  const text = r.content[0].text;
  assert.match(text, /The reader did not answer this time\. Nothing was read\./);
  assert.match(text, /Next: read_sports_source \{"source":"nhl-api-web","endpoint":"standings",/, text);
  const next = (r.structuredContent as Json).next;
  assert.equal(next.tool, 'read_sports_source');
  assert.equal(next.arguments.source, 'nhl-api-web');
  assert.equal(next.arguments.endpoint, 'standings');
  assert.match(next.arguments.pick, /standings\.points/);
  assert.equal(next.arguments.max_chars, 12000);
});

test('NBA standings put a direct standings endpoint before a generic fantasy season endpoint', async () => {
  for (const args of [{ sport: 'NBA', data: 'rankings' }, { sport: 'basketball', competition: 'NBA', data: 'rankings' }, { query: 'nba standings' }]) {
    const world = assets({ '/data/registry.json': fixture('source-ranking.json'), '/data/sources.json': INDEX });
    const { sc } = await call({ ...args, limit: 25 }, world, findSportsSources, SEARCH_BUILT);
    const results = sc.results as Json[];
    const cbs = results.findIndex((hit) => hit.id === 'cbs-sports');
    const fantasy = results.findIndex((hit) => hit.id === 'espn-fantasy-api');
    assert.ok(cbs >= 0 && fantasy >= 0, JSON.stringify(args));
    assert.ok(cbs < fantasy, JSON.stringify(results.map((hit) => hit.id)));
    assert.deepEqual(results[cbs].call, { source: 'cbs-sports', endpoint: 'standings', params: ['league=nba'] });
  }
});

test('no ready call carries another competition\'s values: darts and table tennis never get Polymarket\'s NBA events', async () => {
  const searches: Array<Record<string, unknown>> = [{ sport: 'darts' }, { sport: 'darts', data: 'odds' }, { sport: 'darts', data: 'markets' }, { sport: 'darts', data: 'scores' },
    { sport: 'table tennis' }, { sport: 'table-tennis', data: 'odds' }, { sport: 'table-tennis', data: 'markets' }, { query: 'pdc darts' }, { data: 'odds', limit: 25 }];
  for (const args of searches) {
    const { r, text, sc } = await find(args);
    if (r.isError) continue;
    for (const h of sc.results as Json[]) assert.deepEqual(leaguesIn(h.call), [], `${JSON.stringify(args)}: ${h.id} ${JSON.stringify(h.call)}`);
    if (sc.next?.tool === 'read_sports_source') assert.deepEqual(leaguesIn(sc.next.arguments), [], JSON.stringify(args));
    assert.ok(!text.includes('tag=nba'), `${JSON.stringify(args)}\n${text}`);
  }
  // The read Polymarket needs a tag for is offered with a named placeholder, and the next step is the source in full.
  const { text, sc } = await find({ sport: 'darts', data: 'odds' });
  const gamma = (sc.results as Json[]).find((h) => h.id === 'polymarket-gamma-api');
  assert.ok(gamma && gamma.usable && gamma.call === undefined, JSON.stringify(gamma));
  const top = (sc.results as Json[]).find((h) => h.usable)!;
  if (top.call === undefined) {
    assert.match(text, new RegExp(`\\nExample, each <…> filled in first: read_sports_source \\{"source":"${top.id}",`));
    assert.deepEqual(sc.next, { tool: 'find_sports_sources', arguments: { source: top.id }, why: sc.next.why });
  }
  // A value is filled from the competition asked about: the NBA's own tag for an NBA question, the NHL's in full.
  const nba = await find({ sport: 'basketball', data: 'odds', competition: 'NBA' });
  assert.deepEqual((nba.sc.results as Json[]).find((h) => h.id === 'polymarket-gamma-api')?.call, { source: 'polymarket-gamma-api', endpoint: 'events', params: ['tag=nba'] });
  const nhl = await find({ source: 'polymarket-gamma-api', competition: 'NHL' });
  assert.ok(nhl.text.includes('Example: read_sports_source {"source":"polymarket-gamma-api","endpoint":"events","params":["tag=nhl"]}'), nhl.text);
  const bare = await find({ source: 'polymarket-gamma-api' });
  assert.ok(bare.text.includes('Example, each <…> filled in first: read_sports_source {"source":"polymarket-gamma-api","endpoint":"events","params":["tag=<tag>"]}'), bare.text);
  assert.equal(bare.sc.next, undefined);
  assert.equal(bare.sc.results[0].call, undefined);
});

test('relevance before tier: the NBA\'s own sources lead "nba", Formula 1\'s lead "formula 1", wherever they are asked', async () => {
  for (const args of [{ query: 'nba' }, { query: 'NBA' }, { sport: 'nba' }, { competition: 'NBA' }]) {
    const { sc } = await find(args);
    assert.equal(ids(sc)[0], 'nba-referee-assignments', JSON.stringify(args));
    assert.ok(!ids(sc).slice(0, 3).includes('bal-site'), JSON.stringify(args)); // the Basketball Africa League, run with the NBA
  }
  const asSport = await find({ sport: 'NBA' });
  assert.ok(asSport.text.startsWith('Sources for NBA: '), asSport.text.split('\n')[0]);
  for (const args of [{ query: 'formula 1' }, { query: 'F1' }, { query: 'Formula One' }, { sport: 'formula 1' }, { competition: 'Formula 1' }]) {
    const { sc } = await find(args);
    assert.deepEqual(ids(sc).slice(0, 3).sort(), ['fia-documents', 'jolpica-f1', 'openf1'], JSON.stringify(args));
  }
  // 'formula 1' names a competition, not just motorsport: NASCAR, IMSA and DTM are not Formula 1's.
  const f1 = await find({ query: 'formula 1', limit: 25 });
  assert.ok(!ids(f1.sc).some((id) => ['nascar-cf-feeds', 'imsa-alkamel-results', 'dtm'].includes(id)), ids(f1.sc).join(' '));
});

test('words of a query match endpoints too: "formula 1 lap times" finds the laps endpoint', async () => {
  const { text, sc } = await find({ query: 'formula 1 lap times' });
  assert.equal(sc.results[0].id, 'openf1');
  assert.equal(sc.results[0].endpoints[0].name, 'laps');
  assert.match(lineOf(text, 'openf1'), /endpoints: laps\(sessionKey, driverNumber\)/);
  // The laps read needs a session and a driver from the question: no ready call, a template naming where each comes from.
  assert.equal(sc.results[0].call, undefined);
  assert.ok(text.includes('Example, each <…> filled in first: read_sports_source {"source":"openf1","endpoint":"laps","params":["sessionKey=<sessionKey from sessions>","driverNumber=<driverNumber from session-result>"]}'), text);
  assert.deepEqual(sc.next, { tool: 'find_sports_sources', arguments: { source: 'openf1' }, why: sc.next.why });
  // Other words rank rather than filter once one matches: Premier League standings, never FIDE ratings or Liga ACB.
  const pl = await find({ query: 'premier league standings', limit: 25 });
  assert.equal(ids(pl.sc)[0], 'premier-league-pulselive');
  assert.deepEqual(pl.sc.results[0].call, { source: 'premier-league-pulselive', endpoint: 'standings' });
  for (const id of ['fide-ratings', 'acb-site', 'b-league-site', 'afl-api-v2', 'nrl-draw-data', 'pdc-darts', 'spfl-site']) assert.ok(!ids(pl.sc).includes(id), id);
  assert.ok(ids(pl.sc).includes('fpl-api'));
});

test('names in a list are cut only at a word, near 45 characters, or before their first " ("', async () => {
  let cut = 0;
  for (const args of [{ data: 'odds', limit: 25 }, { sport: 'basketball', limit: 25 }, { sport: 'motorsport', limit: 25 }]) {
    const { text, sc } = await find(args);
    for (const h of sc.results as Json[]) {
      const line = lineOf(text, h.id);
      const shown = line.slice(`${h.id} · `.length, line.indexOf(` (${h.tier}) · `));
      const full = (h.name as string).split(' (')[0];
      if (shown === full) continue;
      cut++;
      assert.ok(shown.endsWith('…') && shown.length <= 46, `${h.id}: "${shown}"`);
      const stem = shown.slice(0, -1);
      assert.ok(full.startsWith(stem) && !/[\p{L}\p{N}]/u.test(full[stem.length] ?? ' '), `${h.id}: "${shown}" cuts a word of "${full}"`);
    }
  }
  assert.ok(cut > 0, 'no name was long enough to be cut');
  const { text } = await find({ data: 'odds', limit: 25 });
  assert.match(lineOf(text, 'polymarket-gamma-api'), /^polymarket-gamma-api · Polymarket Gamma API \(market\) · /);
  assert.match(lineOf(text, 'kambi-offering-api'), /^kambi-offering-api · Kambi offering API \(market\) · /);
});
