// The personal layer on Part A's tools, against fake Board and Room objects that answer from fixtures (the pattern of
// mcp-games.test.ts) with the clock held at 00:50Z on 2026-12-15. A bare context must reach Part A untouched; a
// personal one gets the zone, favourites, spoilers and the drawing chooseForm picks for its surface.

import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { afterEach, beforeEach, mock, test } from 'node:test';
import { chooseForm } from '../src/display.ts';
import type { Slate } from '../src/engine.ts';
import { makeAskSports } from '../src/mcp/ask.ts';
import { EMPTY_PREFS, NO_SURFACE, OPEN } from '../src/mcp/contracts.ts';
import type { Caller, DoStub, PersonalContext, Prefs, Surface } from '../src/mcp/contracts.ts';
import { getGame, getPlays, listGames, showGame } from '../src/mcp/games.ts';
import { readSportsSource } from '../src/mcp/read.ts';
import { makeFindSportsSources } from '../src/mcp/sources.ts';
import { VIEW_META_KEY } from '../src/mcp/types.ts';
import type { McpEnv, Tool, ToolContext, ToolDef, ToolResult } from '../src/mcp/types.ts';
import type { GameRef, GameState } from '../src/model.ts';
import { personalize, slateLine } from '../src/profile/apply.ts';
import { emptyMemory, memoryView, observeMemory } from '../src/profile/memory.ts';
import { loadRegistry, makeSportBook } from '../src/registry.ts';
import type { SportsVocab } from '../src/registry.ts';
import { renderLine, renderMarkdown, renderText } from '../src/text.ts';
import { renderNarrow } from '../src/viz/game.ts';
import { assertSchema } from './schema-check.ts';

const NOW = Date.parse('2026-12-15T00:50:00Z');
const FIXTURES = join(import.meta.dirname, 'fixtures');
/** Only source-validation metadata is synthetic; the fixture's sports facts and dates are unchanged. */
function validated<T>(value: T): T {
  const raw = value as Json;
  return { ...raw, observed: new Date(NOW).toISOString(), freshUntil: new Date(NOW + 60_000).toISOString(),
    ...(Array.isArray(raw.games) ? { games: raw.games.map(validated) } : {}) } as T;
}
const load = <T>(name: string): T => JSON.parse(readFileSync(join(FIXTURES, name), 'utf8')) as T;
const SLATE = validated(load<Slate>('mcp-slate.json'));
const NHL_LIVE = validated(load<GameState>('mcp-state-nhl-live.json'));
const MLB_LIVE = validated(load<GameState>('mcp-state-mlb-live.json'));
const FINAL = validated(load<GameState>('mcp-state-final.json'));
const BOOK = makeSportBook(load<SportsVocab>('sports.json'));
const RENDER: Record<string, (state: GameState) => string> = { line: renderLine, text: renderText, md: renderMarkdown };
const NOT_FOUND = { error: 'not_found', message: 'No such route or game. Game keys come from /api/board.' };
const SENTENCE = "With a connected Shortstop profile, a question that names no team, player, league or event is about the profile's favourite teams, and the answer says so.";
const HIDDEN = 'Scores hidden by your spoilers setting; ask for one game to see its score.';

type Json = Record<string, any>;

/** A game from the slate as a room holds it before the start. */
const notStarted = (ref: GameRef): GameState => ({ ...ref, situation: null, events: [], eventCount: 0, lag: { basis: 'none', seconds: null }, stale: false });
const PRE = notStarted(SLATE.games.find((ref) => ref.key === 'nhl.nhl.2026020534')!); // UTA at COL, 02:00Z
const TOMORROW = notStarted({ ...SLATE.games.find((ref) => ref.key === 'nhl.nhl.2026020535')!, start: '2026-12-16T00:00:00Z' });

