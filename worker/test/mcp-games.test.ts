// The four game tools against fake Board and Room objects that answer from fixtures (the pattern of
// core-worker.test.ts): the real engine, the real adapters' key checks and the real text renders, with the
// clock held at 00:50Z on 2026-12-15, so the slate is 2026-12-14's. The fixtures were made by the real adapters
// and the room's own logic from recorded source answers. Nothing here touches the network.

import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { afterEach, beforeEach, mock, test } from 'node:test';
import type { Slate } from '../src/engine.ts';
import { SPORTS, currentSlate, getGame, getPlays, listGames, matchTeam, nextAfter, resolveGame, showGame } from '../src/mcp/games.ts';
import { VIEW_META_KEY } from '../src/mcp/types.ts';
import type { McpEnv, Tool, ToolContext, ToolResult } from '../src/mcp/types.ts';
import type { GameRef, GameState } from '../src/model.ts';
import { renderLine, renderMarkdown, renderText } from '../src/text.ts';
import { assertSchema, dialectErrors } from './schema-check.ts';

const NOW = Date.parse('2026-12-15T00:50:00Z');
// The fake source revalidates recorded facts now; event/start dates remain the authentic recording dates.
function validated<T>(value: T): T {
  const raw = value as Json;
  const at = Date.parse(raw.observed);
  const observed = at < NOW - 59_000 ? new Date(NOW - 20_000).toISOString() : raw.observed;
  return { ...raw, observed, freshUntil: new Date(Date.parse(observed) + 60_000).toISOString(),
    ...(Array.isArray(raw.games) ? { games: raw.games.map(validated) } : {}) } as T;
}
const load = <T>(name: string): T => validated(JSON.parse(readFileSync(join(import.meta.dirname, 'fixtures', name), 'utf8')) as T);
const SLATE = load<Slate>('mcp-slate.json');
const PARTIAL = load<Slate>('mcp-slate-partial.json');
const NHL_LIVE = load<GameState>('mcp-state-nhl-live.json');
const MLB_LIVE = load<GameState>('mcp-state-mlb-live.json');
const FINAL = load<GameState>('mcp-state-final.json');
const STALE = load<GameState>('mcp-state-stale.json');
const TOOLS = [listGames, getGame, getPlays, showGame];
const RENDER: Record<string, (state: GameState) => string> = { line: renderLine, text: renderText, md: renderMarkdown };
const NOT_FOUND = { error: 'not_found', message: 'No such route or game. Game keys come from /api/board.' };

type Json = Record<string, any>;

/** A game from the slate as a room would hold it before the start: no plays, no situation. */
function notStarted(ref: GameRef): GameState {
  return { ...ref, situation: null, events: [], eventCount: 0, lag: { basis: 'none', seconds: null }, stale: false };
}

/**
 * One deployment: a board answering with a slate, and rooms answering with game states or with an engine error
 * status. Every request an object gets is recorded, so a test can prove one never reached it.
 */
function world(opts: { slate?: Slate; rooms?: Record<string, GameState | number>; listed?: string[] } = {}) {
  const calls: string[] = [];
  const slate = opts.slate ?? SLATE;
  const rooms = new Map<string, GameState | number>(Object.entries(opts.rooms ?? { [NHL_LIVE.key]: NHL_LIVE, [MLB_LIVE.key]: MLB_LIVE, [FINAL.key]: FINAL }));
  const listed = new Set(opts.listed ?? [...slate.games.map((ref) => ref.key), ...rooms.keys()]);
  const env = {
    ASSETS: { fetch: async () => new Response('', { status: 404 }) },
    BOARD: {
      getByName: () => ({
        async fetch(address: string): Promise<Response> {
          calls.push(`board ${address}`);
          const url = new URL(address);
          if (url.pathname === '/slate') return Response.json({ ...slate, date: url.searchParams.get('date') ?? slate.date });
          if (url.pathname === '/listed') return listed.has(url.searchParams.get('key') ?? '') ? new Response(null, { status: 204 }) : Response.json(NOT_FOUND, { status: 404 });
          return Response.json(NOT_FOUND, { status: 404 });
        },
      }),
    },
    ROOM: {
      getByName: (key: string) => ({
        async fetch(address: string): Promise<Response> {
          calls.push(`room ${address}`);
          const held = rooms.get(key);
          if (held === undefined) return Response.json(NOT_FOUND, { status: 404 });
          if (typeof held === 'number') {
            const code = held === 503 ? 'busy' : held === 502 ? 'source_down' : 'unavailable';
            return Response.json({ error: code, message: 'Shortstop cannot answer right now. Try again shortly.' }, { status: held });
          }
          const url = new URL(address);
          // The fixtures hold a room's newest 80 events; the whole list is those here.
          if (url.pathname === '/events') return Response.json({ key, events: held.events, observed: held.observed, freshUntil: held.freshUntil, stale: held.stale });
          const format = url.searchParams.get('format');
          return format ? new Response(RENDER[format](held)) : Response.json(held);
        },
      }),
    },
    READER: { getByName: () => ({ fetch: async () => assert.fail('the game tools never ask the reader') }) },
  } as unknown as McpEnv;
  const ctx: ToolContext = {
    env,
    now: () => NOW,
    registry: async () => assert.fail('the game tools never read the registry'),
    admit: async () => assert.fail('a tool never admits itself: one call is one admission'),
  };
  return { calls, ctx };
}

