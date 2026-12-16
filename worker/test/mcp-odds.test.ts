// get_odds end to end on WP23's recordings. A fake READER answers each address with the reply the Reader returned
// when it was recorded (worker/test/fixtures/odds/), and holds every request to the real readRequest, the 12,000
// ceiling, the 240-character pick and its endpoint's template; every other address answers as a 404 does. One
// reply is reshaped here from a recording: Kalshi's FLA at BOS event (from the NHL games list, the same object).
// Polymarket's hour of history is an unmodified live Reader recording, not a slice of the failed 1d response. The real
// OddsBook keeps prices over WP13's storage stand-in; the real chooseForm and draw decide pictures. Nothing here
// touches the network.

import assert from 'node:assert/strict';
import { readFileSync, readdirSync } from 'node:fs';
import { afterEach, beforeEach, mock, test } from 'node:test';
import { chooseForm } from '../src/display.ts';
import { EMPTY_PREFS, NO_SURFACE, ODDS_OP, OPEN, quoteKey } from '../src/mcp/contracts.ts';
import type { Caller, OddsQuote, Prefs, Surface } from '../src/mcp/contracts.ts';
import { getOdds } from '../src/mcp/odds.ts';
import type { McpEnv, ToolContext, ToolResult } from '../src/mcp/types.ts';
import { OddsBook, ROWS_PER_DAY, SLOT_MS } from '../src/odds/book.ts';
import { price } from '../src/odds/convert.ts';
import { PICKS } from '../src/odds/where.ts';
import { readRequest } from '../src/reader/reader.ts';
import type { ReadRequest } from '../src/reader/reader.ts';
import { builtUrlOk } from '../src/reader/rules.ts';
import { loadRegistry, resetRegistryCache } from '../src/registry.ts';
import { draw } from '../src/viz/rule.ts';
import { sqliteStorage } from './fixtures/sqlite.ts';
import { assertSchema, dialectErrors } from './schema-check.ts';

type Json = Record<string, any>;
type Note = { name: string; source: string; endpoint: string; params: Record<string, string>; pick: string; url: string; read_at: string; status: string; total?: number };

const NOW = Date.parse('2026-12-16T01:45:00Z'); // just after the recordings were made
const TUESDAY = Date.parse('2026-12-15T15:00:00Z');
const DIR = new URL('./fixtures/odds/', import.meta.url);
const file = (name: string) => readFileSync(new URL(name, DIR), 'utf8');
const REGISTRY = JSON.parse(file('registry.json')) as { built: string; sources: Json[] };
const NOTES: Note[] = readdirSync(DIR).filter((f) => f.endsWith('.note.json')).map((f) => ({ ...JSON.parse(file(f)), name: f.replace('.note.json', '') }));
const SLATE = JSON.parse(readFileSync(new URL('./fixtures/mcp-slate.json', import.meta.url), 'utf8')) as Json;

/** What the Reader returned for each address, as recorded. */
const REPLIES = new Map<string, { text: string; total: number; readAt: string; pick: string }>();
for (const n of NOTES.filter((x) => x.status === 'ok')) {
  const text = file(`${n.name}.reply.txt`);
  REPLIES.set(n.url, { text, total: n.total ?? text.length, readAt: n.read_at, pick: n.pick });
}
const recorded = (name: string) => NOTES.find((n) => n.name === name)!;
const KALSHI_EVENT = 'https://external-api.kalshi.com/trade-api/v2/events/';
// Made here: the FLA at BOS event exactly as the NHL games list holds it, in the event read's shape.
{
  const games = JSON.parse(file('kalshi-nhl-games.reply.txt')) as { events: Array<Json> };
  const { markets, ...event } = games.events.find((e) => e.event_ticker === 'KXNHLGAME-26DEC15FLABOS')!;
  const text = JSON.stringify({ event, markets });
  REPLIES.set(`${KALSHI_EVENT}KXNHLGAME-26DEC15FLABOS`, { text, total: text.length, readAt: '2026-12-16T01:39:58Z', pick: PICKS.kalshiEvent });
  const list = recorded('kalshi-nhl-games');
  REPLIES.set(list.url.replace('limit=3', 'limit=20'), { ...REPLIES.get(list.url)! });
  const nba = recorded('kalshi-nba-games');
  REPLIES.set(nba.url.replace('limit=3', 'limit=20'), { ...REPLIES.get(nba.url)! });
}
const PHX_TOKEN = '1810903288471405249553822791442706410656782072627126402645764645527645190532';
const HOUR = JSON.parse(file('polymarket-price-history-1h.reply.txt')).data as Array<{ timestamp: number; price: number }>;

// Fake successful validation now, over the authentic recorded body; source event/history times are unchanged.
const okReply = (r: { text: string; total: number; readAt: string }, url: string, now = NOW) => ({
  ok: true, text: r.text, total: r.total, offset: 0, returned: r.text.length, truncated: false, nextOffset: null, fields: [], partial: false,
  readAt: new Date(now - 5_000).toISOString(), ageS: 5, stale: false, expiresAt: new Date(now + 25_000).toISOString(), reusable: true,
  finalUrl: url, contentType: 'application/json',
});

type Answer = (req: ReadRequest) => unknown | undefined;

function book(now: () => number) {
  const storage = sqliteStorage();
  let alarm: number | null = null;
  const state = {
    storage: Object.assign(storage, { getAlarm: async () => alarm, setAlarm: async (t: number) => void (alarm = t) }),
    blockConcurrencyWhile: <T>(fn: () => Promise<T>) => fn(),
  };
  const odds = new OddsBook(state, {}, { now });
  return { odds, storage, stub: { fetch: (input: string, init?: RequestInit) => odds.fetch(new Request(input, init)) } };
}

interface WorldOpts {
  now?: number;
  prefs?: Partial<Prefs>;
  hints?: Surface['hints'];
  sources?: Json[];
  answer?: Answer;
  bare?: boolean;
  slate?: Json;
  game?: Json;
  store?: ReturnType<typeof book>;
}