/** A deployment: the assets (registry), a board with a slate, rooms with states; every board request recorded. */
function world(opts: { slate?: Slate } = {}) {
  const slate = opts.slate ?? SLATE;
  const rooms = new Map<string, GameState>([NHL_LIVE, MLB_LIVE, FINAL, PRE, TOMORROW].map((state) => [state.key, state]));
  const listed = new Set([...slate.games.map((ref) => ref.key), ...rooms.keys()]);
  const asked: string[] = [];
  const env = {
    ASSETS: {
      async fetch(request: Request): Promise<Response> {
        const path = new URL(request.url).pathname;
        if (path === '/data/registry.json') return new Response(readFileSync(join(FIXTURES, 'registry.json'), 'utf8'));
        if (path === '/data/sources.json') return new Response(readFileSync(join(FIXTURES, 'sources-index.json'), 'utf8'));
        return new Response('<h1>Not found</h1>', { status: 404 });
      },
    },
    BOARD: {
      getByName: () => ({
        async fetch(address: string): Promise<Response> {
          asked.push(address);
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
          const held = rooms.get(key);
          if (held === undefined) return Response.json(NOT_FOUND, { status: 404 });
          const url = new URL(address);
          if (url.pathname === '/events') return Response.json({ key, events: held.events, observed: held.observed, freshUntil: held.freshUntil, stale: held.stale });
          const format = url.searchParams.get('format');
          return format ? new Response(RENDER[format](held), { headers: { 'x-shortstop-observed': held.observed,
            'x-shortstop-fresh-until': held.freshUntil ?? '' } }) : Response.json(held);
        },
      }),
    },
    READER: { getByName: () => ({ fetch: async () => assert.fail('these calls never read a registry page') }) },
  } as unknown as McpEnv;
  const base: ToolContext = { env, now: () => NOW, registry: () => loadRegistry(env), admit: async () => true };
  return { base, asked };
}

const STORE: DoStub = { fetch: async () => assert.fail('the sports tools never reach a store') };

function caller(over: Partial<Prefs> = {}, teams: string[] = []): Caller {
  return {
    profileId: `prf_${'a'.repeat(26)}`,
    grantId: `grt_${'b'.repeat(26)}`,
    app: 'Test app',
    via: 'oauth',
    prefs: { ...structuredClone(EMPTY_PREFS), ...over, favorites: { teams, players: [], leagues: [], sports: [] } },
  };
}

/** A personal context as WP22 builds one: the caller, the surface, and chooseForm over both. */
function personalCtx(base: ToolContext, who: Caller | null, over: Partial<Surface> = {}): PersonalContext {
  const surface: Surface = { ...NO_SURFACE, era: 'modern', ...over };
  return {
    ...base,
    caller: who,
    surface,
    choose: (req) => chooseForm(req, who?.prefs ?? null, surface),
    draw: () => null,
    profiles: STORE,
    odds: STORE,
    forget: () => {},
  };
}

/** Runs a tool and checks the answer contract: the answer twice, and the tool's own output schema. */
async function run(tool: Tool, args: Record<string, unknown>, ctx: ToolContext): Promise<{ result: ToolResult; text: string; sc: Json; lines: string[] }> {
  const result = await tool.run(args, ctx);
  const text = result.content[0].text;
  assert.equal(result.structuredContent.answer, text, 'content[0].text and structuredContent.answer are the same');
  assertSchema(result.structuredContent, tool.def.outputSchema, `${tool.def.name} ${JSON.stringify(args)}`);
  return { result, text, sc: result.structuredContent as Json, lines: text.split('\n') };
}

/** A tool that records what reached Part A and hands back Part A's own result object. */
function spy(tool: Tool) {
  const seen: Array<{ args: Record<string, unknown>; ctx: ToolContext; result: ToolResult }> = [];
  const wrapped: Tool = {
    def: tool.def,
    async run(args, ctx) {
      const result = await tool.run(args, ctx);
      seen.push({ args, ctx, result });
      return result;
    },
  };
  return { tool: wrapped, seen };
}