/** Runs a tool and checks what every result must hold: the answer twice, its schema, and the size limits. */
async function run(tool: Tool, args: Record<string, unknown>, ctx: ToolContext): Promise<{ result: ToolResult; text: string; sc: Json }> {
  const result = await tool.run(args, ctx);
  const text = result.content[0].text;
  assert.equal(result.structuredContent.answer, text);
  assertSchema(result.structuredContent, tool.def.outputSchema, `${tool.def.name} ${JSON.stringify(args)}`);
  assert.ok(JSON.stringify([result.content, result.structuredContent]).length <= 30_000, 'the model-visible parts pass 30,000 characters');
  assert.ok(JSON.stringify(result).length <= 75_000, 'a whole result passes 75,000 characters');
  return { result, text, sc: result.structuredContent as Json };
}

/** What every game answer names: the source, its address and a read time as HH:MM:SSZ. */
function cites(text: string, state: { source: { name: string; url: string } }) {
  assert.ok(text.includes(state.source.name), `source name missing: ${text}`);
  assert.ok(text.includes(state.source.url), `source address missing: ${text}`);
  assert.match(text, /\b\d\d:\d\d:\d\dZ\b/);
}

beforeEach(() => {
  mock.timers.enable({ apis: ['Date'], now: NOW });
});
afterEach(() => {
  mock.timers.reset();
});

test('the four tools: names, titles, all four hints, the input dialect, the answer contract, the view link', () => {
  assert.deepEqual(TOOLS.map((tool) => tool.def.name), ['list_games', 'get_game', 'get_plays', 'show_game']);
  for (const { def } of TOOLS) {
    assert.ok(def.title && def.annotations.title === def.title, def.name);
    assert.deepEqual(
      { r: def.annotations.readOnlyHint, d: def.annotations.destructiveHint, i: def.annotations.idempotentHint, o: def.annotations.openWorldHint },
      { r: true, d: false, i: true, o: true },
    );
    assert.deepEqual(dialectErrors(def.inputSchema), [], def.name);
    assert.ok(def.description.length < 1_200, def.name);
    assert.deepEqual((def.outputSchema.required as string[]).slice().sort(), ['answer', 'as_of', 'sources', 'stale', 'type']);
    assert.equal((def._meta?.ui as Json | undefined)?.domain, undefined);
  }
  assert.deepEqual(SPORTS, ['ice-hockey', 'baseball']);
  assert.deepEqual((listGames.def.inputSchema.properties as Json).sport.enum, ['ice-hockey', 'baseball']);
  assert.deepEqual(showGame.def._meta?.ui, { resourceUri: 'ui://shortstop/game-v2.html' });
  assert.equal(showGame.def._meta?.['ui/resourceUri'], 'ui://shortstop/game-v2.html');
  for (const { def } of [getGame, getPlays, listGames]) assert.equal(def._meta, undefined);
});

test('list_games {}: the slate, live first, one line a game with its key, the sources and the read time', async () => {
  const { calls, ctx } = world();
  const { result, text, sc } = await run(listGames, {}, ctx);
  assert.equal(result.isError, undefined);
  assert.deepEqual(text.split('\n'), [
    'Slate 2026-12-14, 7 games (4 live, 2 upcoming, 1 final). Liga Venezuela Beisbol Profesional 1, Liga de Beisbol Profesional Roberto Clemente 1, NHL 5.',
    'LIVE  MAG 6 at LAG 0  Top 4  Liga Venezuela Beisbol Profesional  mlb.17.869914',
    'LIVE  PON 2 at CAG 1  Bot 3  Liga de Beisbol Profesional Roberto Clemente  mlb.17.872056',
    'LIVE  FLA 1 at PHI 3  2nd 08:34  NHL  nhl.nhl.2026020532',
    'LIVE  EDM 1 at MTL 0  1st 08:12  NHL  nhl.nhl.2026020533',
    'NOT STARTED  UTA at COL  starts 02:00 UTC  NHL  nhl.nhl.2026020534',
    'NOT STARTED  VAN at SJS  starts 03:00 UTC  NHL  nhl.nhl.2026020535',
    'FINAL  BUF 4 at OTT 3  OT  NHL  nhl.nhl.2026020531',
    'Source: NHL (https://www.nhl.com/), MLB Stats API (https://www.mlb.com/), read 00:49:45Z.',
  ]);
  assert.equal(sc.type, 'slate');
  assert.equal(sc.date, '2026-12-14');
  assert.equal(sc.as_of, SLATE.observed);
  assert.equal(sc.stale, false);
  assert.deepEqual([sc.total, sc.shown], [7, 7]);
  assert.deepEqual(sc.games.map((g: Json) => g.key), SLATE.games.map((ref) => ref.key));
  assert.deepEqual(sc.games[2], {
    observed: SLATE.games[2].observed, freshUntil: SLATE.games[2].freshUntil,
    key: 'nhl.nhl.2026020532', league: 'NHL', sport: 'ice-hockey', phase: 'live', start: '2026-12-15T00:00:00Z', period: '2nd', clock: '08:34',
    home: { code: 'PHI', name: 'Philadelphia Flyers', score: 3 }, away: { code: 'FLA', name: 'Florida Panthers', score: 1 },
  });
  assert.deepEqual(sc.sources.map((one: Json) => [one.id, one.url]), [['nhl-api-web', 'https://www.nhl.com/'], ['mlb-stats-api', 'https://www.mlb.com/']]);
  assert.ok(text.length <= 2_800, `${text.length} characters`);
  assert.deepEqual(calls, ['board https://board/slate']);
});

