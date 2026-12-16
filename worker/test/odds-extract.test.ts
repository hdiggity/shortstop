// get_odds' extractors and addresses against WP23's recordings (worker/test/fixtures/odds/): each reply is the text
// the Reader returned, parsed as get_odds parses it. Also: where.ts lists only cells whose recording answered within
// the Reader's 12,000 characters, its picks are the recorded ones, tickers and slugs are built in the recorded forms,
// and no file under worker/src/odds/ calls fetch itself.

import assert from 'node:assert/strict';
import { readFileSync, readdirSync } from 'node:fs';
import { test } from 'node:test';
import { extractHistory, extractKalshi, extractKambi, extractPolymarket, teamOf } from '../src/odds/extract.ts';
import { MAX_CHARS, MAX_PICK } from '../src/odds/read.ts';
import { PICKS, WHERE, kalshiTicker, kambiPick, leagueCode, marketCode, polymarketSlug, usDay } from '../src/odds/where.ts';

const DIR = new URL('./fixtures/odds/', import.meta.url);
type Note = { source: string; endpoint: string; params: Record<string, string>; pick: string; status: string; total?: number; truncated?: boolean; league: string | null; cell: string; url: string };
const note = (name: string) => JSON.parse(readFileSync(new URL(`${name}.note.json`, DIR), 'utf8')) as Note;
const reply = (name: string): unknown => JSON.parse(readFileSync(new URL(`${name}.reply.txt`, DIR), 'utf8'));
const NOTES = readdirSync(DIR).filter((f) => f.endsWith('.note.json')).map((f) => ({ name: f.replace('.note.json', ''), ...note(f.replace('.note.json', '')) }));
const prices = (quotes: Array<{ selection: string; decimal: number }>) => Object.fromEntries(quotes.map((q) => [q.selection, Math.round(q.decimal * 1000) / 1000]));

test("Kambi's NHL list: fifteen games by code, the three-way regulation-time offer, odds over 1,000", () => {
  const games = extractKambi(reply('kambi-nhl'), 'moneyline', 'nhl');
  assert.equal(games.length, 15);
  const bos = games.find((g) => g.home === 'BOS');
  assert.ok(bos);
  assert.equal(bos.away, 'FLA');
  assert.equal(bos.start, '2026-12-16T00:08:00Z');
  assert.deepEqual(prices(bos.quotes), { FLA: 1.54, BOS: 8, draw: 3.55 });
  assert.deepEqual(bos.quotes.map((q) => q.selection), ['FLA', 'BOS', 'draw'], 'away, home, then the draw');
  for (const q of bos.quotes) {
    assert.equal(q.label, 'Unibet (Kambi), regulation time');
    assert.equal(q.kind, 'book');
    assert.equal(q.market, 'moneyline');
    assert.equal(q.line, null);
  }
  assert.deepEqual(prices(games.find((g) => g.home === 'NJD')!.quotes), { NYR: 36, NJD: 1.06, draw: 12 });
  const none = games.find((g) => g.away === 'CAR' && g.home === 'CBJ');
  assert.ok(none && none.quotes.length === 0, 'a game with no offer is listed with no price');
});