const TOOLS: Array<[Tool, Record<string, unknown>]> = [
  [makeAskSports(BOOK), { question: 'Flyers score' }],
  [listGames, {}],
  [getGame, { game: NHL_LIVE.key, format: 'text' }],
  [getPlays, { game: NHL_LIVE.key, last: 3 }],
  [showGame, { game: NHL_LIVE.key }],
  [makeFindSportsSources(BOOK), { sport: 'cricket' }],
  [readSportsSource, { source: 'no-such-source', endpoint: 'none' }],
];

beforeEach(() => {
  mock.timers.enable({ apis: ['Date'], now: NOW });
});
afterEach(() => {
  mock.timers.reset();
});

test('with a bare context every tool answers byte for byte as Part A: the same call, the same context, the same result', async () => {
  const { base } = world();
  for (const [tool, args] of TOOLS) {
    const s = spy(tool);
    const result = await personalize(s.tool).run(args, base);
    assert.equal(s.seen.length, 1, tool.def.name);
    assert.equal(result, s.seen[0].result, `${tool.def.name}: Part A's own result object`);
    assert.deepEqual(s.seen[0].args, args, `${tool.def.name}: Part A's own arguments`);
    assert.equal(s.seen[0].ctx, base, `${tool.def.name}: Part A's own context`);
  }
  // The deterministic ones, against a direct call too.
  for (const [tool, args] of TOOLS.slice(1, 4)) {
    assert.equal(JSON.stringify(await personalize(tool).run(args, base)), JSON.stringify(await tool.run(args, base)), tool.def.name);
  }
  // show_game's own two arguments are this layer's: Part A never sees them.
  const s = spy(showGame);
  const result = await personalize(s.tool).run({ game: NHL_LIVE.key, width: 'wide', charset: 'ascii' }, base);
  assert.deepEqual(s.seen[0].args, { game: NHL_LIVE.key });
  assert.equal(result, s.seen[0].result);
  const bad = await run(personalize(showGame), { game: NHL_LIVE.key, width: 'huge' }, base);
  assert.equal(bad.result.isError, true);
  assert.equal(bad.sc.error.code, 'bad-argument');
});

test('the def changes only by its sign-in schemes; show_game by two arguments and a description; ask_sports by one sentence', () => {
  const strip = (def: ToolDef): Json => {
    const { securitySchemes: _s, _meta, ...rest } = structuredClone(def) as Json;
    const meta = { ...(_meta ?? {}) };
    delete meta.securitySchemes;
    return Object.keys(meta).length || _meta ? { ...rest, _meta: meta } : rest;
  };
  for (const [tool] of TOOLS) {
    const before = structuredClone(tool.def);
    const def = personalize(tool).def;
    assert.deepEqual(tool.def, before, `${tool.def.name}: Part A's def is not changed`);
    assert.deepEqual(def.securitySchemes, OPEN, tool.def.name);
    assert.deepEqual(def._meta?.securitySchemes, OPEN, `${tool.def.name}: mirrored in _meta`);
    const got = strip(def);
    const want = strip({ ...tool.def, _meta: tool.def._meta ?? {} });
    if (tool.def.name === 'ask_sports') {
      assert.equal(def.description, `${tool.def.description} ${SENTENCE}`);
      assert.deepEqual({ ...got, description: '' }, { ...want, description: '' }, 'nothing else changed');
    } else if (tool.def.name === 'show_game') {
      assert.match(def.description, /^Draws one game: .* 34 columns of plain characters for chat apps or 72 for terminals, .* monospace code block\.$/);
      const props = def.inputSchema.properties as Json;
      assert.deepEqual(props.width.enum, ['narrow', 'wide']);
      assert.deepEqual(props.charset.enum, ['unicode', 'ascii']);
      const { width: _w, charset: _c, ...partA } = props;
      assert.deepEqual(partA, (tool.def.inputSchema as Json).properties);
      assert.deepEqual({ ...got, description: '', inputSchema: null }, { ...want, description: '', inputSchema: null });
      assert.equal(def._meta?.ui && (def._meta.ui as Json).resourceUri, (tool.def._meta?.ui as Json).resourceUri, 'the card link kept');
    } else {
      assert.deepEqual(got, want, `${tool.def.name}: nothing else changed`);
    }
  }
});