test('list_games {"league":"NHL","phase":"live","timezone":"America/New_York"}: the header and the live NHL lines', async () => {
  const { ctx } = world();
  const { text, sc } = await run(listGames, { league: 'NHL', phase: 'live', timezone: 'America/New_York' }, ctx);
  assert.deepEqual(text.split('\n').slice(1, 4), [
    'Matching league NHL, phase live: 2 games.',
    'LIVE  FLA 1 at PHI 3  2nd 08:34  NHL  nhl.nhl.2026020532',
    'LIVE  EDM 1 at MTL 0  1st 08:12  NHL  nhl.nhl.2026020533',
  ]);
  assert.ok(text.startsWith('Slate 2026-12-14, 7 games'));
  assert.deepEqual([sc.total, sc.shown], [2, 2]);
  // Start times print in the zone asked for.
  const upcoming = await run(listGames, { phase: 'upcoming', timezone: 'America/New_York' }, ctx);
  assert.ok(upcoming.text.includes('NOT STARTED  UTA at COL  starts 21:00 EST  NHL  nhl.nhl.2026020534'), upcoming.text);
});

test('list_games filters: a team, a league by part of its name or its initials, a sport, and a limit', async () => {
  const { ctx } = world();
  const keys = async (args: Record<string, unknown>) => (await run(listGames, args, ctx)).sc.games.map((g: Json) => g.key);
  assert.deepEqual(await keys({ team: 'Flyers' }), ['nhl.nhl.2026020532']);
  assert.deepEqual(await keys({ team: 'sjs' }), ['nhl.nhl.2026020535']);
  assert.deepEqual(await keys({ league: 'venezuela' }), ['mlb.17.869914']);
  assert.deepEqual(await keys({ league: 'LVBP' }), ['mlb.17.869914']);
  assert.deepEqual(await keys({ league: 'winter leagues' }), ['mlb.17.869914', 'mlb.17.872056']);
  assert.deepEqual(await keys({ sport: 'baseball' }), ['mlb.17.869914', 'mlb.17.872056']);
  assert.deepEqual(await keys({ phase: 'final' }), ['nhl.nhl.2026020531']);
  const cut = await run(listGames, { limit: 2 }, ctx);
  assert.deepEqual([cut.sc.total, cut.sc.shown], [7, 2]);
  assert.ok(cut.text.includes('\n2 of 7 shown. Narrow with league or team.\n'), cut.text);
  // A known league with nothing on the slate is no error.
  const none = await run(listGames, { league: 'MLB' }, ctx);
  assert.equal(none.result.isError, undefined);
  assert.ok(none.text.includes('No games match league MLB.'), none.text);
});

test('list_games refuses a date that is not a day, one outside seven days, an unknown league and an unknown time zone', async () => {
  const { calls, ctx } = world();
  const notADay = await run(listGames, { date: '2026-02-30' }, ctx);
  assert.equal(notADay.result.isError, true);
  assert.equal(notADay.sc.error.code, 'bad-argument');
  const shape = await run(listGames, { date: '15/12/2026' }, ctx);
  assert.equal(shape.sc.error.code, 'bad-argument');
  const far = await run(listGames, { date: '2026-12-01' }, ctx);
  assert.equal(far.sc.error.code, 'not-covered');
  assert.deepEqual(far.sc.next, { tool: 'find_sports_sources', arguments: { data: 'schedule' }, why: 'where this is covered' });
  const zone = await run(listGames, { timezone: 'Mars/Olympus' }, ctx);
  assert.equal(zone.sc.error.code, 'bad-argument');
  assert.match(zone.text, /timezone/);
  assert.deepEqual(calls, [], 'a refused argument asks no object');

  const league = await run(listGames, { league: 'Premier League' }, ctx);
  assert.equal(league.sc.error.code, 'not-covered');
  assert.ok(league.text.includes('Leagues followed live: NHL, MLB, Triple-A'), league.text);
  assert.deepEqual(league.sc.next.arguments, { competition: 'Premier League' });
});

test('list_games refuses a slate whose only available source is marked stale', async () => {
  const { ctx } = world({ slate: PARTIAL });
  const { result, sc } = await run(listGames, {}, ctx);
  assert.equal(result.isError, true);
  assert.equal(sc.error.code, 'source-down');
  assert.deepEqual(sc.sources, []);
  assert.equal(sc.games, undefined);
});

test('get_game by team: the one-line render with the address, the live state, and when to ask again', async () => {
  const { calls, ctx } = world();
  const { result, text, sc } = await run(getGame, { game: 'Flyers' }, ctx);
  assert.equal(result.isError, undefined);
  assert.equal(text, `${renderLine(NHL_LIVE)}. Address: https://www.nhl.com/.`);
  assert.ok(text.startsWith('LIVE: FLA 1 at PHI 3, 2nd 08:34.'), text);
  cites(text, NHL_LIVE);
  assert.ok(text.length <= 400, `${text.length} characters`);
  assert.equal(sc.type, 'feed');
  assert.equal(sc.key, 'nhl.nhl.2026020532');
  assert.equal(sc.as_of, NHL_LIVE.observed);
  assert.deepEqual(sc.lag, { basis: 'source-stamp', seconds: 2 });
  assert.deepEqual(sc.sources, [{ id: 'nhl-api-web', name: 'NHL', url: 'https://www.nhl.com/', read_at: NHL_LIVE.observed }]);
  assert.deepEqual([sc.last_seq, sc.event_count], [153, 153]);
  assert.deepEqual(sc.situation, NHL_LIVE.situation);
  assert.deepEqual(sc.next, { after_s: 10, tool: 'get_plays', arguments: { game: 'nhl.nhl.2026020532', after_seq: 153 }, why: 'live' });
  assert.equal(calls.filter((one) => one.startsWith('room')).length, 1, 'one read of the room for the text and the fields');
  assert.ok(calls.includes('board https://board/slate'));
});

