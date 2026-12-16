// The prices in one read, as the Reader returns it (picked, cleaned, cut at 12,000 characters, then JSON.parse'd).
// Written against WP23's recordings in worker/test/fixtures/odds/ only: a shape they do not show is not guessed, and
// anything that does not fit is skipped, so a source that changes its JSON gives no price rather than a wrong one
// (Part D 44). Each quote comes back with readAt and url empty: the caller stamps the read's own.
//
// Kambi (Unibet's book): a league list, one bet offer an event, its main market; odds are decimal times 1000;
//   OT_ONE is the home side, OT_TWO the away side, OT_CROSS the draw. The NHL's is three-way regulation time.
// Kalshi: an event (or a games list of events), one market a side, priced in dollars; the price is the midpoint
//   of bid and ask when both stand, else the last trade. Sides are Kalshi's own codes, turned to the league's.
// Polymarket: a market (or an event holding one), outcomes and outcomePrices as JSON strings in one order; the
//   price is outcomePrices. clobTokenIds names each outcome's token, which its price history takes.

import type { MarketKind, OddsQuote } from '../mcp/contracts.ts';
import { fold } from '../registry.ts';
import { TEAMS, teamsNamed } from '../teams.ts';
import type { Team } from '../teams.ts';
import { fromProbability, priced } from './convert.ts';
import { KALSHI, KAMBI, POLYMARKET, leagueCode } from './where.ts';

/** One game a read names, with its prices. Codes when the team vocabulary knows the club, else its name. */
export interface OddsGame {
  away: string;
  home: string;
  start: string;                                      // ISO UTC, or YYYY-MM-DD where the source gives only the day
  quotes: OddsQuote[];
  awayName?: string;
  homeName?: string;
  /** Polymarket: each selection's outcome token, for its price history. */
  tokens?: Record<string, string>;
  /** Kalshi: the event ticker. Polymarket: the slug. */
  id?: string;
}

const isObject = (v: unknown): v is Record<string, unknown> => typeof v === 'object' && v !== null && !Array.isArray(v);
const list = (v: unknown): unknown[] => (Array.isArray(v) ? v : []);
const text = (v: unknown, max = 80): string => (typeof v === 'string' ? v.replace(/[\p{C}]/gu, '').trim().slice(0, max) : '');
const num = (v: unknown): number => (typeof v === 'number' ? v : typeof v === 'string' && v.trim() !== '' ? Number(v) : NaN);
/** A JSON string holding a list, as Polymarket writes outcomes: '["Suns", "Pistons"]'. */
function stringList(v: unknown): string[] {
  if (Array.isArray(v)) return v.map((x) => String(x));
  if (typeof v !== 'string' || v.length > 4000) return [];
  try {
    const parsed: unknown = JSON.parse(v);
    return Array.isArray(parsed) ? parsed.map((x) => String(x)) : [];
  } catch {
    return [];
  }
}

const LEAGUE_OF: Readonly<Record<string, Team['league']>> = Object.freeze({
  nhl: 'nhl', mlb: 'mlb', nfl: 'nfl', nba: 'nba', wnba: 'wnba', mls: 'mls', 'premier-league': 'premier-league',
});

/**
 * The club a name means, in one league when one is given: 'Boston Bruins', 'LA Clippers', 'Suns'. When a name names
 * several ('Liverpool' is also Everton's city), the one whose own name, nickname or other name it is.
 */
export function teamOf(name: string, league?: string): Team | null {
  const within = league ? LEAGUE_OF[league] : undefined;
  if (league && !within) return null;
  const found = teamsNamed(name).filter((t) => !within || t.league === within);
  if (found.length === 1) return found[0];
  const f = fold(name);
  return found.find((t) => fold(t.name) === f || fold(t.nickname) === f || t.alt.some((a) => fold(a) === f)) ?? null;
}

/** A team by its league code. */
export function teamByCode(code: string, league: string): Team | null {
  const within = LEAGUE_OF[league];
  return within ? (TEAMS.find((t) => t.league === within && t.code === code) ?? null) : null;
}

const quote = (source: string, label: string, kind: OddsQuote['kind'], market: MarketKind, selection: string, decimal: number): OddsQuote =>
  ({ source, label, kind, market, selection, line: null, decimal: Math.round(decimal * 10_000) / 10_000, readAt: '', url: '' });

// ---- Kambi ----

const TWO_WAY = /^moneyline\b/i;
const REGULATION = /regular time|regulation/i;
const THREE_WAY = /^(full time|match odds)\b/i;

/**
 * Every event in a Kambi league list with the prices of its main market when that market is the one asked:
 * a moneyline (two-way, overtime included) or a three-way result (draw included), which is soccer's moneyline and,
 * for the NHL, regulation time only (labelled so). Futures (an outright such as World Series 2027) are not games
 * and are left out. The list carries no spread or total: for those, the games come back with no quotes.
 */