test("slateLine() is Part A's line for every game in the slate fixture, with and without a zone", async () => {
  const { base } = world();
  for (const args of [{}, { timezone: 'America/New_York' }, { timezone: 'Asia/Kolkata' }]) {
    const { lines, sc } = await run(listGames, args, base);
    const games = sc.games as Json[];
    assert.equal(games.length, SLATE.games.length);
    const at = lines.indexOf(slateLine(games[0], args.timezone));
    assert.ok(at > 0, `${JSON.stringify(args)}: first line found`);
    games.forEach((game, i) => assert.equal(slateLine(game, args.timezone), lines[at + i], `${game.key} ${JSON.stringify(args)}`));
  }
});

test('favourite teams come first, Part A order kept among them, each line saying whose', async () => {
  const { base } = world();
  const ctx = personalCtx(base, caller({}, ['team:nhl.nhl.COL', 'team:mlb.17.LAG']), { client: 'claude-ai' });
  const { lines, sc } = await run(personalize(listGames), {}, ctx);
  const keys = (sc.games as Json[]).map((game) => game.key);
  assert.deepEqual(keys.slice(0, 2), ['mlb.17.869914', 'nhl.nhl.2026020534']);
  assert.deepEqual(keys.slice(2), SLATE.games.map((ref) => ref.key).filter((key) => !keys.slice(0, 2).includes(key)));
  const first = lines.findIndex((line) => line.includes('mlb.17.869914'));
  assert.match(lines[first], /  LAG, your team$/);
  assert.match(lines[first + 1], /^NOT STARTED  UTA at COL  starts 02:00 UTC  NHL  nhl\.nhl\.2026020534  COL, your team$/);
  assert.equal(lines.filter((line) => line.endsWith('your team')).length, 2);
  assert.equal(sc.shown, 7);
  assert.equal(sc.total, 7);
  assert.ok(!lines.some((line) => / of \d+ shown\./.test(line)));
  // Both teams followed: one note names both.
  const both = await run(personalize(listGames), {}, personalCtx(base, caller({}, ['team:nhl.nhl.FLA', 'team:nhl.nhl.PHI'])));
  assert.ok(both.lines.some((line) => line.endsWith('nhl.nhl.2026020532  FLA and PHI, your teams')));
});

test('learned interests order games without becoming favourites or removing other games', async () => {
  const { base } = world();
  const who = caller();
  who.memory = memoryView(observeMemory(emptyMemory(), { turnId: 'turn-1', text: 'Canadiens score?' }, 'a'.repeat(64), NOW).state, NOW);
  const result = await run(personalize(listGames), {}, personalCtx(base, who));
  assert.ok([result.sc.games[0].home.code, result.sc.games[0].away.code].includes('MTL'));
  assert.deepEqual(new Set(result.sc.games.map((game: Json) => game.key)), new Set(SLATE.games.map(game => game.key)));
  assert.match(result.text, /recent interest/);
  assert.doesNotMatch(result.text, /your team/);
  assert.deepEqual(who.prefs.favorites.teams, []);
  assert.equal(result.sc.profile_order, 'chosen-favourites-then-learned-interests');
});

test('chosen favourites remain ahead of learned interests; explicit team requests stay explicit', async () => {
  const { base } = world();
  const who = caller({}, ['team:nhl.nhl.FLA']);
  who.memory = memoryView(observeMemory(emptyMemory(), { turnId: 'turn-1', text: 'I love the Canadiens' }, 'a'.repeat(64), NOW).state, NOW);
  const all = await run(personalize(listGames), {}, personalCtx(base, who));
  assert.equal(all.sc.games[0].key, NHL_LIVE.key);
  const explicit = await run(personalize(listGames), { team: 'COL' }, personalCtx(base, who));
  assert.equal(explicit.sc.profile_order, undefined);
  assert.ok(explicit.sc.games.every((game: Json) => [game.home.code, game.away.code].includes('COL')));
});