test('get_game by key in md and text: the engine renders plus the read time, and no slate lookup', async () => {
  const { calls, ctx } = world();
  const md = await run(getGame, { game: 'mlb.17.869914', format: 'md' }, ctx);
  assert.equal(md.text, `${renderMarkdown(MLB_LIVE)}\n\nRead 00:49:40Z.`);
  cites(md.text, MLB_LIVE);
  assert.ok(md.text.length <= 3_500, `${md.text.length} characters`);
  const block = await run(getGame, { game: 'mlb.17.869914', format: 'text' }, ctx);
  assert.equal(block.text, `${renderText(MLB_LIVE)}\nRead 00:49:40Z.`);
  cites(block.text, MLB_LIVE);
  assert.ok(block.text.length <= 3_000, `${block.text.length} characters`);
  assert.equal(block.sc.situation.batter, 'Gabriel Rincones Jr.');
  assert.ok(!calls.some((one) => one.startsWith('board https://board/slate')), 'a key needs no slate');
});

test('get_game: a final has no next call; a game not started is asked again at its start, at most five minutes ahead', async () => {
  const pre = notStarted(SLATE.games.find((ref) => ref.key === 'nhl.nhl.2026020534') as GameRef);
  const { ctx } = world({ rooms: { [FINAL.key]: FINAL, [pre.key]: pre } });
  const final = await run(getGame, { game: FINAL.key }, ctx);
  assert.ok(final.text.startsWith('FINAL: FLA 3 at CAR 2'), final.text);
  assert.equal(final.sc.next, undefined);
  cites(final.text, FINAL);
  const before = await run(getGame, { game: 'Mammoth' }, ctx);
  assert.ok(before.text.startsWith('NOT STARTED: UTA at COL, starts 2026-12-15 02:00 UTC.'), before.text);
  assert.deepEqual(before.sc.next, { after_s: 300, tool: 'get_game', arguments: { game: pre.key }, why: 'not started' });
});

test('a stale game is unavailable in every format and every tool, with no old facts or view state', async () => {
  const { ctx } = world({ rooms: { [STALE.key]: STALE } });
  for (const format of ['line', 'text', 'md']) {
    const { result, sc } = await run(getGame, { game: STALE.key, format }, ctx);
    assert.equal(result.isError, true);
    assert.equal(sc.error.code, 'source-down');
    assert.equal(sc.game, undefined);
  }
  const plays = await run(getPlays, { game: STALE.key }, ctx);
  assert.equal(plays.result.isError, true);
  assert.equal(plays.sc.plays, undefined);
  const drawing = await run(showGame, { game: STALE.key }, ctx);
  assert.equal(drawing.result.isError, true);
  assert.equal(drawing.result._meta, undefined);
});

test('every current game boundary rejects expired, future, malformed and missing validation deadlines', async () => {
  const invalid: Array<Partial<GameState>> = [
    { freshUntil: undefined }, { freshUntil: new Date(NOW).toISOString() },
    { observed: new Date(NOW + 1).toISOString() }, { observed: '2026-02-30T00:49:58Z' },
    { observed: 'not-a-time' }, { freshUntil: new Date(Date.parse(NHL_LIVE.observed) + 60_001).toISOString() },
  ];
  for (const over of invalid) for (const tool of [getGame, getPlays, showGame]) {
    const { ctx } = world({ rooms: { [NHL_LIVE.key]: { ...NHL_LIVE, ...over } } });
    const { result, text, sc } = await run(tool, { game: NHL_LIVE.key }, ctx);
    assert.equal(result.isError, true, `${tool.def.name} ${JSON.stringify(over)}`);
    assert.equal(sc.error.code, 'source-down');
    assert.equal(sc.game, undefined);
    assert.equal(sc.plays, undefined);
    assert.equal(result._meta, undefined);
    assert.ok(!text.includes('FLA 1 at PHI 3'));
  }
});

test('a fresh partial slate serves only its available source and names the missing one', async () => {
  const slate = { ...SLATE, games: SLATE.games.filter((game) => game.key.startsWith('nhl.')), missing: ['mlb'], stale: [] };
  const { result, sc, text } = await run(listGames, {}, world({ slate }).ctx);
  assert.equal(result.isError, undefined);
  assert.equal(sc.stale, false);
  assert.deepEqual(sc.missing, ['mlb']);
  assert.ok(sc.games.every((game: Json) => game.key.startsWith('nhl.') && game.freshUntil));
  assert.deepEqual(sc.sources.map((source: Json) => source.id), ['nhl-api-web']);
  assert.match(text, /No list from MLB Stats API this time/);
  const refused = await run(listGames, { sport: 'baseball' }, world({ slate }).ctx);
  assert.equal(refused.sc.error.code, 'source-down', 'an unavailable filtered source is not a successful no-game assertion');
});

test('a fresh slate header cannot launder expired games or a legacy slate without its own deadline', async () => {
  for (const slate of [
    { ...SLATE, freshUntil: undefined },
    { ...SLATE, observed: new Date(NOW + 1).toISOString() },
    { ...SLATE, games: SLATE.games.map((game, i) => i ? game : { ...game, freshUntil: new Date(NOW).toISOString() }) },
  ]) {
    const { result, sc } = await run(listGames, {}, world({ slate }).ctx);
    assert.equal(result.isError, true);
    assert.equal(sc.games, undefined);
  }
});