test("Kambi's two-way lists (NFL, NBA, college football by name) and three-way soccer; MLB's futures are skipped", () => {
  const nfl = extractKambi(reply('kambi-nfl'), 'moneyline', 'nfl');
  assert.equal(nfl.length, 32);
  const cle = nfl.find((g) => g.away === 'CLE' && g.home === 'NYG');
  assert.ok(cle);
  assert.equal(cle.start, '2026-12-20T18:00:00Z');
  assert.equal(cle.quotes[0].label, 'Unibet (Kambi)');
  assert.deepEqual(cle.quotes.map((q) => q.selection), ['CLE', 'NYG']);

  const nba = extractKambi(reply('kambi-nba'), 'moneyline', 'nba');
  assert.equal(nba.length, 8);
  assert.ok(nba.some((g) => g.away === 'PHX' && g.home === 'DET' && g.quotes.length === 2));

  const cfb = extractKambi(reply('kambi-college-football'), 'moneyline', 'college-football');
  assert.equal(cfb.length, 40);
  assert.equal(cfb[0].awayName, 'Kennesaw State Owls');
  assert.deepEqual(prices(cfb[0].quotes), { 'Kennesaw State Owls': 1.43, 'Tulsa Golden Hurricane': 2.7 });

  const mls = extractKambi(reply('kambi-mls'), 'moneyline', 'mls');
  assert.equal(mls.length, 1);
  assert.deepEqual(prices(mls[0].quotes), { NE: 5.4, VAN: 1.55, draw: 4.2 });
  assert.equal(mls[0].quotes[0].label, 'Unibet (Kambi)');

  const epl = extractKambi(reply('kambi-premier-league'), 'moneyline', 'premier-league');
  assert.equal(epl.length, 20);
  assert.ok(epl.some((g) => g.away === 'TOT' && g.home === 'LIV'), 'Liverpool is Liverpool, not Everton');
  assert.equal(teamOf('Liverpool', 'premier-league')?.code, 'LIV');

  assert.deepEqual(extractKambi(reply('kambi-mlb'), 'moneyline', 'mlb'), [], 'a futures offer is not a game');
});

test("Kambi's list carries no spread or total: those games come back with no price", () => {
  for (const market of ['spread', 'total'] as const) {
    const games = extractKambi(reply('kambi-nfl'), market, 'nfl');
    assert.equal(games.length, 32);
    assert.ok(games.every((g) => g.quotes.length === 0));
  }
});

test("Kalshi: the event read and the games list, each side's price the midpoint of bid and ask", () => {
  const nba = extractKalshi(reply('kalshi-nba-event'), 'nba');
  assert.equal(nba.length, 1);
  assert.equal(nba[0].id, 'KXNBAGAME-26DEC16PHXDET');
  assert.equal(nba[0].away, 'PHX');
  assert.equal(nba[0].home, 'DET');
  assert.equal(nba[0].start, '2026-12-16');
  assert.deepEqual(prices(nba[0].quotes), { PHX: 2.74, DET: 1.575 }, '0.365 and 0.635');
  for (const q of nba[0].quotes) {
    assert.equal(q.label, 'Kalshi');
    assert.equal(q.kind, 'market');
  }
  const nfl = extractKalshi(reply('kalshi-nfl-event'), 'nfl');
  assert.equal(nfl[0].id, 'KXNFLGAME-26DEC20CLENYG');
  assert.deepEqual(nfl[0].quotes.map((q) => q.selection).sort(), ['CLE', 'NYG']);
  const nhl = extractKalshi(reply('kalshi-nhl-games'), 'nhl');
  assert.deepEqual(nhl.map((g) => g.id), ['KXNHLGAME-26DEC15CARCBJ', 'KXNHLGAME-26DEC15CGYBUF', 'KXNHLGAME-26DEC15FLABOS']);
  assert.deepEqual(prices(nhl[2].quotes), { FLA: 1.342, BOS: 3.922 }, '0.745 and 0.255');
  assert.equal(extractKalshi(reply('kalshi-nba-games'), 'nba').length, 3);
  assert.equal(extractKalshi(reply('kalshi-nfl-games'), 'nfl').length, 3);
});

test("Polymarket: the moneyline market by slug, its token ids, and a closed event's settled market given no price", () => {
  const nba = extractPolymarket(reply('polymarket-nba-market'), 'nba');
  assert.equal(nba.length, 1);
  assert.equal(nba[0].id, 'nba-phx-det-2026-12-16');
  assert.equal(nba[0].away, 'PHX');
  assert.equal(nba[0].home, 'DET');
  assert.equal(nba[0].start, '2026-12-17T00:00:00Z');
  assert.deepEqual(prices(nba[0].quotes), { PHX: 2.74, DET: 1.575 });
  assert.equal(nba[0].quotes[0].label, 'Polymarket');
  assert.equal(nba[0].tokens?.PHX, '1810903288471405249553822791442706410656782072627126402645764645527645190532');
  assert.match(nba[0].tokens?.DET ?? '', /^7194115307/);
  const mlb = extractPolymarket(reply('polymarket-mlb-event'), 'mlb');
  assert.equal(mlb.length, 1);
  assert.equal(mlb[0].away, 'BOS');
  assert.equal(mlb[0].home, 'NYM');
  assert.deepEqual(mlb[0].quotes, [], 'a settled market (prices 1 and 0) is no price');
});