test('paused learning retains its profile view but does not reorder a sports slate', async () => {
  const { base } = world();
  const who = caller();
  const memory = observeMemory(emptyMemory(), { turnId: 'turn-1', text: 'Canadiens score?' }, 'a'.repeat(64), NOW).state;
  memory.learning.enabled = false;
  who.memory = memoryView(memory, NOW);
  const result = await run(personalize(listGames), {}, personalCtx(base, who));
  assert.deepEqual(result.sc.games.map((game: Json) => game.key), SLATE.games.map(game => game.key));
  assert.equal(result.sc.profile_order, undefined);
  assert.doesNotMatch(result.text, /recent interest/);
});

/** A 40-game slate: the 7 recorded games again and again under new keys, with Toronto at home only in the 30th. */
function bigSlate(): Slate {
  const games: GameRef[] = [];
  for (let i = 0; i < 40; i++) {
    const ref = structuredClone(i === 29 ? SLATE.games[4] : SLATE.games[i % 7]);
    const [adapter, league] = ref.key.split('.');
    ref.key = `${adapter}.${league}.${9000 + i}`;
    ref.away.code = `A${String(i).padStart(2, '0')}`;
    ref.home.code = i === 29 ? 'TOR' : `H${String(i).padStart(2, '0')}`;
    games.push(ref);
  }
  return { ...SLATE, games };
}

test("a favourite's game 30th of 40 comes first: Part A is asked for 60, then the answer is cut to the limit asked", async () => {
  const w = world({ slate: bigSlate() });
  const ctx = personalCtx(w.base, caller({}, ['team:nhl.nhl.TOR']));
  const s = spy(listGames);
  const { lines, sc } = await run(personalize(s.tool), {}, ctx);
  assert.equal(s.seen[0].args.limit, 60, 'every game Part A gives');
  assert.equal((sc.games as Json[])[0].key, 'nhl.nhl.9029');
  assert.equal(sc.shown, 25);
  assert.equal(sc.total, 40);
  assert.equal((sc.games as Json[]).length, 25);
  const gameLines = lines.filter((line) => / (nhl|mlb)\.\w+\.\d+( |$)/.test(line));
  assert.equal(gameLines.length, 25);
  assert.match(gameLines[0], /nhl\.nhl\.9029  TOR, your team$/);
  assert.ok(lines.includes('25 of 40 shown. Narrow with league or team.'), "Part A's own note, for 25");
  assert.equal(lines.filter((line) => / of \d+ shown\./.test(line)).length, 1);
  // The others keep Part A's order.
  assert.deepEqual((sc.games as Json[]).slice(1).map((game) => game.key), bigSlate().games.filter((_, i) => i !== 29).slice(0, 24).map((ref) => ref.key));

  const unset = await run(personalize(listGames), { limit: null }, ctx);
  assert.equal(unset.sc.shown, 25, 'a null limit is no limit, as Part A reads it');
  assert.equal((unset.sc.games as Json[])[0].key, 'nhl.nhl.9029');
  const ten = await run(personalize(listGames), { limit: 10 }, ctx);
  assert.equal((ten.sc.games as Json[])[0].key, 'nhl.nhl.9029');
  assert.equal(ten.sc.shown, 10);
  assert.equal(ten.sc.total, 40);
  assert.ok(ten.lines.includes('10 of 40 shown. Narrow with league or team.'));
  const sixty = await run(personalize(listGames), { limit: 60, league: 'NHL' }, ctx);
  assert.equal((sixty.sc.games as Json[])[0].key, 'nhl.nhl.9029');
  assert.equal(sixty.sc.shown, sixty.sc.total);
  // With no favourite on the slate the answer is Part A's for the call as made.
  const none = personalCtx(w.base, caller({}, ['team:nhl.nhl.XYZ']));
  assert.equal((await personalize(listGames).run({ limit: 10 }, none)).content[0].text, (await listGames.run({ limit: 10 }, w.base)).content[0].text);
  // A limit Part A refuses is still refused, by Part A.
  const refused = await run(personalize(listGames), { limit: 0 }, ctx);
  assert.equal(refused.result.isError, true);
});