/** A registry, a READER that checks and records every request, a board with Part A's slate, and a profile. */
function world(opts: WorldOpts = {}) {
  resetRegistryCache();
  const now = opts.now ?? NOW;
  mock.timers.setTime(now);
  const validated = (value: Json): Json => ({ ...value, observed: new Date(now - 5_000).toISOString(), freshUntil: new Date(now + 25_000).toISOString(),
    ...(Array.isArray(value.games) ? { games: value.games.map((game: Json) => validated(game)) } : {}) });
  const asked: ReadRequest[] = [];
  const registry = JSON.stringify({ built: REGISTRY.built, sources: opts.sources ?? REGISTRY.sources });
  const env = {
    ASSETS: {
      async fetch(request: Request): Promise<Response> {
        return new URL(request.url).pathname === '/data/registry.json' ? new Response(registry, { headers: { 'content-type': 'application/json' } }) : new Response('', { status: 404 });
      },
    },
    READER: {
      getByName(name: string) {
        assert.equal(name, 'reader');
        return {
          async fetch(input: string, init?: RequestInit): Promise<Response> {
            assert.equal(input, 'https://reader/read');
            assert.equal(init?.method, 'POST');
            const body = JSON.parse(String(init?.body));
            const req = readRequest(body);
            assert.ok(typeof req !== 'string', `the real readRequest refused it: ${req}`);
            assert.ok(req.maxChars <= 12_000);
            assert.ok((req.pick ?? '').length <= 240);
            const src = (opts.sources ?? REGISTRY.sources).find((s) => s.id === req.sourceId);
            assert.ok(src, req.sourceId);
            assert.ok(src.endpoints.some((e: Json) => builtUrlOk(req.url, e.url)), `${req.url} is built on one of ${req.sourceId}'s templates`);
            assert.ok(!/gamma-api\.polymarket\.com\/(events\?|public-search)/.test(req.url), 'Polymarket is never read by tag or search');
            asked.push(req);
            const own = opts.answer?.(req);
            const out = own ?? (REPLIES.has(req.url)
              ? (assert.equal(req.pick, REPLIES.get(req.url)!.pick, 'the recorded pick'), okReply(REPLIES.get(req.url)!, req.url, now))
              : { ok: false, code: 'source-down', reason: `${new URL(req.url).host} answered 404` });
            return Response.json(out);
          },
        };
      },
    },
    BOARD: {
      getByName: () => ({
        async fetch(address: string): Promise<Response> {
          const url = new URL(address);
          if (url.pathname === '/slate') return Response.json({ ...validated(opts.slate ?? SLATE), date: url.searchParams.get('date') ?? (opts.slate ?? SLATE).date });
          if (url.pathname === '/listed' && opts.game?.key === url.searchParams.get('key')) return new Response(null, { status: 204 });
          return Response.json({ error: 'not_found', message: 'No such game.' }, { status: 404 });
        },
      }),
    },
    ROOM: { getByName: () => ({ fetch: async () => opts.game ? Response.json(validated(opts.game)) : Response.json({ error: 'not_found', message: 'No such game.' }, { status: 404 }) }) },
  } as unknown as McpEnv;
  const base: ToolContext = { env, now: () => now, registry: () => loadRegistry(env), admit: async () => assert.fail('a tool never admits itself') };
  const store = opts.store ?? book(() => now);
  if (opts.bare) return { ctx: base, asked, store };
  const prefs: Prefs = { ...EMPTY_PREFS, favorites: { teams: [], players: [], leagues: [], sports: [] }, ...opts.prefs };
  const caller: Caller = { profileId: `prf_${'a'.repeat(26)}`, grantId: `grt_${'b'.repeat(26)}`, app: 'Test app', via: 'oauth', prefs };
  const surface: Surface = { ...NO_SURFACE, route: 'mcp', hints: opts.hints ?? {} };
  const ctx = {
    ...base, caller, surface, draw, odds: store.stub, forget: () => {},
    choose: (req: Parameters<typeof chooseForm>[0]) => chooseForm(req, prefs, surface),
  };
  return { ctx: ctx as ToolContext, asked, store };
}

