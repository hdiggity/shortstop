// ask_sports on fixtures: the real game tools and find_sports_sources over fake Board and Room objects and a fake
// assets binding (the patterns of mcp-games.test.ts and mcp-sources.test.ts), with the clock held at 00:50Z on
// 2026-12-15, so the current slate is 2026-12-14's. Every request an object or the assets binding gets is recorded,
// the Reader answers recorded source replies, ctx.admit fails if asked again, and nothing touches the network.

import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { afterEach, beforeEach, mock, test } from 'node:test';
import type { Slate } from '../src/engine.ts';
import { anchorDate, askSports, makeAskSports, route } from '../src/mcp/ask.ts';
import { slateDate } from '../src/http.ts';
import type { Route } from '../src/mcp/ask.ts';
import { REGISTRY_CITE } from '../src/mcp/sources.ts';
import type { McpEnv, Registry, Tool, ToolContext, ToolResult } from '../src/mcp/types.ts';
import { getGame } from '../src/mcp/games.ts';
import { guardToolResult, ok } from '../src/mcp/answer.ts';
import type { GameRef, GameState } from '../src/model.ts';
import { loadRegistry, makeSportBook, resetRegistryCache } from '../src/registry.ts';
import type { SportsVocab } from '../src/registry.ts';
import { renderLine, renderMarkdown, renderText } from '../src/text.ts';
import { pickJson, slice } from '../src/reader/convert.ts';
import type { ReadRequest } from '../src/reader/reader.ts';
import { assertSchema, dialectErrors } from './schema-check.ts';