export function extractKambi(json: unknown, market: MarketKind, league?: string): OddsGame[] {
  const out: OddsGame[] = [];
  for (const item of list(isObject(json) ? json.events : undefined)) {
    if (!isObject(item) || !isObject(item.event)) continue;
    const homeName = text(item.event.homeName);
    const awayName = text(item.event.awayName);
    const start = text(item.event.start, 40);
    if (!homeName || !awayName || !Number.isFinite(Date.parse(start))) continue;
    const homeTeam = league ? teamOf(homeName, league) : null;
    const awayTeam = league ? teamOf(awayName, league) : null;
    const home = homeTeam?.code ?? homeName;
    const away = awayTeam?.code ?? awayName;
    const game: OddsGame = { away, home, start: /^\d{4}-\d{2}-\d{2}$/.test(start) ? start : new Date(Date.parse(start)).toISOString().replace('.000Z', 'Z'), quotes: [], awayName, homeName };
    out.push(game);
    if (market !== 'moneyline') continue;
    const offer = list(item.betOffers).find(isObject);
    if (!offer) continue;
    const label = isObject(offer.criterion) ? text(offer.criterion.label) : '';
    const outcomes = list(offer.outcomes).filter(isObject);
    const types = new Set(outcomes.map((o) => o.type));
    const threeWay = types.has('OT_CROSS');
    // A labelled offer must be a result market; the college list was recorded without labels (two-way, OT_ONE and OT_TWO).
    if (label && !(TWO_WAY.test(label) || THREE_WAY.test(label))) continue;
    if (!types.has('OT_ONE') || !types.has('OT_TWO') || outcomes.some((o) => !['OT_ONE', 'OT_TWO', 'OT_CROSS'].includes(String(o.type)))) continue;
    const name = threeWay && REGULATION.test(label) ? 'Unibet (Kambi), regulation time' : 'Unibet (Kambi)';
    const sides = outcomes.map((o) => ({ sel: o.type === 'OT_ONE' ? home : o.type === 'OT_TWO' ? away : 'draw', decimal: num(o.odds) / 1000 }));
    if (!sides.every((s) => priced(s.decimal))) continue;
    // Away, home, then the draw: the order every answer prints.
    const order = (sel: string) => (sel === away ? 0 : sel === home ? 1 : 2);
    game.quotes = sides.sort((a, b) => order(a.sel) - order(b.sel)).map((s) => quote(KAMBI, name, 'book', 'moneyline', s.sel, s.decimal));
  }
  return out;
}

// ---- Kalshi ----

/** A market's price, 0 to 1: the midpoint when a bid and an ask both stand, else the last trade. NaN when neither. */
function kalshiPrice(m: Record<string, unknown>): number {
  const bid = num(m.yes_bid_dollars);
  const ask = num(m.yes_ask_dollars);
  if (bid > 0 && ask < 1 && bid <= ask) return (bid + ask) / 2;
  const last = num(m.last_price_dollars);
  return last > 0 && last < 1 ? last : NaN;
}

const KALSHI_DAY = /^[A-Z0-9]+-(\d{2})([A-Z]{3})(\d{2})/;
const MONTHS = ['JAN', 'FEB', 'MAR', 'APR', 'MAY', 'JUN', 'JUL', 'AUG', 'SEP', 'OCT', 'NOV', 'DEC'];

function kalshiGame(event: Record<string, unknown>, markets: unknown[], league?: string): OddsGame | null {
  const ticker = text(event.event_ticker, 60);
  const sides = /^([A-Z]{2,4}) vs ([A-Z]{2,4})\b/.exec(text(event.sub_title));
  const day = KALSHI_DAY.exec(ticker);
  if (!ticker || !sides || !day || !MONTHS.includes(day[2])) return null;
  const code = (c: string) => (league ? leagueCode('kalshi', league, c) : c);
  const away = code(sides[1]);
  const home = code(sides[2]);
  const game: OddsGame = { away, home, start: `20${day[1]}-${String(MONTHS.indexOf(day[2]) + 1).padStart(2, '0')}-${day[3]}`, quotes: [], id: ticker };
  const quotes: OddsQuote[] = [];
  for (const m of markets) {
    if (!isObject(m)) continue;
    if (typeof m.status === 'string' && !['active', 'open'].includes(m.status)) continue;
    const mt = text(m.ticker, 80);
    if (!mt.startsWith(`${ticker}-`)) continue;
    const side = code(mt.slice(ticker.length + 1));
    if (side !== away && side !== home) continue;
    const decimal = fromProbability(kalshiPrice(m));
    if (priced(decimal)) quotes.push(quote(KALSHI, 'Kalshi', 'market', 'moneyline', side, decimal));
  }
  if (quotes.length === 2 && quotes[0].selection !== quotes[1].selection) {
    game.quotes = quotes.sort((a, b) => (a.selection === away ? 0 : 1) - (b.selection === away ? 0 : 1));
  }
  return game;
}