test('spoilers hide the scores of live and final games in the text and in structuredContent', async () => {
  const { base } = world();
  const fav = await run(personalize(listGames), {}, personalCtx(base, caller({ spoilers: 'hide-favorites' }, ['team:nhl.nhl.FLA'])));
  const flaLine = fav.lines.find((line) => line.includes('nhl.nhl.2026020532'))!;
  assert.equal(flaLine, 'LIVE  FLA at PHI  score hidden  2nd 08:34  NHL  nhl.nhl.2026020532  FLA, your team');
  const fla = (fav.sc.games as Json[]).find((game) => game.key === 'nhl.nhl.2026020532')!;
  assert.equal(fla.home.score, null);
  assert.equal(fla.away.score, null);
  const other = (fav.sc.games as Json[]).find((game) => game.key === 'nhl.nhl.2026020531')!;
  assert.equal(other.home.score, 3, 'a game with no favourite keeps its score');
  assert.ok(fav.lines.includes('FINAL  BUF 4 at OTT 3  OT  NHL  nhl.nhl.2026020531'));
  assert.equal(fav.lines[fav.lines.length - 1], HIDDEN);

  const all = await run(personalize(listGames), {}, personalCtx(base, caller({ spoilers: 'hide-all' })));
  assert.ok(all.lines.includes('FINAL  BUF at OTT  score hidden  NHL  nhl.nhl.2026020531'), 'a final keeps no hint of how close it was');
  assert.ok(all.lines.includes('NOT STARTED  UTA at COL  starts 02:00 UTC  NHL  nhl.nhl.2026020534'), 'nothing to hide before the start');
  for (const game of all.sc.games as Json[]) {
    assert.equal(game.home.score, null, game.key);
    assert.equal(game.away.score, null, game.key);
  }
  assert.doesNotMatch(all.text, /[A-Z]{3} \d+ at [A-Z]{3} \d+/, 'no score anywhere in the text');
  assert.equal(all.lines[all.lines.length - 1], HIDDEN);
  assert.equal(all.sc.shown, 7);

  const show = await run(personalize(listGames), {}, personalCtx(base, caller({ spoilers: 'show' }, [])));
  assert.equal(show.text, (await listGames.run({}, base)).content[0].text, "'show' is Part A's answer");
  // Part A's wording drifts (here every game line says 'IN PLAY'): the lines are found by their keys and still hidden.
  const drifted: Tool = {
    def: listGames.def,
    async run(args, ctx) {
      const result = await listGames.run(args, ctx);
      const text = result.content[0].text.replace(/^LIVE /gm, 'IN PLAY ');
      return { ...result, content: [{ type: 'text', text }], structuredContent: { ...result.structuredContent, answer: text } };
    },
  };
  const held = await run(personalize(drifted), {}, personalCtx(base, caller({ spoilers: 'hide-all' })));
  assert.doesNotMatch(held.text, /[A-Z]{3} \d+ at [A-Z]{3} \d+/, 'no score anywhere, whatever the wording');
  assert.equal(held.lines[held.lines.length - 1], HIDDEN);
  // Asking for one game shows its score.
  const one = await run(personalize(getGame), { game: NHL_LIVE.key }, personalCtx(base, caller({ spoilers: 'hide-all' })));
  assert.match(one.text, /FLA 1 at PHI 3/);
});