const NOW = Date.parse('2026-12-15T00:50:00Z');
const FIXTURES = join(import.meta.dirname, 'fixtures');
const fixture = (name: string) => readFileSync(join(FIXTURES, name), 'utf8');
// Current fake source validation is separate from the recorded event/start dates in these fixtures.
function validated<T>(value: T, now = NOW): T {
  const raw = value as Json;
  if (typeof raw.observed !== 'string') return value;
  const at = Date.parse(raw.observed);
  const observed = at < now - 59_000 || at > now ? new Date(now - 20_000).toISOString() : raw.observed;
  return { ...raw, observed, freshUntil: new Date(Date.parse(observed) + 60_000).toISOString(),
    ...(Array.isArray(raw.games) ? { games: raw.games.map((game: unknown) => validated(game, now)) } : {}) } as T;
}
const load = <T>(name: string): T => validated(JSON.parse(fixture(name)) as T);
const SLATE = load<Slate>('mcp-slate.json');
const NHL_LIVE = load<GameState>('mcp-state-nhl-live.json');
const MLB_LIVE = load<GameState>('mcp-state-mlb-live.json');
const STALE = load<GameState>('mcp-state-stale.json');
const BOOK = makeSportBook(load<SportsVocab>('sports.json'));
const BUILT = '2026-12-15T22:12:59Z';
const tool = makeAskSports(BOOK);
const RENDER: Record<string, (state: GameState) => string> = { line: renderLine, text: renderText, md: renderMarkdown };
const NOT_FOUND = { error: 'not_found', message: 'No such route or game. Game keys come from /api/board.' };
const KEYS = SLATE.games.map((ref) => ref.key);
const [MAG, PON, FLA_PHI, , , VAN_SJS, BUF_OTT] = KEYS;
const NHL_KEYS = KEYS.filter((key) => key.startsWith('nhl.'));
// A price as a book or a market writes one: +150, -110, 1.85, 5/2, $3, 62¢.
const PRICE = /(?:^|[\s(])[+-]\d{3,4}\b|\b\d+\.\d\d\b|\b\d+\/\d+\b|[$€£]\s?\d|\d\s?¢|\bodds of\b/i;

type Json = Record<string, any>;

/** A slate game as its room holds it when no state was recorded for it: no plays, no situation. */
function held(ref: GameRef): GameState {
  return { ...ref, situation: null, events: [], eventCount: 0, lag: { basis: 'none', seconds: null }, stale: false };
}

/** Two New York teams on one slate, for a city that names two games. */
function newYork(): Slate {
  const base = SLATE.games[4];
  const game = (key: string, code: string, name: string, other: string, otherName: string): GameRef => ({
    ...base, key, home: { ...base.home, id: code, code, name }, away: { ...base.away, id: other, code: other, name: otherName },
  });
  return {
    ...SLATE,
    games: [...SLATE.games, game('nhl.nhl.2026020540', 'NYR', 'New York Rangers', 'BOS', 'Boston Bruins'), game('nhl.nhl.2026020541', 'NYI', 'New York Islanders', 'NJD', 'New Jersey Devils')],
  };
}

/**
 * One deployment: a board answering with a slate (or an error status), rooms answering with game states, and the
 * assets binding serving the fixture registry and index. `admits` counts calls to ctx.admit when `countAdmits` is set;
 * otherwise one fails the test.
 */
function world(opts: { slate?: Slate | number; rooms?: Record<string, GameState | number>; countAdmits?: boolean } = {}) {
  const calls: string[] = [];
  const slate = opts.slate ?? validated(SLATE, Date.now());
  const games = typeof slate === 'number' ? [] : slate.games;
  const rooms = new Map<string, GameState | number>([
    ...games.map((ref) => [ref.key, held(ref)] as const),
    [NHL_LIVE.key, validated(NHL_LIVE, Date.now())],
    [MLB_LIVE.key, validated(MLB_LIVE, Date.now())],
    ...Object.entries(opts.rooms ?? {}),
  ]);
  const env = {
    ASSETS: {
      async fetch(request: Request): Promise<Response> {
        const path = new URL(request.url).pathname;
        calls.push(`assets ${path}`);
        if (path === '/data/registry.json') return new Response(fixture('registry.json'));
        if (path === '/data/sources.json') return new Response(fixture('sources-index.json'));
        return new Response('<h1>Not found</h1>', { status: 404 });
      },
    },
    BOARD: {
      getByName: () => ({
        async fetch(address: string): Promise<Response> {
          calls.push(`board ${address}`);
          const url = new URL(address);
          if (typeof slate === 'number') {
            return Response.json({ error: slate === 503 ? 'busy' : 'source_down', message: 'Shortstop cannot answer right now. Try again shortly.' }, { status: slate });
          }
          if (url.pathname === '/slate') return Response.json({ ...slate, date: url.searchParams.get('date') ?? slate.date });
          if (url.pathname === '/listed') return rooms.has(url.searchParams.get('key') ?? '') ? new Response(null, { status: 204 }) : Response.json(NOT_FOUND, { status: 404 });
          return Response.json(NOT_FOUND, { status: 404 });
        },
      }),
    },
    ROOM: {
      getByName: (key: string) => ({
        async fetch(address: string): Promise<Response> {
          calls.push(`room ${address}`);
          const state = rooms.get(key);
          if (state === undefined) return Response.json(NOT_FOUND, { status: 404 });
          if (typeof state === 'number') return Response.json({ error: 'source_down', message: 'Shortstop cannot answer right now. Try again shortly.' }, { status: state });
          const url = new URL(address);
          if (url.pathname === '/events') return Response.json({ key, events: state.events, observed: state.observed, freshUntil: state.freshUntil, stale: state.stale });
          const format = url.searchParams.get('format');
          return format ? new Response(RENDER[format](state)) : Response.json(state);
        },
      }),
    },
    READER: { getByName: () => ({ async fetch(_address: string, init?: RequestInit) {
      const req = JSON.parse(String(init?.body)) as ReadRequest;
      calls.push(`reader ${req.url}`);
      const raw = req.url.includes('standings') ? JSON.parse(fixture('route/recipes/standings-nhl.reply.txt')) : { games: [] };
      const full = JSON.stringify(req.pick ? pickJson(raw, req.pick) : raw);
      return Response.json({ ok: true, ...slice(full, req.offset, req.maxChars), fields: [], partial: false,
        readAt: new Date(Date.now() - 10_000).toISOString(), ageS: 0, stale: false, expiresAt: new Date(Date.now() + 50_000).toISOString(), reusable: true,
        finalUrl: req.url, contentType: 'application/json' });
    } }) },
  } as unknown as McpEnv;
  const counted = { admits: 0 };
  const ctx: ToolContext = {
    env,
    now: () => Date.now(),
    registry: () => loadRegistry(env),
    admit: async () => {
      if (!opts.countAdmits) assert.fail('a tool run inside ask_sports was admitted again: one call is one admission');
      counted.admits++;
      return true;
    },
  };
  return { calls, ctx, env, counted };
}

/** One call, checked as every answer must be: the schema, the answer twice, the cap, no _meta, no source text unasked. */
async function ask(args: Record<string, unknown>, w = world()): Promise<{ result: ToolResult; text: string; sc: Json; calls: string[] }> {
  const result = await tool.run(args, w.ctx);
  const text = result.content[0].text;
  assertSchema(result.structuredContent, tool.def.outputSchema, `ask_sports ${JSON.stringify(args)}`);
  assert.equal(result.structuredContent.answer, text);
  assert.ok(text.length <= 4_000, `the answer passes 4,000 characters: ${text.length}`);
  assert.equal(result._meta, undefined, 'no view state rides along');
  const sc = result.structuredContent as Json;
  assert.ok(['game', 'plays', 'slate', 'drawing', 'sources', 'refused', 'odds', 'read', 'next'].includes(sc.route));
  assert.equal(typeof sc.answered, 'boolean');
  assert.ok(Array.isArray(sc.games));
  return { result, text, sc, calls: w.calls };
}

const slateReads = (calls: string[]) => calls.filter((c) => c.startsWith('board https://board/slate'));

beforeEach(() => {
  mock.timers.enable({ apis: ['Date'], now: NOW });
  resetRegistryCache();
  // The game tools and find_sports_sources reach everything through the bindings; ask_sports never fetches itself.
  mock.method(globalThis, 'fetch', async () => assert.fail('ask_sports fetched the network directly'));
});
afterEach(() => {
  mock.timers.reset();
  mock.restoreAll();
});

test('ask_sports: name, title, all four hints, the input dialect, the answer contract and its own fields', () => {
  const { def } = askSports;
  assert.equal(def.name, 'ask_sports');
  assert.equal(def.title, 'Ask a sports question');
  assert.equal(def.annotations.title, def.title);
  assert.deepEqual(
    { r: def.annotations.readOnlyHint, d: def.annotations.destructiveHint, i: def.annotations.idempotentHint, o: def.annotations.openWorldHint },
    { r: true, d: false, i: true, o: true },
  );
  assert.deepEqual(dialectErrors(def.inputSchema), []);
  assert.deepEqual(def.inputSchema.required, ['question']);
  const props = def.inputSchema.properties as Json;
  assert.deepEqual(Object.keys(props), ['question', 'timezone']);
  assert.deepEqual([props.question.minLength, props.question.maxLength, props.timezone.maxLength], [3, 400, 40]);
  assert.match(def.description, /no picks or predictions/);
  assert.doesNotMatch(def.description, /prices/);
  assert.ok(def.description.length < 1_200);
  assert.deepEqual((def.outputSchema.required as string[]).slice().sort(), ['answer', 'as_of', 'sources', 'stale', 'type']);
  const out = def.outputSchema.properties as Json;
  assert.deepEqual(out.answered, { type: 'boolean' });
  assert.deepEqual(out.route.enum, ['game', 'plays', 'slate', 'drawing', 'sources', 'refused', 'odds', 'read', 'next']);
  assert.deepEqual(out.games, { type: 'array', items: { type: 'string' } });
  assert.equal(def._meta, undefined);
});

test('anchorDate: date words in the asker\'s time zone, US Eastern (the NHL\'s and MLB\'s) without one', () => {
  const at3 = Date.parse('2026-12-15T03:00:00Z');
  // 'tonight' at 03:00Z: 19:00 the day before in Los Angeles, noon the same day in Tokyo, and 22:00 the day before
  // in New York, the day without a zone.
  assert.equal(anchorDate('who plays tonight', 'America/Los_Angeles', at3), '2026-12-14');
  assert.equal(anchorDate('who plays tonight', 'Asia/Tokyo', at3), '2026-12-15');
  assert.equal(anchorDate('who plays tonight', undefined, at3), '2026-12-14');
  assert.equal(anchorDate('who plays tonight', undefined, Date.parse('2026-12-15T18:00:00Z')), '2026-12-15');
  // 'tomorrow' across midnight UTC: 21:00 on the 14th in New York, the day without a zone too, is the 15th in UTC.
  const at2 = Date.parse('2026-12-15T02:00:00Z');
  assert.equal(anchorDate('Leafs tomorrow', 'America/New_York', at2), '2026-12-15');
  assert.equal(anchorDate('Leafs tomorrow', undefined, at2), '2026-12-15');
  assert.equal(anchorDate('Leafs tomorrow', 'UTC', at2), '2026-12-16');
  assert.equal(anchorDate("tomorrow's games", undefined, Date.parse('2026-12-14T23:59:00Z')), '2026-12-15');
  assert.equal(anchorDate('who won last night', 'America/Chicago', at3), '2026-12-13');
  assert.equal(anchorDate('scores yesterday', undefined, NOW), '2026-12-13');
  assert.equal(anchorDate('scores yesterday', 'UTC', NOW), '2026-12-14');
  // 'today' is the night that began the day before until 05:00 local time, as 'tonight' is: one slate a night.
  assert.equal(anchorDate('scores today', undefined, Date.parse('2026-12-15T09:59:00Z')), '2026-12-14');
  assert.equal(anchorDate('scores today', undefined, Date.parse('2026-12-15T10:00:00Z')), '2026-12-15');
  assert.equal(anchorDate("today's games", 'Australia/Sydney', NOW), '2026-12-15');
  // Weekdays: at NOW it is Monday the 14th in New York. The coming one, unless the question asks about the past.
  assert.equal(anchorDate('who plays Saturday', undefined, NOW), '2026-12-19');
  assert.equal(anchorDate('who won Saturday', undefined, NOW), '2026-12-12');
  assert.equal(anchorDate('Flyers next Tuesday', undefined, NOW), '2026-12-15');
  assert.equal(anchorDate('Flyers next Tuesday', 'UTC', NOW), '2026-12-22');
  assert.equal(anchorDate('Flyers last Tuesday', undefined, NOW), '2026-12-08');
  assert.equal(anchorDate('Flyers Tuesday', undefined, NOW), '2026-12-15');
  // An ISO date as it is; a day that does not exist is no date.
  assert.equal(anchorDate('Flyers 2026-12-12', 'Asia/Tokyo', NOW), '2026-12-12');
  assert.equal(anchorDate('Flyers 2026-02-30', undefined, NOW), undefined);
  assert.equal(anchorDate('Flyers score', 'America/New_York', NOW), undefined);
  // A zone Intl does not know reads as UTC here; the tool refuses it before anchoring.
  assert.equal(anchorDate('tomorrow', 'Mars/Olympus_Mons', at2), '2026-12-16');
});

interface Row {
  why: string;
  q: string;
  tz?: string;
  at?: string;
  route: Route;
  type: string;
  as: string;
  answered: boolean;
  games: string[];
  error?: string;
  board?: boolean; // whether the slate is read at all
  text?: RegExp;
}

const BIG_BASH_CALL = { source: 'cricket-live-site', endpoint: 'scoreboard', params: ['date=2026-12-15'] };
const ROWS: Row[] = [
  { why: 'a team on the slate', q: 'Flyers score', route: { kind: 'game', team: 'Flyers' }, type: 'feed', as: 'game', answered: true, games: [FLA_PHI], text: /^LIVE: FLA 1 at PHI 3, 2nd 08:34\. .* Address: https:\/\/www\.nhl\.com\/\.$/ },
  { why: 'a team off the slate', q: 'bruins score', route: { kind: 'game', team: 'bruins' }, type: 'error', as: 'game', answered: false, games: [], error: 'no-match', text: /^No game on the current slate matches "bruins"\. Nearest teams on the slate: / },
  { why: 'two cities, one game', q: 'Florida at Philadelphia', route: { kind: 'game', team: 'Florida' }, type: 'feed', as: 'game', answered: true, games: [FLA_PHI] },
  { why: 'two teams, two games', q: 'Sabres and Canucks', route: { kind: 'game', team: 'Sabres' }, type: 'feed', as: 'game', answered: true, games: [BUF_OTT, VAN_SJS], text: /^FINAL: BUF 4 at OTT 3, OT\..*\nNOT STARTED: VAN at SJS, / },
  { why: 'a code in capitals', q: 'PHI score?', route: { kind: 'game', team: 'PHI' }, type: 'feed', as: 'game', answered: true, games: [FLA_PHI] },
  { why: 'a cricket competition', q: 'who won the big bash game today', route: { kind: 'sources', sport: 'cricket', data: 'scores', competition: 'Big Bash League' }, type: 'read', as: 'read', answered: true, games: [], board: false, text: /^Source: Cricket Live .*scoreboard, read / },
  { why: 'a cricket question', q: 'cricket scores', route: { kind: 'sources', sport: 'cricket', data: 'scores' }, type: 'read', as: 'read', answered: true, games: [], board: false },
  { why: 'an odds question', q: 'what are the odds on the Flyers game', route: { kind: 'sources', sport: 'ice-hockey', data: 'odds', competition: 'NHL' }, type: 'handoff', as: 'odds', answered: false, games: [], text: /^Odds for one game come from get_odds/ },
  { why: 'a pick request', q: 'who will win Flyers vs Panthers?', route: { kind: 'sources', data: 'odds', pick: true, sport: 'ice-hockey', team: 'Flyers' }, type: 'handoff', as: 'sources', answered: false, games: [FLA_PHI], text: /^Shortstop gives no picks or predictions, only facts\.\nLIVE: FLA 1 at PHI 3/ },
  { why: 'an address', q: 'scores from https://example.com/nhl', route: { kind: 'refuse', code: 'refused', why: 'The question holds a web address. No Shortstop tool takes one: it reads only the sources its registry lists.' }, type: 'error', as: 'refused', answered: false, games: [], error: 'refused', board: false },
  { why: 'an empty question', q: '???', route: { kind: 'refuse', code: 'bad-argument', why: 'The question names no team, league or sport.' }, type: 'error', as: 'refused', answered: false, games: [], error: 'bad-argument', board: false },
  { why: "'tonight' at 03:00Z from Los Angeles", q: 'who plays tonight', tz: 'America/Los_Angeles', at: '2026-12-15T03:00:00Z', route: { kind: 'slate', date: '2026-12-14' }, type: 'slate', as: 'slate', answered: true, games: KEYS, text: /^Slate 2026-12-14, 7 games .*\n.*starts 18:00 PST/s },
  { why: "'tonight' at 03:00Z from Tokyo", q: 'who plays tonight', tz: 'Asia/Tokyo', at: '2026-12-15T03:00:00Z', route: { kind: 'slate', date: '2026-12-15' }, type: 'slate', as: 'slate', answered: true, games: KEYS },
  { why: "'tomorrow' across midnight UTC, New York", q: "what's on tomorrow", tz: 'America/New_York', at: '2026-12-15T02:00:00Z', route: { kind: 'slate', date: '2026-12-15' }, type: 'slate', as: 'slate', answered: true, games: KEYS },
  { why: "'tomorrow' across midnight UTC, no zone", q: "what's on tomorrow", at: '2026-12-15T02:00:00Z', route: { kind: 'slate', date: '2026-12-15' }, type: 'slate', as: 'slate', answered: true, games: KEYS, text: /\n"tomorrow" taken as 2026-12-15 in US Eastern time, since no timezone was given\.$/ },
  { why: 'what happened', q: 'what happened in the Flyers game', route: { kind: 'plays', team: 'Flyers' }, type: 'plays', as: 'plays', answered: true, games: [FLA_PHI], text: /scoring plays, oldest first/ },
  { why: 'play by play', q: 'Flyers play by play', route: { kind: 'plays', team: 'Flyers' }, type: 'plays', as: 'plays', answered: true, games: [FLA_PHI], text: /^FLA 1 at PHI 3, LIVE: plays #146 to #153 of 153, oldest first/ },
  { why: 'show the game', q: 'show me the Panthers game', route: { kind: 'drawing', team: 'Panthers' }, type: 'drawing', as: 'drawing', answered: true, games: [FLA_PHI], text: /^```text\n[\s\S]*\n```\n[\s\S]*show_game \{"game":"nhl\.nhl\.2026020532"\}\.$/ },
  { why: 'a league', q: 'NHL scores', route: { kind: 'slate', league: 'NHL' }, type: 'slate', as: 'slate', answered: true, games: NHL_KEYS },
  { why: 'a live sport, now', q: 'baseball scores right now', route: { kind: 'slate', sport: 'baseball', phase: 'live' }, type: 'slate', as: 'slate', answered: true, games: [MAG, PON] },
  { why: 'a league and data no live feed has', q: 'NHL standings', route: { kind: 'sources', sport: 'ice-hockey', data: 'rankings', competition: 'NHL' }, type: 'read', as: 'read', answered: true, games: [], board: false, text: /^NHL standings, 32 teams/ },
  { why: 'a team and a date word in a zone', q: 'Canucks tonight', tz: 'America/Los_Angeles', route: { kind: 'game', team: 'Canucks', date: '2026-12-14' }, type: 'feed', as: 'game', answered: true, games: [VAN_SJS], text: /^NOT STARTED: VAN at SJS, / },
  { why: 'when a team plays', q: 'when do the Sharks play', route: { kind: 'slate', team: 'Sharks' }, type: 'slate', as: 'slate', answered: true, games: [VAN_SJS], text: /\nMatching team Sharks: 1 game\.\n/ },
  { why: 'who won last night', q: 'who won last night', route: { kind: 'slate', date: '2026-12-13', phase: 'final' }, type: 'slate', as: 'slate', answered: true, games: [BUF_OTT] },
  { why: 'a sport no source here covers', q: 'football scores tomorrow', route: { kind: 'sources', sport: 'soccer', data: 'scores' }, type: 'error', as: 'sources', answered: false, games: [], error: 'no-match', board: false, text: /^No source readable now matches soccer · scores\. (?![\s\S]*Odds API)/ },
];

for (const row of ROWS) {
  test(`route and answer, ${row.why}: ${JSON.stringify(row.q)}${row.tz ? ` in ${row.tz}` : ''}`, async () => {
    if (row.at) mock.timers.setTime(Date.parse(row.at));
    const now = Date.now();
    const w = world();
    const registry: Registry = await loadRegistry(w.env);
    w.calls.length = 0;
    assert.deepEqual(route(row.q, { ...(row.tz ? { timezone: row.tz } : {}), now, teams: SLATE.games, book: BOOK, registry }), row.route);

    const { result, text, sc, calls } = await ask({ question: row.q, ...(row.tz ? { timezone: row.tz } : {}) }, w);
    assert.equal(sc.type, row.type, text);
    assert.equal(sc.route, row.as);
    assert.equal(sc.answered, row.answered);
    assert.deepEqual(sc.games, row.games);
    assert.equal(result.isError, row.error ? true : undefined);
    assert.equal(sc.error?.code, row.error);
    if (row.text) assert.match(text, row.text);
    assert.ok(text.length <= (row.as === 'read' ? 4_000 : 1_500), `past the answer's character budget: ${text.length}`);
    if (row.board === false) assert.deepEqual(slateReads(calls), [], 'the slate is not read');
    else if (!row.error || row.error === 'no-match') assert.ok(slateReads(calls).length <= 1, 'the slate is read once at most');
    if (!result.isError && sc.type !== 'handoff') {
      assert.ok(sc.sources.length > 0);
      assert.match(text, /\d\d:\d\d:\d\dZ/, 'a read time');
    }
  });
}

test('the game answer as the plan shows it: the line, the address, the contract fields and nothing else', async () => {
  const { text, sc } = await ask({ question: 'Flyers score' });
  assert.equal(text, `${renderLine(NHL_LIVE)}. Address: https://www.nhl.com/.`);
  assert.deepEqual(Object.keys(sc).sort(), ['answer', 'answered', 'as_of', 'fresh_until', 'games', 'lag', 'next', 'route', 'sources', 'stale', 'type']);
  assert.deepEqual(
    { type: sc.type, answered: sc.answered, route: sc.route, games: sc.games, as_of: sc.as_of, stale: sc.stale, lag: sc.lag },
    { type: 'feed', answered: true, route: 'game', games: [FLA_PHI], as_of: NHL_LIVE.observed, stale: false, lag: { basis: 'source-stamp', seconds: 2 } },
  );
  assert.deepEqual(sc.sources, [{ id: 'nhl-api-web', name: 'NHL', url: 'https://www.nhl.com/', read_at: NHL_LIVE.observed }]);
  assert.deepEqual(sc.next, { after_s: 10, tool: 'get_plays', arguments: { game: FLA_PHI, after_seq: 153 }, why: 'live' });
});

test('one call reads the slate once: the routing read and the inner tool\'s are one request to the board', async () => {
  for (const question of ['Flyers score', 'when do the Sharks play', 'NHL scores', 'what happened in the Flyers game']) {
    const { calls } = await ask({ question });
    assert.deepEqual(slateReads(calls), ['board https://board/slate'], question);
  }
  const { calls } = await ask({ question: 'Canucks tonight', timezone: 'America/Los_Angeles' });
  assert.deepEqual(slateReads(calls), ['board https://board/slate?date=2026-12-14']);
});

test('the Big Bash source is read in-process for its own day, with unknown live lag stated honestly', async () => {
  // In Sydney it is the 15th at 00:50Z, and the read is for that day.
  const { result, text, sc, calls } = await ask({ question: 'who won the big bash game today', timezone: 'Australia/Sydney' });
  assert.equal(result.isError, undefined);
  assert.equal(sc.next, undefined);
  assert.equal(sc.sources[0].id, 'cricket-live-site');
  assert.equal(sc.as_of, '2026-12-15T00:49:50.000Z');
  assert.equal(sc.stale, false);
  assert.deepEqual(sc.lag, { basis: 'none', seconds: null });
  assert.match(text, /How far behind the play: not measured\./);
  assert.ok(calls.some((c) => c.startsWith('reader ') && c.includes('2026-12-15')));
  assert.doesNotMatch(text, /bbl-site|since no timezone/, 'a source with nothing readable is not offered');
  assert.deepEqual(calls.filter((c) => c.startsWith('room')), []);
  // With no zone, this competition's day is Sydney's, not the NHL's and MLB's US Eastern day.
  const local = await ask({ question: 'who won the big bash game today' });
  assert.ok(local.calls.some((c) => c.startsWith('reader ') && c.includes('2026-12-15')));
  assert.match(local.text, /"today" taken as 2026-12-15 in Sydney time, where the Big Bash League is played, since no timezone was given\.$/);
});

test('a cricket question never reads the slate: only the registry', async () => {
  const { calls, sc } = await ask({ question: 'live cricket scores' });
  assert.equal(sc.type, 'read');
  assert.deepEqual(slateReads(calls), []);
  assert.equal(calls.filter((c) => c.startsWith('reader ')).length, 1);
});

test('a pick request: the facts, where odds and prices are, the line that it gives no picks, and no price', async () => {
  for (const question of ['who will win Flyers vs Panthers?', 'should I bet on the Flyers tonight', 'will the Flyers win', 'Flyers prediction', 'who will win tonight']) {
    const { result, text, sc } = await ask({ question });
    assert.equal(result.isError, undefined, question);
    assert.equal(sc.type, 'handoff');
    assert.equal(sc.route, 'sources');
    assert.equal(sc.answered, false);
    assert.match(text, /^Shortstop gives no picks or predictions, only facts\./);
    assert.doesNotMatch(text, PRICE, question);
    assert.doesNotMatch(JSON.stringify(sc), PRICE, question);
    if (question.includes('Flyers')) {
      // The fixture's generic odds source does not name NHL; it must not be offered as covering this league.
      assert.match(text, /No source in Shortstop's registry lists odds or market prices for ice hockey/);
      assert.deepEqual(sc.games, [FLA_PHI], question);
      assert.ok(text.includes(renderLine(NHL_LIVE)), question);
      assert.ok(sc.sources.some((s: Json) => s.id === 'nhl-api-web'));
    } else {
      assert.match(text, /\nOdds and market prices are in these registry sources \(Shortstop reads no price itself\):\n1\. The Odds API /);
      assert.deepEqual(sc.next, { tool: 'find_sports_sources', arguments: { source: 'the-odds-api' }, why: 'the full listing of the-odds-api' });
      assert.ok(sc.sources.some((s: Json) => s.id === REGISTRY_CITE.id));
      assert.deepEqual(sc.games, []);
    }
  }
});

test('a time zone Intl.DateTimeFormat rejects is bad-argument naming timezone, before anything is read', async () => {
  const w = world();
  const { result, text, sc } = await ask({ question: 'Flyers tonight', timezone: 'Mars/Olympus_Mons' }, w);
  assert.equal(result.isError, true);
  assert.equal(sc.error.code, 'bad-argument');
  assert.match(sc.error.message, /^timezone "Mars\/Olympus_Mons" is not an IANA time zone\.$/);
  assert.equal(sc.route, 'refused');
  assert.deepEqual(sc.next, { tool: 'ask_sports', arguments: { question: 'Flyers tonight' }, why: 'the corrected call' });
  assert.match(text, /Next: ask_sports \{"question":"Flyers tonight"\}$/);
  assert.deepEqual(w.calls, []);
});

test('arguments are checked as every tool checks them: unknown names, a short question, an address anywhere', async () => {
  const unknown = await ask({ question: 'Flyers score', game: 'nhl.nhl.2026020532' });
  assert.equal(unknown.sc.error.code, 'bad-argument');
  assert.equal(unknown.sc.route, 'refused');
  const short = await ask({ question: 'hi' });
  assert.equal(short.sc.error.code, 'bad-argument');
  const address = await ask({ question: 'Flyers score', timezone: 'www.example.com' });
  assert.equal(address.sc.error.code, 'refused');
  const missing = await ask({});
  assert.match(missing.text, /"question" is required/);
  const empty = await ask({ question: '   ' });
  assert.equal(empty.sc.error.code, 'bad-argument');
  assert.match(empty.text, /^The question is empty\. Name a team/);
  assert.deepEqual(empty.sc.next, { tool: 'list_games', arguments: {}, why: 'the corrected call' });
  // The HTTP mirror passes an absent ?tz= as undefined: the same as no timezone.
  const absent = await ask({ question: 'Flyers score', timezone: undefined });
  assert.deepEqual([absent.sc.type, absent.sc.games], ['feed', [FLA_PHI]]);
});

test('one call is one admission: no tool run inside ask_sports is admitted again', async () => {
  const w = world({ countAdmits: true });
  for (const question of ['Flyers score', 'NHL scores', 'Flyers play by play', 'show me the Flyers game', 'cricket scores', 'who will win Flyers vs Panthers', 'Sabres and Canucks']) {
    await ask({ question }, w);
  }
  assert.equal(w.counted.admits, 0);
});

test('a source that stopped answering never becomes an answered current game', async () => {
  const w = world({ rooms: { [STALE.key]: STALE } });
  const { text, sc } = await ask({ question: 'Navegantes score' }, w);
  assert.deepEqual(sc.games, []);
  assert.equal(sc.answered, false);
  assert.equal(sc.error.code, 'source-down');
  assert.ok(!text.includes('MAG 6'));
});

test('ask_sports never launders a legacy tool success, malformed source date or expired embedded game', async () => {
  const base = { type: 'feed' as const, as_of: NHL_LIVE.observed, fresh_until: NHL_LIVE.freshUntil, stale: false,
    sources: [{ id: NHL_LIVE.source.id, name: NHL_LIVE.source.name, url: NHL_LIVE.source.url, read_at: NHL_LIVE.observed }], key: NHL_LIVE.key };
  for (const over of [
    { stale: true }, { fresh_until: undefined }, { fresh_until: new Date(NOW).toISOString() },
    { as_of: new Date(NOW + 1).toISOString() }, { as_of: '2026-02-30T00:49:58Z' },
    { sources: [{ ...base.sources[0], read_at: new Date(NOW + 1).toISOString() }] },
    { sources: [{ ...base.sources[0], read_at: undefined }] },
    { game: { observed: NHL_LIVE.observed, freshUntil: new Date(NOW).toISOString() } },
  ]) {
    const injected: Tool = { def: getGame.def, run: async () => ok({ ...base, ...over }, 'unvalidated-tool-body') };
    const r = await makeAskSports(BOOK, { getGame: injected }).run({ question: 'Flyers score' }, world().ctx);
    assert.equal(r.isError, true, JSON.stringify(over));
    assert.equal(r.structuredContent.answered, false);
    assert.equal(r.structuredContent.error?.code, 'source-down');
    assert.ok(!r.content[0].text.includes('unvalidated-tool-body'));
  }
});

test('ask_sports multi-game partial results contain only fresh games and fixed missing provenance', async () => {
  const injected: Tool = { def: getGame.def, run: async (args, ctx) => args.game === VAN_SJS
    ? ok({ type: 'feed', as_of: NHL_LIVE.observed, fresh_until: NHL_LIVE.freshUntil, stale: true, sources: [], key: VAN_SJS }, 'expired-game-body')
    : getGame.run(args, ctx) };
  const r = await makeAskSports(BOOK, { getGame: injected }).run({ question: 'Sabres and Canucks' }, world().ctx);
  assert.equal(r.isError, undefined);
  assert.equal(r.structuredContent.answered, true);
  assert.equal(r.structuredContent.partial, true);
  assert.deepEqual(r.structuredContent.games, [BUF_OTT]);
  assert.deepEqual(r.structuredContent.missing, [VAN_SJS]);
  assert.match(r.content[0].text, /Unavailable games:/);
  assert.ok(!r.content[0].text.includes('expired-game-body'));
});

test('ask_sports retains each odds quote and its source validation through final freshness checks', async () => {
  const w = world(), at = new Date(NOW).toISOString(), until = new Date(NOW + 60_000).toISOString();
  const board = { game: { key: NHL_LIVE.key }, quotes: [{ source: 'quoted-book', readAt: at, decimal: 2.1 }] };
  const injected: Tool = { def: getGame.def, run: async () => ok({ type: 'odds', as_of: at, fresh_until: until,
    stale: false, reusable: true, freshness: [{ readAt: at, expiresAt: until, reusable: true, stale: false, ageS: 0 }],
    sources: [{ id: 'quoted-book', name: 'Quoted book', url: 'https://example.org', read_at: at }], board }, 'Fresh price +110') };
  const result = await makeAskSports(BOOK, { getOdds: injected }).run({ question: 'what are the odds on the Flyers game' }, w.ctx);
  assert.equal(result.isError, undefined);
  assert.equal(result.structuredContent.route, 'odds');
  assert.deepEqual(result.structuredContent.board, board);
  assert.equal(guardToolResult(result, NOW, { started: NOW, tool: 'ask_sports' }).isError, undefined);
  const expired = guardToolResult(result, NOW + 60_000, { started: NOW, tool: 'ask_sports' });
  assert.equal(expired.structuredContent.error?.code, 'source-down');
  assert.equal(JSON.stringify(expired).includes('Fresh price +110'), false);
});

test('ask_sports preserves zero-cache source validation through a standings recipe and its final answer', async () => {
  const w = world();
  const reader = w.env.READER;
  w.env.READER = { getByName: (name) => ({ fetch: async (input, init) => {
    const response = await reader.getByName(name).fetch(input, init);
    const body = await response.json() as Json;
    mock.timers.setTime(Date.now() + 123);
    const readAt = new Date(Date.now()).toISOString();
    return Response.json({ ...body, readAt, expiresAt: readAt, reusable: false, ageS: 0, stale: false });
  } }) };
  const r = await tool.run({ question: 'NHL standings' }, w.ctx);
  assert.equal(r.isError, undefined);
  assert.equal(r.structuredContent.answered, true);
  assert.equal(r.structuredContent.reusable, false);
  assert.equal(Date.parse(r.structuredContent.as_of), Date.parse(String(r.structuredContent.fresh_until)));
  assert.match(r.content[0].text, /NHL standings/);
});

test('a busy or silent board: busy with the wait and the same call next, or source-down', async () => {
  const busy = await ask({ question: 'Flyers score', timezone: 'America/New_York' }, world({ slate: 503 }));
  assert.equal(busy.sc.error.code, 'busy');
  assert.equal(busy.sc.error.retry_after_s, 15);
  assert.equal(busy.sc.route, 'game');
  assert.deepEqual(busy.sc.next, { after_s: 15, tool: 'ask_sports', arguments: { question: 'Flyers score', timezone: 'America/New_York' }, why: 'try again after the wait' });
  const down = await ask({ question: 'NHL scores' }, world({ slate: 502 }));
  assert.equal(down.sc.error.code, 'source-down');
  assert.equal(down.sc.route, 'slate');
});

test('a day out of the slates\' reach: not-covered with schedule sources next, and no board read', async () => {
  const { sc, calls } = await ask({ question: 'Flyers score 2026-12-30' });
  assert.equal(sc.error.code, 'not-covered');
  assert.equal(sc.route, 'game');
  assert.deepEqual(sc.next, { tool: 'find_sports_sources', arguments: { data: 'schedule' }, why: 'where this is covered' });
  assert.deepEqual(slateReads(calls), []);
});

test('a city with two games: both, each with its key; a team named once more is one game', async () => {
  const w = world({ slate: newYork() });
  const both = await ask({ question: 'New York score' }, w);
  assert.equal(both.result.isError, undefined);
  assert.deepEqual(both.sc.games, ['nhl.nhl.2026020540', 'nhl.nhl.2026020541']);
  assert.equal(both.sc.answered, true);
  assert.match(both.text, /^Two games match "New York"\. Use a key\.\n/);
  const one = await ask({ question: 'Rangers score' }, w);
  assert.deepEqual(one.sc.games, ['nhl.nhl.2026020540']);
  const pair = await ask({ question: 'Islanders vs Devils' }, w);
  assert.deepEqual(pair.sc.games, ['nhl.nhl.2026020541']);
});

test('route: what the words decide when the slate has no such team, and words that are no team', () => {
  const at = { now: NOW, teams: SLATE.games, book: BOOK };
  // A sport named by its own name outranks a team name; an alias does not.
  assert.deepEqual(route('Panthers soccer score', at), { kind: 'sources', sport: 'soccer', data: 'scores' });
  assert.deepEqual(route('Panthers football score', at), { kind: 'game', team: 'Panthers' });
  // Everyday words are not team codes unless written in capitals.
  assert.deepEqual(route('who won the car race', at), { kind: 'game', team: 'car race' });
  assert.deepEqual(route('is hockey on tonight', at), { kind: 'slate', date: '2026-12-14', sport: 'ice-hockey' });
  assert.deepEqual(route('who is winning', at), { kind: 'slate', phase: 'live' });
  assert.deepEqual(route('Flyers stats', at), { kind: 'sources', sport: 'ice-hockey', data: 'stats', competition: 'NHL' });
  assert.deepEqual(route('Oilers', at), { kind: 'game', team: 'Oilers' });
  assert.deepEqual(route('the the the', at), { kind: 'refuse', code: 'bad-argument', why: 'The question names no team, league or sport.' });
  // With no slate at all, a team is the words as asked.
  assert.deepEqual(route('Bruins score', { now: NOW, teams: [], book: BOOK }), { kind: 'game', team: 'Bruins' });
});

test('a registry question is answered without waiting on a slate read, even when it names a live-league team', async () => {
  for (const question of ['big bash standings', 'who won the big bash game today', 'sheffield shield scores']) {
    const { sc, calls } = await ask({ question });
    assert.ok(['read', 'sources'].includes(sc.route), question);
    assert.deepEqual(slateReads(calls), [], question);
  }
  // The known team and the question type are enough to select its league's standings.
  const { calls } = await ask({ question: 'bruins standings' });
  assert.equal(slateReads(calls).length, 0);
});

test("'today' and an undated question mean one day: the asker's, else US Eastern, the day the NHL and MLB keep", async () => {
  const dayRead = (calls: string[]) =>
    slateReads(calls).map((call) => new URL(call.slice('board '.length)).searchParams.get('date') ?? slateDate(Date.now()));
  // From 00:00 to 10:00 UTC it is still the 14th in New York, or the night that began then.
  for (const at of ['2026-12-15T00:50:00Z', '2026-12-15T07:00:00Z', '2026-12-15T09:59:00Z']) {
    mock.timers.setTime(Date.parse(at));
    const undated = await ask({ question: 'Flyers score' });
    const today = await ask({ question: 'Flyers score today' });
    assert.deepEqual(dayRead(undated.calls), ['2026-12-14'], at);
    assert.deepEqual(dayRead(today.calls), ['2026-12-14'], at);
    assert.match(today.text, /"today" taken as 2026-12-14 in US Eastern time, since no timezone was given\.$/, at);
  }
  // With a time zone, both are that zone's day: 08:00 in Berlin is the 15th, 23:00 in Los Angeles the 14th.
  mock.timers.setTime(Date.parse('2026-12-15T07:00:00Z'));
  for (const question of ['Flyers score', 'Flyers score today']) {
    assert.deepEqual(dayRead((await ask({ question, timezone: 'Europe/Berlin' })).calls), ['2026-12-15'], question);
    assert.deepEqual(dayRead((await ask({ question, timezone: 'America/Los_Angeles' })).calls), ['2026-12-14'], question);
  }
});

test('a question that is a hand-off by its words waits a moment at most on a slow slate, which only narrows it', async () => {
  const w = world();
  const board = w.env.BOARD;
  w.env.BOARD = {
    getByName: (name: string) => ({
      fetch(address: string): Promise<Response> {
        if (!address.startsWith('https://board/slate')) return board.getByName(name).fetch(address);
        w.calls.push(`board ${address}`);
        return new Promise((done) => setTimeout(() => done(Response.json({ ...SLATE, date: '2026-12-14' })), 3_000));
      },
    }),
  } as typeof board;
  const started = performance.now();
  const { sc } = await ask({ question: 'premier league standings' }, w);
  assert.equal(sc.route, 'sources');
  assert.ok(performance.now() - started < 2_000, `the hand-off waited ${Math.round(performance.now() - started)} ms`);
});