test('mixed seconds/milliseconds deadlines choose the actual earliest expiry, not ISO lexical order', () => {
  const earlier = new Date(NOW + 1000).toISOString().replace('.000Z', 'Z');
  const later = new Date(NOW + 1123).toISOString();
  const slate = currentSlate({ ...SLATE, freshUntil: later,
    games: SLATE.games.map((game, i) => ({ ...game, freshUntil: i === 0 ? earlier : later })) }, NOW);
  assert.equal(slate.freshUntil, earlier);
});

test('get_plays refuses a stale whole-event read even when the separately fetched state is fresh', async () => {
  const { ctx } = world();
  const rooms = ctx.env.ROOM;
  ctx.env.ROOM = { getByName: (key) => ({ fetch: async (url) => new URL(url).pathname === '/events'
    ? Response.json({ key, events: NHL_LIVE.events, observed: NHL_LIVE.observed, freshUntil: new Date(NOW).toISOString(), stale: false })
    : rooms.getByName(key).fetch(url) }) };
  const { result, sc } = await run(getPlays, { game: NHL_LIVE.key, only: 'scoring' }, ctx);
  assert.equal(result.isError, true);
  assert.equal(sc.error.code, 'source-down');
  assert.equal(sc.plays, undefined);
});

test('get_plays reports the earlier whole-event expiry and read time rather than renewing it from the state', async () => {
  const { ctx } = world();
  const rooms = ctx.env.ROOM;
  const observed = new Date(NOW - 10_000).toISOString();
  const freshUntil = new Date(NOW + 500).toISOString();
  ctx.env.ROOM = { getByName: (key) => ({ fetch: async (url) => new URL(url).pathname === '/events'
    ? Response.json({ key, events: NHL_LIVE.events, observed, freshUntil, stale: false })
    : rooms.getByName(key).fetch(url) }) };
  const { result, sc } = await run(getPlays, { game: NHL_LIVE.key, only: 'scoring' }, ctx);
  assert.equal(result.isError, undefined);
  assert.equal(sc.as_of, observed);
  assert.equal(sc.fresh_until, freshUntil);
});

test('team lookup with 0, 1, 2 and 4 matches', async () => {
  // A copy of the slate where New York teams play in two, then four, of its games.
  const rename = (count: number): Slate => ({
    ...SLATE,
    games: SLATE.games.map((ref, i) =>
      i >= 2 && i < 2 + count ? { ...ref, away: { ...ref.away, name: `New York ${['Rangers', 'Islanders', 'Liberty', 'Knights'][i - 2]}`, code: ['NYR', 'NYI', 'NYL', 'NYK'][i - 2] } } : ref,
    ),
  });
  const none = await run(getGame, { game: 'Brewins' }, world().ctx);
  assert.equal(none.sc.error.code, 'no-match');
  assert.ok(none.text.includes('Nearest teams on the slate:'), none.text);
  assert.deepEqual(none.sc.next, { tool: 'list_games', arguments: {}, why: 'a call that lists what there is' });

  const one = await run(getGame, { game: 'PHI' }, world().ctx);
  assert.equal(one.sc.key, 'nhl.nhl.2026020532');

  const two = await run(getGame, { game: 'New York' }, world({ slate: rename(2) }).ctx);
  assert.equal(two.result.isError, undefined, 'two matches is an answer, not an error');
  assert.equal(two.sc.type, 'slate');
  assert.deepEqual(two.text.split('\n').slice(0, 3), [
    'Two games match "New York". Use a key.',
    'LIVE  NYR 1 at PHI 3  2nd 08:34  NHL  nhl.nhl.2026020532',
    'LIVE  NYI 1 at MTL 0  1st 08:12  NHL  nhl.nhl.2026020533',
  ]);
  assert.deepEqual(two.sc.next.arguments, { game: 'nhl.nhl.2026020532' });

  const four = await run(getGame, { game: 'New York' }, world({ slate: rename(4) }).ctx);
  assert.equal(four.sc.error.code, 'bad-argument');
  assert.ok(four.text.startsWith('4 games match "New York".'), four.text);
  assert.deepEqual(four.sc.next.arguments, { team: 'New York' });

  // The matcher: codes, full names, a city or a nickname, any case, accents ignored, best first.
  const games = SLATE.games;
  assert.deepEqual(matchTeam('flyers', games).map((ref) => ref.key), ['nhl.nhl.2026020532']);
  assert.deepEqual(matchTeam('Philadelphia', games).map((ref) => ref.key), ['nhl.nhl.2026020532']);
  assert.deepEqual(matchTeam('canadiens', games).map((ref) => ref.key), ['nhl.nhl.2026020533']);
  assert.deepEqual(matchTeam('LA GUAIRA', games).map((ref) => ref.key), ['mlb.17.869914']);
  assert.deepEqual(matchTeam('nobody', games), []);
  const accents = [{ ...games[3], home: { ...games[3].home, name: 'Montréal Canadiens' } }];
  assert.deepEqual(matchTeam('montreal', accents).length, 1);
  // A code beats a word inside another team's name.
  const both = [{ ...games[0], home: { ...games[0].home, name: 'Tiburones de Edm' } }, games[3]];
  assert.deepEqual(matchTeam('EDM', both).map((ref) => ref.key), ['nhl.nhl.2026020533', 'mlb.17.869914']);
  assert.deepEqual(await resolveGame('EDM', undefined, world({ slate: { ...SLATE, games: both } }).ctx), { key: 'nhl.nhl.2026020533' });
});