/** One call, checked as every answer must be. */
async function call(args: Record<string, unknown>, w = world()): Promise<{ r: ToolResult; text: string; sc: Json; asked: ReadRequest[] }> {
  const before = w.asked.length;
  const r = await getOdds.run(args, w.ctx);
  const asked = w.asked.slice(before);
  const text = r.content[0].text;
  assertSchema(r.structuredContent, getOdds.def.outputSchema, 'structuredContent');
  assert.equal(r.structuredContent.answer, text);
  assert.ok(text.length <= 2_500, `${text.length} characters`);
  assert.ok(!/favou?rite/i.test(text), 'never the word favourite');
  assert.ok(asked.length <= 3 || (args.movement === true && asked.length === 4), `${asked.length} reads`);
  if (r.isError) assert.equal(r.structuredContent.type, 'error');
  else {
    assert.equal(r.structuredContent.type, 'odds');
    assert.match(text.split('\n')[0], /\. Moneyline; prices only, no picks\.$/);
    assert.match(text.split('\n').at(-1)!, /^Read \d\d:\d\d:\d\dZ from https:\/\//);
  }
  return { r, text, sc: r.structuredContent as Json, asked };
}

const hosts = (asked: ReadRequest[]) => asked.map((q) => `${q.sourceId} ${new URL(q.url).pathname}`);
const unverified = (id: string) => REGISTRY.sources.map((s) => (s.id === id ? { ...s, status: 'candidate' } : s));

beforeEach(() => { resetRegistryCache(); mock.timers.enable({ apis: ['Date'], now: NOW }); });
afterEach(() => mock.timers.reset());

test('the definition is E5\'s: one game, four markets of format, open to every caller, read-only', () => {
  const d = getOdds.def;
  assert.equal(d.name, 'get_odds');
  assert.equal(d.title, 'Odds and market prices');
  assert.match(d.description, /^Returns current moneyline prices for one game from sportsbooks and prediction markets that publish them openly/);
  assert.match(d.description, /Spread and total markets are not covered yet\./);
  assert.match(d.description, /Facts only: no picks, predictions or advice, and nothing about where betting is legal\./);
  assert.match(d.description, /season-long futures such as championship or award odds go through ask_sports/);
  assert.deepEqual(dialectErrors(d.inputSchema), []);
  const props = d.inputSchema.properties as Json;
  assert.deepEqual(Object.keys(props), ['game', 'league', 'date', 'market', 'odds_format', 'movement', 'timezone', 'width']);
  assert.deepEqual(props.league.enum, ['nhl', 'mlb', 'nfl', 'nba', 'college-football', 'college-basketball', 'premier-league', 'mls']);
  assert.deepEqual(props.odds_format.enum, ['american', 'decimal', 'fractional', 'probability']);
  assert.deepEqual(d.inputSchema.required, ['game']);
  assert.equal(d.inputSchema.additionalProperties, false);
  assert.deepEqual((d.outputSchema.properties as Json).board, { type: 'object' });
  assert.deepEqual(d.annotations, { title: 'Odds and market prices', readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: true });
  assert.deepEqual(d.securitySchemes, OPEN);
  assert.deepEqual(d._meta?.securitySchemes, OPEN);
});

const lines = (text: string) => text.split('\n');
const BOS_FAN: Partial<Prefs> = { favorites: { teams: ['team:nhl.nhl.BOS'], players: [], leagues: [], sports: [] } };
const READ_404 = (pattern: RegExp): Answer => (req) => (pattern.test(req.url) ? { ok: false, code: 'source-down', reason: `${new URL(req.url).host} answered 404` } : undefined);
const kept = (w: ReturnType<typeof world>) => (w.store.storage.db.prepare('SELECT COUNT(*) AS n FROM quotes').get() as { n: number }).n;
const MOVED = /^.+ was .+ at (?:[A-Z][a-z]{2} \d{1,2} )?\d\d:\d\dZ\.$/;

test("an NHL team: Kambi's list, then Kalshi by the ticker built for the game; two reads, each source labelled", async () => {
  const { text, sc, asked } = await call({ game: 'Bruins' });
  assert.deepEqual(hosts(asked), ['kambi-offering-api /offering/v2018/ub/listView/ice_hockey/nhl.json', 'kalshi-trade-api /trade-api/v2/events/KXNHLGAME-26DEC15FLABOS']);
  assert.equal(asked[0].pick, PICKS.kambi);
  assert.deepEqual(lines(text).slice(0, 3), [
    'FLA at BOS, started 12:08 AM UTC. Moneyline; prices only, no picks.',
    'Unibet, regulation time: FLA -185, BOS +700, draw +255.',
    'Kalshi, market price: FLA -292, BOS +292.',
  ]);
  assert.equal(lines(text)[3], `Read 01:44:55Z from ${recorded('kambi-nhl').url}, ${KALSHI_EVENT}KXNHLGAME-26DEC15FLABOS.`);
  assert.equal(lines(text).length, 4);
  assert.equal(sc.as_of, '2026-12-16T01:44:55.000Z');
  assert.deepEqual(sc.lag, { basis: 'cache', seconds: 5 });
  const tier = (id: string) => REGISTRY.sources.find((x) => x.id === id)!.tier;
  assert.deepEqual(sc.sources.map((x: Json) => [x.id, x.name, x.tier, x.read_at]), [
    ['kambi-offering-api', 'Unibet', tier('kambi-offering-api'), '2026-12-16T01:44:55.000Z'], ['kalshi-trade-api', 'Kalshi', tier('kalshi-trade-api'), '2026-12-16T01:44:55.000Z'],
  ]);
  assert.deepEqual(sc.board.game, { key: null, league: 'nhl', away: 'FLA', home: 'BOS', start: '2026-12-16T00:08:00Z' });
  assert.equal(sc.board.market, 'moneyline');
  assert.deepEqual(sc.board.quotes.map((q: OddsQuote) => `${q.label}|${q.kind}|${q.selection}`), [
    'Unibet (Kambi), regulation time|book|FLA', 'Unibet (Kambi), regulation time|book|BOS', 'Unibet (Kambi), regulation time|book|draw', 'Kalshi|market|FLA', 'Kalshi|market|BOS',
  ]);
  assert.ok(sc.board.quotes.every((q: OddsQuote) => q.readAt && q.url.startsWith('https://')));
  assert.deepEqual(sc.board.missing, []);
  assert.equal(sc.format, 'american');
});

test("the profile's team gets the mark, never a word; the profile's zone prints the start", async () => {
  const { text } = await call({ game: 'Bruins' }, world({ prefs: { ...BOS_FAN, timezone: 'America/New_York' } }));
  assert.deepEqual(lines(text).slice(0, 4), [
    'FLA at BOS*, started 7:08 PM EST. Moneyline; prices only, no picks.',
    'Unibet, regulation time: FLA -185, BOS* +700, draw +255.',
    'Kalshi, market price: FLA -292, BOS* +292.',
    '* your team',
  ]);
  assert.ok(!text.includes('FLA*'));
});

test('an expired source copy is omitted while fresh available prices keep their exact read timestamps', async () => {
  const oldAt = new Date(NOW - 31_000).toISOString();
  const freshAt = new Date(NOW - 5_000).toISOString();
  const w = world({ answer: (req) => {
    const entry = REPLIES.get(req.url);
    if (!entry) return undefined;
    return { ...okReply(entry, req.url), readAt: req.sourceId === 'kambi-offering-api' ? oldAt : freshAt,
      ageS: req.sourceId === 'kambi-offering-api' ? 31 : 5, stale: req.sourceId === 'kambi-offering-api' };
  } });
  const { sc, text } = await call({ game: 'Bruins' }, w);
  assert.equal(sc.stale, false);
  assert.equal(sc.partial, true);
  assert.match(text, /Not read: Unibet, no currently validated source copy/);
  assert.ok(sc.board.quotes.every((q: OddsQuote) => q.source === 'kalshi-trade-api' && q.readAt === freshAt));
  assert.ok(!text.includes('Unibet, regulation time:'));
  const kept = w.store.storage.db.prepare('SELECT source, at FROM quotes').all() as Array<{ source: string; at: number }>;
  assert.equal(kept.length, 2, 'stale book prices were not recorded as fresh observations');
  assert.ok(kept.every((q) => q.source === 'kalshi-trade-api' && q.at === Date.parse(freshAt)));
});

test('invalid legacy Reader ages never serve or record expired prices', async () => {
  const w = world({ answer: (req) => {
    const entry = REPLIES.get(req.url);
    return entry ? { ...okReply(entry, req.url), ageS: 7200 } : undefined;
  } });
  const { sc, text } = await call({ game: 'Bruins' }, w);
  assert.equal(sc.type, 'error');
  assert.equal(sc.error.code, 'source-down');
  assert.ok(!text.includes('FLA -185'));
  assert.equal(kept(w), 0);
});

test('legacy and malformed Reader successes never expose or record a current price', async () => {
  for (const over of [
    { stale: true }, { stale: undefined }, { reusable: undefined }, { expiresAt: undefined },
    { expiresAt: new Date(NOW).toISOString() }, { readAt: new Date(NOW + 1).toISOString() },
    { readAt: '2026-02-30T01:44:55Z' }, { ageS: -1 }, { ageS: 0.5 },
    { reusable: false, expiresAt: new Date(NOW - 5_000).toISOString(), ageS: 0 },
  ]) {
    const w = world({ answer: (req) => {
      const entry = REPLIES.get(req.url);
      return entry ? { ...okReply(entry, req.url), ...over } : undefined;
    } });
    const { r, sc, text } = await call({ game: 'Bruins' }, w);
    assert.equal(r.isError, true, JSON.stringify(over));
    assert.equal(sc.error.code, 'source-down');
    assert.equal(sc.board, undefined);
    assert.ok(!text.includes('FLA -185'));
    assert.equal(kept(w), 0);
  }
});

test('a quote expiring during a later read is omitted; only the still-fresh source is served and recorded', async () => {
  let clock = NOW;
  const game = { ...SLATE.games.find((g: Json) => g.key.startsWith('nhl.')), key: 'nhl.nhl.2026020540', start: '2026-12-16T00:08:00Z',
    away: { code: 'FLA', name: 'Florida Panthers' }, home: { code: 'BOS', name: 'Boston Bruins' } };
  const w = world({ slate: { ...SLATE, games: [game] }, answer: (req) => {
    const entry = REPLIES.get(req.url);
    if (!entry) return undefined;
    if (req.sourceId === 'kambi-offering-api') return { ...okReply(entry, req.url), expiresAt: new Date(NOW + 1000).toISOString() };
    clock += 1000;
    mock.timers.setTime(clock);
    return okReply(entry, req.url, clock);
  } });
  w.ctx.now = () => clock;
  const { r, text, sc } = await call({ game: game.key }, w);
  assert.equal(r.isError, undefined);
  assert.equal(sc.partial, true);
  assert.ok(sc.board.quotes.every((quote: OddsQuote) => quote.source === 'kalshi-trade-api'));
  assert.match(text, /Unibet, its source validation expired during this request/);
  assert.ok(!text.includes('Unibet, regulation time:'));
  const rows = w.store.storage.db.prepare('SELECT source FROM quotes').all() as Array<{ source: string }>;
  assert.equal(rows.length, 2);
  assert.ok(rows.every((row) => row.source === 'kalshi-trade-api'));
});

test('zero-cache prices validated in the current RPC answer once with their exact immutable metadata', async () => {
  const w = world({ answer: (req) => {
    const entry = REPLIES.get(req.url);
    const readAt = new Date(NOW).toISOString();
    return entry ? { ...okReply(entry, req.url), readAt, expiresAt: readAt, ageS: 0, reusable: false } : undefined;
  } });
  const { r, sc } = await call({ game: 'Bruins' }, w);
  assert.equal(r.isError, undefined);
  assert.equal(sc.reusable, false);
  assert.equal(Date.parse(sc.fresh_until), NOW);
  assert.ok(sc.freshness.every((read: Json) => read.readAt === read.expiresAt && read.reusable === false));
});

test('odds inherit an earlier game-selection deadline even when the price sources stay fresh longer', async () => {
  const game = { ...SLATE.games.find((g: Json) => g.key.startsWith('nhl.')), key: 'nhl.nhl.2026020540', start: '2026-12-16T00:08:00Z',
    away: { code: 'FLA', name: 'Florida Panthers' }, home: { code: 'BOS', name: 'Boston Bruins' } };
  const w = world({ slate: { ...SLATE, games: [game] } });
  const board = w.ctx.env.BOARD;
  const freshUntil = new Date(NOW + 500).toISOString();
  w.ctx.env.BOARD = { getByName: (name) => ({ fetch: async (address) => {
    const response = await board.getByName(name).fetch(address);
    if (new URL(address).pathname !== '/slate') return response;
    const body = await response.json() as Json;
    return Response.json({ ...body, freshUntil, games: body.games.map((g: Json) => ({ ...g, freshUntil })) });
  } }) };
  const { r, sc } = await call({ game: game.key }, w);
  assert.equal(r.isError, undefined);
  assert.equal(sc.fresh_until, freshUntil);
  assert.ok(sc.freshness.some((read: Json) => read.expiresAt === freshUntil));
});

test('a source not verified in the registry is never read; the market after it is read by its built slug', async () => {
  const w = world({ sources: unverified('kalshi-trade-api') });
  const { text, asked } = await call({ game: 'Suns' }, w);
  assert.deepEqual(hosts(asked), ['kambi-offering-api /offering/v2018/ub/listView/basketball/nba.json', 'polymarket-gamma-api /markets/slug/nba-phx-det-2026-12-16']);
  assert.ok(lines(text).includes('Polymarket, market price: PHX +174, DET -174.'));
  assert.ok(lines(text).includes('Not read: Kalshi, candidate in the registry, not verified.'));
  const keyed = REGISTRY.sources.map((x) => (x.id === 'kambi-offering-api' ? { ...x, auth: 'key', env: ['KAMBI_KEY'] } : x));
  const k = await call({ game: 'Cavaliers' }, world({ sources: keyed }));
  assert.deepEqual(hosts(k.asked), ['kalshi-trade-api /trade-api/v2/events'], 'no ticker without a game: the games list, tightly picked');
  assert.equal(k.asked[0].pick, PICKS.kalshiGames);
  assert.equal(lines(k.text)[0], 'SAS at CLE, on Dec 15. Moneyline; prices only, no picks.');
  assert.ok(lines(k.text).includes('Not read: Unibet, needs a key.'));
});

test('with movement and a market matched, a fourth read of its price history and a sparkline labelled as a market', async () => {
  const w = world({ now: Date.parse(recorded('polymarket-price-history-1h').read_at), answer: READ_404(/kalshi/) });
  const { text, asked } = await call({ game: 'Suns', movement: true }, w);
  assert.equal(asked.length, 4);
  assert.deepEqual(hosts(asked).slice(0, 3), ['kambi-offering-api /offering/v2018/ub/listView/basketball/nba.json', 'kalshi-trade-api /trade-api/v2/events/KXNBAGAME-26DEC16PHXDET', 'polymarket-gamma-api /markets/slug/nba-phx-det-2026-12-16']);
  assert.equal(asked[3].sourceId, 'polymarket-data-api');
  assert.equal(asked[3].url, `https://data-api.polymarket.com/v2/prices-history?token_id=${PHX_TOKEN}&interval=1h`);
  const title = lines(text).find((l) => l.startsWith('Polymarket, market price, PHX: '));
  assert.ok(title, text);
  assert.match(title, new RegExp(`: \\d+(\\.\\d)?% at \\d\\d:\\d\\d:\\d\\dZ to \\d+(\\.\\d)?% at \\d\\d:\\d\\d:\\d\\dZ, ${HOUR.length} points\\.$`));
  const fence = lines(text).indexOf('```text');
  assert.ok(fence > 0, 'the sparkline is drawn');
  const end = lines(text).indexOf('```', fence + 1);
  assert.ok(end > fence);
  const alternative = lines(text)[end + 1];
  assert.ok(alternative && alternative.length <= 140 && !alternative.startsWith('Not read:'),
    'the chart has a short text alternative immediately after its closing fence');
  assert.ok(lines(text).includes('Not read: Kalshi, no game at KXNBAGAME-26DEC16PHXDET.'));
});

test('never a fourth read otherwise: not without movement, and not when the market matched has no history', async () => {
  const plain = await call({ game: 'Suns' }, world({ answer: READ_404(/kalshi/) }));
  assert.equal(plain.asked.length, 3);
  assert.ok(!plain.text.includes('```'));
  const kalshi = await call({ game: 'Suns', movement: true });
  assert.equal(kalshi.asked.length, 2, 'Kalshi matched: Polymarket is not read, and Kalshi has no history endpoint');
  assert.ok(!kalshi.text.includes('```'));
});

test('a plain call over a game with 6 kept snapshots has no picture and one movement clause at most', async () => {
  const w = world({ prefs: { charts: 'always' } });
  const game = 'nhl:FLA-BOS:2026-12-16T00:08:00Z';
  const start = NOW - 6 * 4 * SLOT_MS;
  for (let i = 0; i < 6; i++) {
    const at = start + i * 4 * SLOT_MS;
    const quotes = [
      { source: 'kambi-offering-api', label: 'Unibet (Kambi), regulation time', kind: 'book', market: 'moneyline', selection: 'FLA', line: null, decimal: 1.7 - i * 0.02, readAt: '', url: '' },
      { source: 'kambi-offering-api', label: 'Unibet (Kambi), regulation time', kind: 'book', market: 'moneyline', selection: 'BOS', line: null, decimal: 4 + i, readAt: '', url: '' },
      { source: 'kalshi-trade-api', label: 'Kalshi', kind: 'market', market: 'moneyline', selection: 'FLA', line: null, decimal: 1.5 - i * 0.02, readAt: '', url: '' },
    ];
    const res = await w.store.stub.fetch(ODDS_OP, { method: 'POST', body: JSON.stringify({ op: 'record', game, quotes, at }) });
    assert.equal(res.status, 200);
  }
  assert.equal(kept(w), 18);
  const { text, sc } = await call({ game: 'Bruins' }, w);
  assert.ok(!text.includes('```'), 'no picture');
  const clauses = lines(text).filter((l) => MOVED.test(l));
  assert.deepEqual(clauses, [`Unibet, regulation time FLA was ${price(1.7, 'american')} at Dec 15 19:45Z.`]);
  assert.ok(!/\bopen(ed|ing)?\b/i.test(text));
  assert.deepEqual(sc.board.first[quoteKey({ source: 'kambi-offering-api', market: 'moneyline', selection: 'FLA', line: null })], { at: '2026-12-15T19:45:00Z', decimal: 1.7 });

  const asked = await call({ game: 'Bruins', movement: true }, w);
  const firsts = lines(asked.text).filter((l) => l.includes('first seen by Shortstop'));
  assert.ok(firsts.length >= 2, asked.text);
  assert.ok(firsts.every((l) => !MOVED.test(l)));
  assert.ok(!asked.text.includes('```'), 'no market history for the NHL: still no picture');
});

test('the same prices recorded twice write no row', async () => {
  const w = world();
  await call({ game: 'Bruins' }, w);
  assert.equal(kept(w), 5);
  const again = await call({ game: 'Bruins' }, w);
  assert.equal(kept(w), 5);
  assert.ok(!again.text.split('\n').some((l) => MOVED.test(l)), 'no price moved');
});

test('past 20,000 rows written in a day nothing is recorded and the answer is unchanged', async () => {
  const open = world();
  const full = world();
  const day = new Date(NOW).toISOString().slice(0, 10);
  full.store.storage.db.prepare("INSERT INTO meta (k, v) VALUES ('rows', ?) ON CONFLICT (k) DO UPDATE SET v = excluded.v").run(JSON.stringify({ day, n: ROWS_PER_DAY }));
  const a = await call({ game: 'Bruins' }, open);
  const b = await call({ game: 'Bruins' }, full);
  assert.equal(b.text, a.text);
  assert.deepEqual(b.sc.board, a.sc.board);
  assert.equal(kept(open), 5);
  assert.equal(kept(full), 0);
  const moved = await call({ game: 'Bruins', movement: true }, full);
  assert.ok(lines(moved.text).some((l) => /not recorded today/.test(l)));
});

test('a competition or an award is not one game: not-covered, with ask_sports next', async () => {
  for (const [game, question] of [['Super Bowl', 'Super Bowl odds'], ['Stanley Cup odds', 'Stanley Cup odds'], ['NBA MVP', 'NBA MVP odds']]) {
    const { sc, asked } = await call({ game }, world());
    assert.equal(sc.error.code, 'not-covered');
    assert.deepEqual(sc.next, { tool: 'ask_sports', arguments: { question }, why: 'where this is covered' });
    assert.equal(asked.length, 0);
  }
});

test("with no format given: the region of the app's language, else the profile's; GB fractional, DE decimal, US and none American", async () => {
  const unibet = (text: string) => lines(text).find((l) => l.startsWith('Unibet: '));
  const cases: Array<[Surface['hints'], Partial<Prefs>, string]> = [
    [{ locale: 'en-GB' }, {}, 'Unibet: CLE 16/13, NYG 2/3.'],
    [{ locale: 'de-DE' }, {}, 'Unibet: CLE 2.23, NYG 1.66.'],
    [{ locale: 'en-US' }, {}, 'Unibet: CLE +123, NYG -152.'],
    [{}, {}, 'Unibet: CLE +123, NYG -152.'],
    [{}, { locale: 'en-IE' }, 'Unibet: CLE 16/13, NYG 2/3.'],
    [{ locale: 'de-DE' }, { locale: 'en-GB' }, 'Unibet: CLE 2.23, NYG 1.66.'],
    [{ locale: 'de-DE' }, { odds: 'probability' }, 'Unibet: CLE 45%, NYG 60%.'],
    [{ locale: 'en-GB' }, { odds: 'off' }, 'Unibet: CLE 16/13, NYG 2/3.'],
  ];
  for (const [hints, prefs, want] of cases) {
    const { text, sc } = await call({ game: 'Browns' }, world({ now: TUESDAY, hints, prefs }));
    assert.equal(unibet(text), want, JSON.stringify({ hints, prefs }));
    assert.equal(sc.format, want.includes('/') ? 'fractional' : want.includes('%') ? 'probability' : want.includes('.') && !/[+-]\d/.test(want) ? 'decimal' : 'american');
  }
  const asked = await call({ game: 'Browns', odds_format: 'decimal' }, world({ now: TUESDAY, hints: { locale: 'en-GB' }, prefs: { odds: 'fractional' } }));
  assert.equal(unibet(asked.text), 'Unibet: CLE 2.23, NYG 1.66.', "the call's format first");
});

test("the start prints in the call's zone, else the app's, else the profile's, else UTC; 'tonight' is that zone's", async () => {
  const at = Date.parse('2026-12-16T15:00:00Z');
  const first = async (args: Json, opts: WorldOpts) => lines((await call({ game: 'Suns', ...args }, world({ now: at, ...opts }))).text)[0];
  assert.equal(await first({}, {}), 'PHX at DET, tomorrow 12:00 AM UTC. Moneyline; prices only, no picks.');
  assert.equal(await first({}, { prefs: { timezone: 'America/New_York' } }), 'PHX at DET, tonight 7:00 PM EST. Moneyline; prices only, no picks.');
  assert.equal(await first({}, { hints: { timezone: 'America/Los_Angeles' }, prefs: { timezone: 'America/New_York' } }), 'PHX at DET, today 4:00 PM PST. Moneyline; prices only, no picks.');
  assert.equal(await first({ timezone: 'Europe/London' }, { hints: { timezone: 'America/Los_Angeles' } }), 'PHX at DET, tomorrow 12:00 AM GMT. Moneyline; prices only, no picks.');
  const bad = await call({ game: 'Suns', timezone: 'Mars/Olympus' }, world({ now: at }));
  assert.equal(bad.sc.error.code, 'bad-argument');
  assert.equal(bad.asked.length, 0);
});

test('a truncated reply is a missing line naming the source, never a partial parse', async () => {
  const cut: Answer = (req) => (req.sourceId === 'kambi-offering-api'
    ? { ...okReply({ text: file('kambi-college-basketball.reply.txt'), total: 19_808, readAt: '' }, req.url), returned: 12_000, truncated: true, nextOffset: 12_000 }
    : undefined);
  const { text, asked } = await call({ game: 'Bruins' }, world({ answer: cut }));
  assert.deepEqual(hosts(asked), ['kambi-offering-api /offering/v2018/ub/listView/ice_hockey/nhl.json', 'kalshi-trade-api /trade-api/v2/events']);
  assert.match(asked[1].url, /series_ticker=KXNHLGAME&status=open&limit=20/);
  assert.equal(asked[1].pick, PICKS.kalshiGames);
  assert.ok(lines(text).includes('Kalshi, market price: FLA -292, BOS +292.'));
  assert.ok(lines(text).includes('Not read: Unibet, its answer is 19,808 characters, over the 12,000 read.'));
  assert.ok(!text.includes(`${recorded('kambi-nhl').url}`), 'the cut read is not cited');
});

test("a team with no date on a Tuesday finds Sunday's NFL game in the week's list; \"Chiefs\" with no league is the NFL", async () => {
  const browns = await call({ game: 'Browns' }, world({ now: TUESDAY, hints: { timezone: 'America/New_York' } }));
  assert.equal(lines(browns.text)[0], 'CLE at NYG, Sunday 1:00 PM EST. Moneyline; prices only, no picks.');
  assert.deepEqual(hosts(browns.asked), ['kambi-offering-api /offering/v2018/ub/listView/american_football/nfl.json', 'kalshi-trade-api /trade-api/v2/events/KXNFLGAME-26DEC20CLENYG']);
  const chiefs = await call({ game: 'Chiefs' }, world({ now: TUESDAY, hints: { timezone: 'America/Chicago' } }));
  assert.equal(lines(chiefs.text)[0], 'NE at KC, Monday 7:15 PM CST. Moneyline; prices only, no picks.');
  assert.equal(chiefs.sc.board.game.league, 'nfl');
  assert.ok(lines(chiefs.text).includes('Not read: Kalshi, no game at KXNFLGAME-26DEC21NEKC.'));
  const dated = await call({ game: 'Browns', date: '2026-12-27' }, world({ now: TUESDAY, hints: { timezone: 'America/New_York' } }));
  assert.match(lines(dated.text)[0], /^CLE at BAL, /);
  const none = await call({ game: 'Browns', date: '2026-12-22' }, world({ now: TUESDAY }));
  assert.equal(none.sc.error.code, 'no-match');
  assert.deepEqual(none.sc.next, { tool: 'list_games', arguments: { date: '2026-12-22' }, why: 'a call that lists what there is' });
});

test('matching by code, by folded name with a league, and a matchup of two teams', async () => {
  const cfb = await call({ game: 'tulsa', league: 'college-football' }, world({ now: Date.parse('2026-12-15T20:00:00Z') }));
  assert.equal(lines(cfb.text)[0], 'Kennesaw State Owls at Tulsa Golden Hurricane, tonight 10:32 PM UTC. Moneyline; prices only, no picks.');
  assert.equal(cfb.asked[0].pick, PICKS.kambiTight);
  const liv = await call({ game: 'Liverpool' });
  assert.match(lines(liv.text)[0], /^TOT at LIV, /);
  assert.ok(lines(liv.text).includes('Unibet: TOT +275, LIV -110, draw +285.'));
  const pair = await call({ game: 'Phoenix Suns at Detroit Pistons' });
  assert.match(lines(pair.text)[0], /^PHX at DET, /);
});

test("a game key: Part A's slate gives the game; an unknown key or another league's is refused before any read", async () => {
  const slate = { ...SLATE, games: [...SLATE.games, { ...SLATE.games.find((g: Json) => g.key.startsWith('nhl.nhl.')), key: 'nhl.nhl.2026020540', start: '2026-12-16T00:08:00Z',
    away: { ...SLATE.games[0].away, code: 'FLA', name: 'Florida Panthers' }, home: { ...SLATE.games[0].home, code: 'BOS', name: 'Boston Bruins' } }] };
  const { sc, asked } = await call({ game: 'nhl.nhl.2026020540' }, world({ slate }));
  assert.equal(sc.board.game.key, 'nhl.nhl.2026020540');
  assert.equal(asked.length, 2);
  const unknown = await call({ game: 'nhl.nhl.2026029999' }, world({ slate }));
  assert.equal(unknown.sc.error.code, 'no-match');
  assert.equal(unknown.sc.next.tool, 'list_games');
  assert.equal(unknown.asked.length, 0);
  const winter = await call({ game: 'mlb.17.869914' }, world({ slate }));
  assert.equal(winter.sc.error.code, 'not-covered');
  assert.deepEqual(winter.sc.next.arguments, { data: 'odds' });
});

test('two same-day MLB game keys get their own matching prices and distinct histories', async () => {
  const now = Date.parse('2026-07-10T12:00:00Z');
  const games = [{ key: 'mlb.1.850304', start: '2026-07-10T17:00:00Z' }, { key: 'mlb.1.850305', start: '2026-07-10T23:00:00Z' }]
    .map((g) => ({ ...SLATE.games[0], ...g, league: 'MLB', away: { code: 'NYY', name: 'New York Yankees' }, home: { code: 'BOS', name: 'Boston Red Sox' } }));
  const events = games.map((g, i) => ({ event: { homeName: 'Boston Red Sox', awayName: 'New York Yankees', start: g.start },
    betOffers: [{ criterion: { label: 'Moneyline' }, outcomes: [{ type: 'OT_ONE', odds: i ? 2500 : 1500 }, { type: 'OT_TWO', odds: i ? 1500 : 2500 }] }] }));
  const text = JSON.stringify({ events });
  const w = world({ now, slate: { ...SLATE, games }, answer: (req) => req.sourceId === 'kambi-offering-api'
    ? { ...okReply({ text, total: text.length, readAt: new Date(now).toISOString() }, req.url, now), ageS: 0 } : undefined });
  for (const [i, g] of games.entries()) {
    const result = await call({ game: g.key }, w);
    assert.equal(result.sc.board.game.start, g.start);
    assert.equal(result.sc.board.quotes.find((q: OddsQuote) => q.selection === 'BOS').decimal, i ? 2.5 : 1.5);
  }
  const histories = w.store.storage.db.prepare('SELECT DISTINCT game FROM quotes ORDER BY game').all() as Array<{ game: string }>;
  assert.deepEqual(histories.map((g) => g.game), games.map((g) => g.key));
});

test('a keyed game refuses ambiguous source starts and date-only midnight prices', async () => {
  for (const starts of [['2026-07-10T00:00:00Z', '2026-07-10T00:05:00Z'], ['2026-07-10']]) {
    const now = Date.parse('2026-07-09T12:00:00Z');
    const target = { ...SLATE.games[0], key: 'mlb.1.850304', start: '2026-07-10T00:00:00Z', league: 'MLB',
      away: { code: 'NYY', name: 'New York Yankees' }, home: { code: 'BOS', name: 'Boston Red Sox' } };
    const text = JSON.stringify({ events: starts.map((start) => ({ event: { homeName: 'Boston Red Sox', awayName: 'New York Yankees', start },
      betOffers: [{ criterion: { label: 'Moneyline' }, outcomes: [{ type: 'OT_ONE', odds: 1500 }, { type: 'OT_TWO', odds: 2500 }] }] })) });
    const w = world({ now, slate: { ...SLATE, games: [target] }, answer: (req) => req.sourceId === 'kambi-offering-api'
      ? { ...okReply({ text, total: text.length, readAt: new Date(now).toISOString() }, req.url, now), ageS: 0 } : undefined });
    const result = await call({ game: target.key }, w);
    assert.equal(result.sc.error.code, 'source-down', 'no price can be attributed to this exact game');
    assert.equal(kept(w), 0);
  }
});

test('a day-only market is not read for one of two same-club games on the known slate', async () => {
  const base = { ...SLATE.games[0], away: { code: 'FLA', name: 'Florida Panthers' }, home: { code: 'BOS', name: 'Boston Bruins' } };
  const games = [{ ...base, key: 'nhl.nhl.2026020540', start: '2026-12-16T00:08:00Z' },
    { ...base, key: 'nhl.nhl.2026020541', start: '2026-12-16T01:08:00Z' }];
  const { sc, asked } = await call({ game: games[0].key }, world({ slate: { ...SLATE, games } }));
  assert.ok(sc.board.quotes.every((q: OddsQuote) => q.source === 'kambi-offering-api'));
  assert.match(sc.board.missing.find((m: Json) => m.source === 'kalshi-trade-api').why, /day-only market cannot distinguish/);
  assert.equal(asked.length, 1, 'an ambiguous day-only ticker costs no source read');
});

test('a keyed game outside the slate does not inherit day uniqueness from a different same-day game', async () => {
  const base = { ...SLATE.games[0], away: { code: 'FLA', name: 'Florida Panthers' }, home: { code: 'BOS', name: 'Boston Bruins' } };
  const game = { ...base, key: 'nhl.nhl.2026020540', start: '2026-12-16T00:08:00Z' };
  const other = { ...base, key: 'nhl.nhl.2026020541', start: '2026-12-16T01:08:00Z' };
  const { sc, asked } = await call({ game: game.key }, world({ slate: { ...SLATE, games: [other] }, game }));
  assert.ok(sc.board.quotes.every((q: OddsQuote) => q.source === 'kambi-offering-api'));
  assert.match(sc.board.missing.find((m: Json) => m.source === 'kalshi-trade-api').why, /day-only market cannot distinguish/);
  assert.equal(asked.length, 1);
});

test('refusals: a league not read, no team, two leagues, a spread', async () => {
  const cbb = await call({ game: 'Duke', league: 'college-basketball' });
  assert.equal(cbb.sc.error.code, 'not-covered');
  assert.deepEqual(cbb.sc.next, { tool: 'find_sports_sources', arguments: { data: 'odds', sport: 'basketball' }, why: 'where this is covered' });
  const none = await call({ game: 'Zzyzx' });
  assert.equal(none.sc.error.code, 'no-match');
  assert.equal(none.sc.next.tool, 'list_games');
  const two = await call({ game: 'Rangers' });
  assert.equal(two.sc.error.code, 'bad-argument');
  assert.deepEqual(two.sc.next.arguments, { game: 'Rangers', league: 'nhl' });
  const spread = await call({ game: 'Chiefs', market: 'spread' });
  assert.equal(spread.sc.error.code, 'not-covered');
  assert.deepEqual(spread.sc.next.arguments, { game: 'Chiefs', market: 'moneyline' });
  for (const r of [cbb, none, two, spread]) assert.equal(r.asked.length, 0);
});

test('every source failing is source-down with each reason; the Reader busy is busy with retry_after_s', async () => {
  const down: Answer = (req) => ({ ok: false, code: 'source-down', reason: `${new URL(req.url).host} answered 503` });
  const d = await call({ game: 'Bruins' }, world({ answer: down }));
  assert.equal(d.sc.error.code, 'source-down');
  assert.match(d.text, /Unibet, eu-offering-api\.kambicdn\.com answered 503; Kalshi, external-api\.kalshi\.com answered 503/);
  const busy: Answer = () => ({ ok: false, code: 'busy', reason: 'reads are paced', retryAfterS: 12 });
  const b = await call({ game: 'Bruins' }, world({ answer: busy }));
  assert.equal(b.sc.error.code, 'busy');
  assert.equal(b.sc.error.retry_after_s, 12);
  assert.equal(b.sc.next.after_s, 12);
});

test('odds: off in the profile, or no profile and no store at all (inside ask_sports), still answers', async () => {
  const off = await call({ game: 'Bruins' }, world({ prefs: { odds: 'off' } }));
  assert.ok(lines(off.text).includes('Kalshi, market price: FLA -292, BOS +292.'));
  const bare = await call({ game: 'Bruins', movement: true }, world({ bare: true }));
  assert.ok(lines(bare.text).includes('Kalshi, market price: FLA -292, BOS +292.'));
  assert.ok(lines(bare.text).some((l) => l.startsWith('No earlier price kept')));
});