test('the zone comes from the app before the profile, the second line says which, and a zone in the call wins', async () => {
  const { base } = world();
  const profile = caller({ timezone: 'America/New_York' });
  const fromProfile = await run(personalize(listGames), {}, personalCtx(base, profile));
  assert.equal(fromProfile.lines[1], 'Times in America/New_York (your Shortstop profile).');
  assert.ok(fromProfile.lines.includes('NOT STARTED  UTA at COL  starts 21:00 EST  NHL  nhl.nhl.2026020534'));
  const fromApp = await run(personalize(listGames), {}, personalCtx(base, profile, { hints: { timezone: 'America/Chicago' } }));
  assert.equal(fromApp.lines[1], 'Times in America/Chicago (from your app).');
  assert.ok(fromApp.lines.includes('NOT STARTED  UTA at COL  starts 20:00 CST  NHL  nhl.nhl.2026020534'));
  const asked = await run(personalize(listGames), { timezone: 'Europe/Paris' }, personalCtx(base, profile, { hints: { timezone: 'America/Chicago' } }));
  assert.equal(asked.text, (await listGames.run({ timezone: 'Europe/Paris' }, base)).content[0].text, "the call's own zone: Part A's answer");
  const broken = await run(personalize(listGames), {}, personalCtx(base, caller({ timezone: 'Not/AZone' })));
  assert.equal(broken.text, (await listGames.run({}, base)).content[0].text, 'a zone Intl does not know is left out');
  const none = await run(personalize(listGames), {}, personalCtx(base, null));
  assert.equal(none.text, (await listGames.run({}, base)).content[0].text);

  // ask_sports takes timezone too: the zone reaches it, and its answer says so on its second line.
  const ask = spy(makeAskSports(BOOK));
  const answer = await run(personalize(ask.tool), { question: 'what games are on tonight' }, personalCtx(base, profile));
  assert.equal(ask.seen[0].args.timezone, 'America/New_York');
  assert.equal(answer.lines[1], 'Times in America/New_York (your Shortstop profile).');
  assert.equal(answer.lines.filter((line) => line.startsWith('Times in ')).length, 1);
});

test('get_game for a game not started ends with the local start when a zone resolves, and only then', async () => {
  const { base } = world();
  const partA = (await getGame.run({ game: PRE.key }, base)).content[0].text;
  const fromProfile = await run(personalize(getGame), { game: PRE.key }, personalCtx(base, caller({ timezone: 'America/New_York' })));
  assert.equal(fromProfile.text, `${partA}\nStarts 9:00 PM EST (America/New_York, your Shortstop profile).`);
  const fromApp = await run(personalize(getGame), { game: PRE.key, format: 'md' }, personalCtx(base, null, { hints: { timezone: 'America/Los_Angeles' } }));
  assert.equal(fromApp.lines[fromApp.lines.length - 1], 'Starts 6:00 PM PST (America/Los_Angeles, from your app).');
  const tomorrow = await run(personalize(getGame), { game: TOMORROW.key }, personalCtx(base, caller({ timezone: 'America/New_York' })));
  assert.match(tomorrow.lines[tomorrow.lines.length - 1], /^Starts Tue, Dec 15, 7:00 PM EST \(America\/New_York, your Shortstop profile\)\.$/, 'another day there: the day too');
  const noZone = await run(personalize(getGame), { game: PRE.key }, personalCtx(base, caller()));
  assert.equal(noZone.text, partA);
  const live = await run(personalize(getGame), { game: NHL_LIVE.key }, personalCtx(base, caller({ timezone: 'America/New_York' })));
  assert.equal(live.text, (await getGame.run({ game: NHL_LIVE.key }, base)).content[0].text, 'a game under way: no start line');
  const plays = await run(personalize(getPlays), { game: NHL_LIVE.key, last: 2 }, personalCtx(base, caller({ timezone: 'America/New_York' })));
  assert.equal(plays.text, (await getPlays.run({ game: NHL_LIVE.key, last: 2 }, base)).content[0].text, 'get_plays: the schemes only');
});

const FENCES = (text: string) => text.split('\n').filter((line) => line.startsWith('```')).length;
const BOX = /[─-▟]/;