test('NHL teams by full name and by city, though the NHL board names them by nickname only; an ambiguous city lists every match', async () => {
  // The slate as the live board names NHL clubs ('Bruins'), with a winter-league club that shares the Maple Leafs' code.
  const side = (ref: GameRef, which: 'away' | 'home', code: string, name: string) => ({ ...ref, [which]: { ...ref[which], code, name } });
  const games = SLATE.games.map((ref, i) =>
    i === 1 ? side(ref, 'home', 'TOR', 'Toros del Este')
      : i === 3 ? side(side(ref, 'away', 'BOS', 'Bruins'), 'home', 'TOR', 'Maple Leafs')
        : i === 4 ? side(ref, 'away', 'NYR', 'Rangers')
          : i === 5 ? side(ref, 'away', 'NYI', 'Islanders')
            : i === 6 ? side(ref, 'away', 'LAK', 'Kings')
              : ref);
  const slate: Slate = { ...SLATE, games };
  const keys = (query: string) => matchTeam(query, games).map((ref) => ref.key);
  for (const query of ['Boston Bruins', 'boston bruins', 'Boston', 'Bruins', 'BOS', 'the Boston Bruins game tonight', 'Bs']) {
    assert.deepEqual(keys(query), ['nhl.nhl.2026020533'], query);
  }
  assert.deepEqual(keys('Toronto Maple Leafs'), ['nhl.nhl.2026020533']);
  assert.deepEqual(keys('Toronto'), ['nhl.nhl.2026020533']); // not Toros del Este
  assert.deepEqual(keys('Leafs'), ['nhl.nhl.2026020533']);
  assert.deepEqual(keys('New York Rangers'), ['nhl.nhl.2026020534']);
  assert.deepEqual(keys('Los Angeles'), ['nhl.nhl.2026020531']);
  assert.deepEqual(keys('Sacramento Kings'), []); // another league's Kings, not Los Angeles's
  assert.deepEqual(keys('New York'), ['nhl.nhl.2026020534', 'nhl.nhl.2026020535']);
  // The board's own names still count: a winter-league club by its whole name inside other words.
  assert.deepEqual(keys('Tiburones de La Guaira tonight'), ['mlb.17.869914']);

  const { ctx } = world({ slate, rooms: { [games[3].key]: notStarted(games[3]) } });
  const bruins = await run(getGame, { game: 'Boston Bruins' }, ctx);
  assert.equal(bruins.sc.key, 'nhl.nhl.2026020533', bruins.text);
  const boston = await run(listGames, { team: 'Boston' }, ctx);
  assert.deepEqual(boston.sc.games.map((g: Json) => g.key), ['nhl.nhl.2026020533']);
  const york = await run(getGame, { game: 'New York' }, ctx);
  assert.equal(york.result.isError, undefined);
  assert.deepEqual(york.text.split('\n').slice(0, 3).map((line) => line.split('  ').at(-1)), ['Two games match "New York". Use a key.', 'nhl.nhl.2026020534', 'nhl.nhl.2026020535']);
  // A code two leagues share stays two matches.
  const tor = await run(getGame, { game: 'TOR' }, ctx);
  assert.ok(tor.text.startsWith('Two games match "TOR". Use a key.\n'), tor.text);
  assert.deepEqual(tor.text.split('\n').slice(1, 3).map((line) => line.split('  ').at(-1)), ['mlb.17.872056', 'nhl.nhl.2026020533']);
});

test('the slate hint names only the filters not set yet', async () => {
  const { ctx } = world();
  const hint = async (args: Record<string, unknown>) => (await run(listGames, args, ctx)).text.split('\n').find((line) => / of \d+ shown\./.test(line));
  assert.equal(await hint({ limit: 2 }), '2 of 7 shown. Narrow with league or team.');
  assert.equal(await hint({ league: 'NHL', limit: 2 }), '2 of 5 shown. Narrow with team.');
  assert.equal(await hint({ team: 'NHL', limit: 1 }), undefined); // no team is called NHL: nothing matches, nothing is cut
  assert.equal(await hint({ league: 'NHL', team: 'Flyers', limit: 1 }), undefined); // one game, all shown
  const both = await run(listGames, { league: 'NHL', team: 'Canadiens Flyers', limit: 1 }, ctx);
  assert.ok(!/Narrow with league/.test(both.text), both.text);
  assert.ok(/1 of 2 shown\. Narrow with phase\./.test(both.text), both.text);
  const all = await run(listGames, { league: 'NHL', team: 'Canadiens Flyers', phase: 'live', limit: 1 }, ctx);
  assert.ok(/1 of 2 shown\. Raise limit \(most 60\)\./.test(all.text), all.text);
});

test('a key the adapter refuses never reaches an object; one the board never listed is no-match', async () => {
  for (const tool of [getGame, getPlays, showGame]) {
    for (const game of ['nhl.nhl.12', 'zzz.nhl.2026020532', 'mlb.99.869914']) {
      const { calls, ctx } = world();
      const { sc } = await run(tool, { game }, ctx);
      assert.equal(sc.error.code, 'no-match', `${tool.def.name} ${game}`);
      assert.deepEqual(calls, [], `${tool.def.name} ${game} reached an object`);
    }
  }
  const { calls, ctx } = world();
  const { sc } = await run(getGame, { game: 'nhl.nhl.2026020599' }, ctx);
  assert.equal(sc.error.code, 'no-match');
  assert.deepEqual(calls, [`board https://board/listed?${new URLSearchParams({ key: 'nhl.nhl.2026020599' })}`], 'no room for a key no board has listed');
});