test('price history: points as recorded (data[] in seconds), oldest first, each as decimal odds', () => {
  // The 1d recording was cut at 12,000 characters; its whole points stand in for the 1h reply, which was not recorded.
  const cut = readFileSync(new URL('polymarket-price-history.reply.txt', DIR), 'utf8');
  const points = [...cut.matchAll(/\{"timestamp":(\d+),"price":([\d.]+)\}/g)].map((m) => ({ timestamp: Number(m[1]), price: Number(m[2]) }));
  assert.ok(points.length > 60);
  const hour = points.slice(-60);
  const out = extractHistory({ data: [...hour].reverse() });
  assert.equal(out.length, 60);
  assert.equal(out[0].at, hour[0].timestamp * 1000);
  assert.ok(out.every((p, i) => i === 0 || p.at > out[i - 1].at));
  assert.equal(Math.round(out[0].decimal * 1000) / 1000, Math.round((1 / hour[0].price) * 1000) / 1000);
  assert.deepEqual(extractHistory({ history: [{ timestamp: 1797318000, longPrice: 0.5 }] }), [{ at: 1797318000000, decimal: 2 }]);
  assert.deepEqual(extractHistory({ history: [{ t: 1797318000, p: 0.25 }] }), [{ at: 1797318000000, decimal: 4 }]);
});

test('every extractor gives nothing, never a throw, for anything that is not its shape', () => {
  for (const junk of [null, undefined, 0, 'text', [], {}, { events: 'x' }, { event: null, markets: [{}] }, { data: [{ timestamp: 'x', price: 2 }] }]) {
    assert.deepEqual(extractKambi(junk, 'moneyline', 'nhl'), []);
    assert.deepEqual(extractKalshi(junk, 'nhl'), []);
    assert.deepEqual(extractPolymarket(junk, 'nba'), []);
    assert.deepEqual(extractHistory(junk), []);
  }
});

test('Kalshi tickers and Polymarket slugs are built in the recorded forms, with each market\'s own codes', () => {
  assert.equal(kalshiTicker('KXNHLGAME', '2026-12-16T00:00:00Z', 'BOS', 'TOR'), 'KXNHLGAME-26DEC15BOSTOR', 'a 7 PM Eastern start is the day before in UTC');
  assert.equal(polymarketSlug('nhl', 'BOS', 'TOR', '2026-12-15'), 'nhl-bos-tor-2026-12-15');
  assert.equal(kalshiTicker('KXNBAGAME', '2026-12-17T00:00:00Z', 'PHX', 'DET'), note('kalshi-nba-event').params.eventTicker);
  assert.equal(kalshiTicker('KXNFLGAME', '2026-12-20T18:00:00Z', 'CLE', 'NYG'), note('kalshi-nfl-event').params.eventTicker);
  assert.equal(kalshiTicker('KXNHLGAME', '2026-12-16T00:08:00Z', 'FLA', 'BOS'), 'KXNHLGAME-26DEC15FLABOS');
  assert.equal(polymarketSlug('nba', 'PHX', 'DET', usDay('2026-12-17T00:00:00Z')), note('polymarket-nba-market').params.slug);
  // The NHL event read answered 404 only because it was built with the league's NJD; Kalshi writes NJ.
  assert.equal(note('kalshi-nhl-event').params.eventTicker, 'KXNHLGAME-26DEC15NYRNJD');
  assert.equal(kalshiTicker('KXNHLGAME', '2026-12-16T00:08:00Z', marketCode('kalshi', 'nhl', 'NYR'), marketCode('kalshi', 'nhl', 'NJD')), 'KXNHLGAME-26DEC15NYRNJ');
  assert.equal(marketCode('kalshi', 'nfl', 'JAX'), 'JAC');
  assert.equal(marketCode('kalshi', 'nba', 'PHX'), 'PHX');
  assert.equal(leagueCode('kalshi', 'nhl', 'tb'), 'TBL');
  assert.equal(marketCode('polymarket', 'nhl', 'NJD'), 'NJ');
  for (const bad of [['KXNHLGAME', 'soon', 'BOS', 'TOR'], ['KX NHL', '2026-12-15', 'BOS', 'TOR'], ['KXNHLGAME', '2026-12-15', 'B/S', 'TOR']] as const) {
    assert.equal(kalshiTicker(bad[0], bad[1], bad[2], bad[3]), '');
  }
  assert.equal(polymarketSlug('nhl', 'BOS', 'TOR', 'tomorrow'), '');
  assert.equal(polymarketSlug('n/a', 'BOS', 'TOR', '2026-12-15'), '');
});