test('show_game: a card has no fence, the narrow form one, the wide form Part A\'s', async () => {
  const { base } = world();
  const partA = (await showGame.run({ game: NHL_LIVE.key }, base)).content[0].text.split('\n');
  const read = partA[partA.length - 1];
  const words = renderLine(NHL_LIVE);

  const card = await run(personalize(showGame), { game: NHL_LIVE.key }, personalCtx(base, null, { ui: true, client: 'claude-ai' }));
  assert.equal(FENCES(card.text), 0);
  assert.deepEqual(card.lines, [words, read]);
  assert.ok(card.result._meta?.[VIEW_META_KEY], 'the card still gets its view state');

  const narrow = await run(personalize(showGame), { game: NHL_LIVE.key }, personalCtx(base, null, { ui: false, client: 'claude-ai' }));
  assert.equal(FENCES(narrow.text), 2, 'one fence: its opening and its close');
  const drawing = renderNarrow(narrow.result._meta?.[VIEW_META_KEY] as GameState);
  assert.deepEqual(narrow.lines, [words, '```text', ...drawing, '```', read]);
  for (const line of drawing) assert.ok(line.length <= 34 && /^[\x20-\x7e]*$/.test(line), line);

  const wide = await run(personalize(showGame), { game: NHL_LIVE.key }, personalCtx(base, null, { client: 'claude-code' }));
  assert.deepEqual(wide.lines, [words, ...partA], "the words line, then Part A's text unchanged");

  const asked = await run(personalize(showGame), { game: NHL_LIVE.key, width: 'wide' }, personalCtx(base, null, { client: 'claude-ai' }));
  assert.deepEqual(asked.lines, [words, ...partA], 'the width asked');
  const plain = await run(personalize(showGame), { game: NHL_LIVE.key, width: 'wide', charset: 'ascii' }, personalCtx(base, null, { client: 'claude-ai' }));
  assert.ok(!BOX.test(plain.text), 'ASCII: no box or block character left');
  assert.ok(BOX.test(wide.text), 'Part A draws with box characters');
  plain.lines.slice(1).forEach((line, i) => assert.equal([...line].length, [...partA[i]].length, `line ${i + 1} keeps its columns`));
  const off = await run(personalize(showGame), { game: NHL_LIVE.key }, personalCtx(base, caller({ charts: 'off' }), { client: 'claude-code' }));
  assert.deepEqual(off.lines, [words, read], 'pictures turned off: the words and the source');
  const kept = await run(personalize(showGame), { game: NHL_LIVE.key }, personalCtx(base, caller({ card: 'off' }), { ui: true, client: 'claude-ai' }));
  assert.equal(FENCES(kept.text), 2, 'card: off keeps the drawing in the text');
});

test('show_game on ChatGPT: the card it draws, and the drawing for the one ask_sports runs inside itself', async () => {
  const { base } = world();
  const gpt = { chatgpt: true, client: 'openai-mcp', ui: null };
  const card = await run(personalize(showGame), { game: MLB_LIVE.key }, personalCtx(base, null, gpt));
  assert.equal(FENCES(card.text), 0, 'a modern call with openai/ keys to a card-linking tool: the card, no drawing');
  const inside = await run(personalize(showGame, { card: false }), { game: MLB_LIVE.key }, personalCtx(base, null, gpt));
  assert.equal(FENCES(inside.text), 2);
  assert.ok(inside.lines.includes('```text'));
  assert.ok(inside.lines.some((line) => /^3B \[[ x]\] {7}\[[ x]\] 1B/.test(line)), 'the narrow diamond');
  // A game not started: the drawing prints the start in the zone, and the start line says whose zone it is.
  const pre = await run(personalize(showGame, { card: false }), { game: TOMORROW.key }, personalCtx(base, caller({ timezone: 'America/New_York' }), gpt));
  assert.ok(pre.lines.includes('Starts 2026-12-15 19:00 EST'));
  assert.match(pre.lines[pre.lines.length - 1], /^Starts Tue, Dec 15, 7:00 PM EST \(America\/New_York, your Shortstop profile\)\.$/);
});