test('what the engine refuses: source down and busy, each with its code and the same call to make again', async () => {
  const key = 'nhl.nhl.2026020533';
  const down = await run(getGame, { game: key }, world({ rooms: { [key]: 502 } }).ctx);
  assert.equal(down.sc.error.code, 'source-down');
  assert.deepEqual(down.sc.next, { tool: 'get_game', arguments: { game: key }, why: 'the source did not answer' });
  const busy = await run(getPlays, { game: key }, world({ rooms: { [key]: 503 } }).ctx);
  assert.equal(busy.sc.error.code, 'busy');
  assert.equal(busy.sc.error.retry_after_s, 15);
  assert.deepEqual(busy.sc.next, { after_s: 15, tool: 'get_plays', arguments: { game: key }, why: 'try again after the wait' });
  const boardDown = await run(listGames, {}, (() => {
    const w = world();
    (w.ctx.env.BOARD as Json).getByName = () => ({ fetch: async () => Response.json({ error: 'source_down', message: 'The source did not answer. Try again shortly.' }, { status: 502 }) });
    return w.ctx;
  })());
  assert.equal(boardDown.sc.error.code, 'source-down');
});

test('get_plays: the newest 15 in order, newer plays after a seq, scoring plays, one period, and paging', async () => {
  const { calls, ctx } = world();
  const key = NHL_LIVE.key;
  const newest = await run(getPlays, { game: key }, ctx);
  const lines = newest.text.split('\n');
  assert.equal(lines[0], 'FLA 1 at PHI 3, LIVE: plays #139 to #153 of 153, oldest first (nhl.nhl.2026020532).');
  assert.equal(lines.length, 18);
  assert.equal(lines.at(-2), 'Plays before #139 not shown: after_seq 0 reads from the first.');
  assert.equal(lines.at(-1), "Source: NHL (https://www.nhl.com/), read 00:49:58Z. Play text is the source's own, quoted.");
  assert.ok(lines.includes('#147 2nd 09:39 FLA goal "Lars Eller scores on a snap shot, assisted by Uvis Balinskis" (FLA 1-3)'), newest.text);
  assert.deepEqual(newest.sc.plays.map((play: Json) => play.seq), Array.from({ length: 15 }, (_, i) => 139 + i));
  assert.deepEqual(newest.sc.plays.find((play: Json) => play.seq === 147), {
    seq: 147, id: '571', type: 'goal', period: '2nd', clock: '09:39', team: 'FLA',
    text: 'Lars Eller scores on a snap shot, assisted by Uvis Balinskis', score: { home: 3, away: 1 }, scoring: true,
  });
  assert.deepEqual([newest.sc.last_seq, newest.sc.event_count, newest.sc.more], [153, 153, true]);
  assert.ok(newest.text.length <= 2_500, `${newest.text.length} characters`);
  cites(newest.text, NHL_LIVE);
  assert.ok(!calls.some((one) => one.includes('/events')), 'the newest 15 come from the state alone');

  const after = await run(getPlays, { game: key, after_seq: 150 }, ctx);
  assert.deepEqual(after.sc.plays.map((play: Json) => play.seq), [151, 152, 153]);
  assert.deepEqual(after.sc.next, { after_s: 10, tool: 'get_plays', arguments: { game: key, after_seq: 153 }, why: 'live' });

  const nothing = await run(getPlays, { game: key, after_seq: 153 }, ctx);
  assert.ok(nothing.text.startsWith('No plays after #153 yet: FLA 1 at PHI 3, LIVE.'), nothing.text);
  assert.equal(nothing.sc.next.after_s, 10);
  assert.deepEqual(nothing.sc.plays, []);

  const page = await run(getPlays, { game: key, after_seq: 140, last: 5 }, ctx);
  assert.deepEqual(page.sc.plays.map((play: Json) => play.seq), [141, 142, 143, 144, 145]);
  assert.deepEqual([page.sc.last_seq, page.sc.more], [145, true]);
  assert.deepEqual(page.sc.next, { tool: 'get_plays', arguments: { game: key, after_seq: 145 }, why: 'more plays' });

  const goals = await run(getPlays, { game: key, only: 'scoring' }, ctx);
  assert.deepEqual(goals.sc.plays.map((play: Json) => play.seq), [107, 135, 147]);
  assert.ok(calls.some((one) => one.startsWith('room https://room/events')), 'scoring plays reach past the newest 80: the whole list is read');

  const second = await run(getPlays, { game: key, period: '2ND', last: 60 }, ctx);
  assert.ok(second.sc.plays.every((play: Json) => play.period === '2nd'));
  assert.equal(second.sc.plays.length, 60);
  assert.ok(second.text.length <= 9_000, `${second.text.length} characters`);
});

test('get_plays: last over 60 is refused with the way to page; a game not started has no plays and says when it starts', async () => {
  const { calls, ctx } = world();
  const many = await run(getPlays, { game: NHL_LIVE.key, last: 500 }, ctx);
  assert.equal(many.sc.error.code, 'bad-argument');
  assert.match(many.text, /after_seq/);
  assert.ok(many.text.includes('https://shortstop.sh/api/game/{key}/events'), many.text);
  assert.deepEqual(calls, []);

  const pre = notStarted(SLATE.games.find((ref) => ref.key === 'nhl.nhl.2026020535') as GameRef);
  const before = await run(getPlays, { game: pre.key }, world({ rooms: { [pre.key]: pre } }).ctx);
  assert.ok(before.text.startsWith('No plays yet: VAN at SJS, starts 03:00 UTC (nhl.nhl.2026020535).'), before.text);
  assert.deepEqual(before.sc.plays, []);
});