test('where.ts lists only cells whose recording answered within 12,000 characters; the failed cells stay out', () => {
  const ok = (cell: string, league: string) => NOTES.filter((n) => n.cell === cell && n.league === league && n.status === 'ok' && !n.truncated && (n.total ?? 0) <= MAX_CHARS);
  for (const [league, where] of Object.entries(WHERE)) {
    const kambi = ok('kambi', league);
    assert.ok(kambi.length, `${league}: Kambi recorded`);
    assert.equal(kambi[0].endpoint, where.kambi.endpoint);
    assert.deepEqual(kambi[0].params, where.kambi.params);
    assert.equal(kambi[0].pick, kambiPick(league), `${league}: the recorded pick`);
    if (where.kalshi) assert.ok(ok('kalshi', league).length, `${league}: Kalshi recorded`);
    if (where.polymarket) assert.ok(ok('polymarket', league).some((n) => n.params.slug?.startsWith(`${where.polymarket}-`)), `${league}: Polymarket recorded`);
  }
  // Kambi's college basketball list was 19,808 characters picked and held no prices: the league is not read.
  assert.equal(note('kambi-college-basketball').status, 'failed');
  assert.equal(WHERE['college-basketball'], undefined);
  for (const league of ['nhl', 'nfl', 'premier-league', 'mls']) {
    assert.ok(!ok('polymarket', league).length);
    assert.equal(WHERE[league].polymarket, null, `${league}: Polymarket failed when recorded`);
  }
  assert.equal(WHERE.mlb.kalshi, null, 'Kalshi MLB failed when recorded');
});

test('every pick is at most 240 characters and is the one recorded', () => {
  for (const [name, pick] of Object.entries(PICKS)) assert.ok(pick.length <= MAX_PICK, `${name} is ${pick.length}`);
  assert.equal(PICKS.kambiTight, note('kambi-college-football').pick);
  assert.equal(PICKS.kalshiEvent, note('kalshi-nba-event').pick);
  assert.equal(PICKS.kalshiGames, note('kalshi-nhl-games').pick);
  assert.equal(PICKS.polymarketMarket, note('polymarket-nba-market').pick);
  assert.equal(PICKS.history, note('polymarket-price-history').pick);
});

test('no file under worker/src/odds/ calls fetch itself: every read goes through the Reader binding', () => {
  const dir = new URL('../src/odds/', import.meta.url);
  const files = readdirSync(dir).filter((f) => f.endsWith('.ts'));
  assert.ok(files.length >= 5);
  for (const file of files) {
    const code = readFileSync(new URL(file, dir), 'utf8').replace(/\/\*[\s\S]*?\*\//g, '').replace(/\/\/[^\n]*/g, '');
    for (const m of code.matchAll(/(?<![.\w$])fetch\s*\(/g)) {
      const before = code.slice(Math.max(0, m.index - 6), m.index);
      assert.equal(before, 'async ', `${file}: a bare fetch( at ${m.index}; only the Durable Object's own fetch method is allowed`);
    }
    assert.ok(!/globalThis\s*\.\s*fetch|self\s*\.\s*fetch|\bXMLHttpRequest\b|\bWebSocket\b|connect\s*\(/.test(code), `${file}: reaches the network another way`);
  }
});