/**
 * The game in a Kalshi event read (event and markets), or every game in a games read (events with markets), each
 * with its two sides' prices. The day comes from the ticker (the US game day); Kalshi's own start is not read.
 */
export function extractKalshi(json: unknown, league?: string): OddsGame[] {
  if (!isObject(json)) return [];
  if (isObject(json.event)) {
    const one = kalshiGame(json.event, list(json.markets), league);
    return one ? [one] : [];
  }
  return list(json.events).filter(isObject).flatMap((e) => {
    const one = kalshiGame(e, list(e.markets), league);
    return one ? [one] : [];
  });
}

// ---- Polymarket ----

const SLUG = /^([a-z0-9]{2,10})-([a-z]{2,4})-([a-z]{2,4})-(\d{4}-\d{2}-\d{2})$/;

/** '2026-12-17 00:00:00+00' or an ISO time, as ISO UTC; '' when it is neither. */
function isoOf(v: unknown): string {
  const t = text(v, 40).replace(' ', 'T').replace(/\+00(?::?00)?$/, 'Z');
  const at = Date.parse(t);
  return Number.isFinite(at) ? new Date(at).toISOString().replace('.000Z', 'Z') : '';
}

/**
 * The moneyline in a Polymarket market read, or in an event read (its market whose type is moneyline), with each
 * side's price and outcome token. A closed or settled market (a price of 0 or 1) gives the game with no quotes.
 */
export function extractPolymarket(json: unknown, league?: string): OddsGame[] {
  if (!isObject(json)) return [];
  const market = typeof json.sportsMarketType === 'string'
    ? json
    : list(json.markets).filter(isObject).find((m) => m.sportsMarketType === 'moneyline' && (m.slug === json.slug || !json.slug));
  if (!market || market.sportsMarketType !== 'moneyline') return [];
  const slug = text(market.slug ?? json.slug, 80);
  const m = SLUG.exec(slug);
  if (!m) return [];
  const code = (c: string) => (league ? leagueCode('polymarket', league, c) : c.toUpperCase());
  const away = code(m[2]);
  const home = code(m[3]);
  const start = isoOf(market.gameStartTime) || isoOf(json.startTime) || m[4];
  const game: OddsGame = { away, home, start, quotes: [], id: slug };
  if (market.closed === true || json.closed === true) return [game];
  const names = stringList(market.outcomes);
  const prices = stringList(market.outcomePrices).map(Number);
  const tokens = stringList(market.clobTokenIds);
  if (names.length !== 2 || prices.length !== 2) return [game];
  // The outcome's own name decides its side when the vocabulary knows it; else the slug's order (away first).
  const sideOf = (name: string, i: number): string => {
    const team = league ? teamOf(name, league) : null;
    if (team && (team.code === away || team.code === home)) return team.code;
    return i === 0 ? away : home;
  };
  const sels = names.map(sideOf);
  if (sels[0] === sels[1]) return [game];
  const quotes = sels.map((sel, i) => quote(POLYMARKET, 'Polymarket', 'market', 'moneyline', sel, fromProbability(prices[i])));
  if (!quotes.every((q) => priced(q.decimal))) return [game];
  game.quotes = quotes.sort((a, b) => (a.selection === away ? 0 : 1) - (b.selection === away ? 0 : 1));
  if (tokens.length === 2 && tokens.every((t) => /^\d{1,90}$/.test(t))) game.tokens = { [sels[0]]: tokens[0], [sels[1]]: tokens[1] };
  return [game];
}

// ---- price history ----

/**
 * A market's price history as decimal odds, oldest first: Polymarket's data API ({ data: [{ timestamp, price }] }),
 * its US gateway ({ history: [{ timestamp, longPrice }] }) or its order book's ({ history: [{ t, p }] }).
 * Timestamps are seconds. A point that is not a price (0, 1, missing) is left out.
 */
export function extractHistory(json: unknown): Array<{ at: number; decimal: number }> {
  if (!isObject(json)) return [];
  const points = list(json.data).length ? list(json.data) : list(json.history);
  const out: Array<{ at: number; decimal: number }> = [];
  for (const p of points) {
    if (!isObject(p)) continue;
    const t = num(p.timestamp ?? p.t);
    const price = num(p.price ?? p.longPrice ?? p.p);
    const decimal = fromProbability(price);
    if (!Number.isFinite(t) || t <= 0 || !priced(decimal)) continue;
    out.push({ at: Math.round(t * 1000), decimal: Math.round(decimal * 10_000) / 10_000 });
  }
  return out.sort((a, b) => a.at - b.at);
}