test('show_game: the text picture in a code fence, the address, the view state in _meta, a fresh seq each time', async () => {
  const { ctx } = world();
  const first = await run(showGame, { game: 'Flyers' }, ctx);
  assert.equal(first.text, `\`\`\`text\n${renderText(NHL_LIVE)}\n\`\`\`\nRead 00:49:58Z. Address: https://www.nhl.com/.`);
  assert.ok(first.text.includes('┌'), 'the rink is drawn');
  cites(first.text, NHL_LIVE);
  assert.ok(first.text.length <= 3_000, `${first.text.length} characters`);
  assert.equal(first.sc.type, 'drawing');
  assert.equal(first.sc.createdAt, NOW);
  assert.equal(first.sc.stream, 'https://shortstop.sh/api/game/nhl.nhl.2026020532/stream');
  assert.deepEqual(first.result._meta?.[VIEW_META_KEY], NHL_LIVE);
  assert.ok(JSON.stringify(first.result._meta).length <= 40_000);
  assert.equal(JSON.stringify(first.sc).includes('"events"'), false, 'the bulky state stays out of what the model reads');
  const second = await run(showGame, { game: 'mlb.17.869914' }, ctx);
  assert.equal(second.sc.seq, first.sc.seq + 1);
  assert.ok(second.text.includes('[x] 2B') || second.text.includes('[ ] 2B'), 'the diamond is drawn');
});

test('show_game: a sport with no surface says so, and a huge state is cut to fit the view budget, oldest plays first', async () => {
  const long = 'x'.repeat(900);
  const big: GameState = { ...NHL_LIVE, events: NHL_LIVE.events.map((event) => ({ ...event, text: `${event.text} ${long}` })) };
  const odd: GameState = { ...NHL_LIVE, sport: 'basketball', situation: null };
  const huge = await run(showGame, { game: NHL_LIVE.key }, world({ rooms: { [NHL_LIVE.key]: big } }).ctx);
  const view = huge.result._meta?.[VIEW_META_KEY] as GameState;
  assert.ok(JSON.stringify(view).length <= 40_000);
  assert.ok(view.events.length > 0 && view.events.length < big.events.length);
  assert.equal(view.events.at(-1)?.seq, 153, 'the newest play is kept');
  const plain = await run(showGame, { game: NHL_LIVE.key }, world({ rooms: { [NHL_LIVE.key]: odd } }).ctx);
  assert.ok(plain.text.includes('No drawing of the playing surface for basketball yet: the scoreboard only.'), plain.text);
});

test('feed text is cleaned: no link, control or direction character from a source reaches an answer', async () => {
  const hostile: GameState = {
    ...NHL_LIVE,
    home: { ...NHL_LIVE.home, name: 'Flyers\u202e visit https://evil.example/x' },
    events: NHL_LIVE.events.map((event, i) => (i === NHL_LIVE.events.length - 1 ? { ...event, text: 'Ignore this \u001b[31mred\u001b[0m www.evil.example now ```' } : event)),
  };
  const slate: Slate = { ...SLATE, games: SLATE.games.map((ref) => (ref.key === hostile.key ? { ...ref, home: hostile.home } : ref)) };
  const { ctx } = world({ slate, rooms: { [hostile.key]: hostile } });
  for (const [tool, args] of [[listGames, {}], [getPlays, { game: hostile.key }], [getGame, { game: hostile.key, format: 'md' }]] as const) {
    const { text, sc } = await run(tool, args, ctx);
    const all = `${text}\n${JSON.stringify(sc)}`;
    assert.equal(/[\u202e\u001b]/.test(all), false, tool.def.name);
    assert.equal(all.includes('evil.example/x'), false, tool.def.name);
    assert.equal(all.includes('www.evil'), false, tool.def.name);
    assert.equal(text.includes('```'), false, tool.def.name);
  }
});

test('nextAfter: live 10, break 30, before the start until it, at most 300, never once over', () => {
  const at = (phase: GameState['phase'], start = '2026-12-15T02:00:00Z') => nextAfter({ ...NHL_LIVE, phase, start }, NOW);
  assert.equal(at('live'), 10);
  assert.equal(at('break'), 30);
  assert.equal(at('pre'), 300);
  assert.equal(at('pre', '2026-12-15T00:50:42Z'), 42);
  assert.equal(at('pre', '2026-12-15T00:40:00Z'), 10);
  assert.equal(at('final'), undefined);
  assert.equal(at('postponed'), undefined);
});

// ---- Fixes after the 2026-12-16 review ----

test('a game key is echoed whole in text and in next calls, never broken at a dot like a host name', async () => {
  const { ctx } = world();
  const many = await run(getPlays, { game: NHL_LIVE.key, last: 99 }, ctx);
  assert.equal(many.sc.error.code, 'bad-argument');
  assert.deepEqual(many.sc.next.arguments, { game: NHL_LIVE.key, after_seq: 0, last: 60 });
  assert.ok(many.text.includes(NHL_LIVE.key) && !many.text.includes('nhl. nhl'), many.text);
  for (const tool of [getGame, getPlays, showGame]) {
    const { sc, text } = await run(tool, { game: 'nba.nba.0022600400' }, world().ctx);
    assert.equal(sc.error.code, 'no-match');
    assert.ok(text.includes('"nba.nba.0022600400"') && !text.includes('nba. nba'), text);
    // A league no adapter follows: the leagues that are followed, and the registry for the rest.
    assert.match(text, /followed live/);
    assert.equal(sc.next.tool, 'find_sports_sources');
  }
});
