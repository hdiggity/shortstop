// Where each league's prices are read, as WP23 recorded them on 2026-12-16 (worker/test/fixtures/odds/), and how a
// market's own address for one game is built: a Kalshi event ticker and a Polymarket slug.
//
// A cell (a source for a league) is listed only when one of its recordings answered within the Reader's 12,000
// characters (Part D 26, 40):
// - Kambi's league list for every league but college basketball, whose list held no prices and was 19,808
//   characters picked. The list carries one bet offer an event, the book's main market: a two-way moneyline with
//   overtime (NFL, NBA, college football), three-way regulation time (NHL) or three-way full time (soccer).
//   Kambi's event read (spread and total) was not recorded, so it is not used.
// - Kalshi for the NHL, NBA and NFL. Its NHL event read answered 404 only because it was built with the league's
//   NJD; the NHL games list shows the same ticker form with Kalshi's own codes. Its MLB read is unconfirmed
//   (offseason), so MLB has none.
// - Polymarket for the NBA and MLB, read as the moneyline market by the game's slug (the NBA market was recorded; the
//   MLB event was, and its moneyline market carries the event's own slug). Its NHL, NFL, Premier League and MLS reads
//   failed (404 with the league's code, or over 12,000 characters), so those leagues have none. Polymarket search and
//   events by tag are never read: both run far past 12,000.
// - Price history: Polymarket's data API by a market's token id, at interval 1h (about 60 points; 1d and 1w were
//   recorded at 54,874 and 77,497 characters, over the ceiling). There is no Kalshi history endpoint.

import type { OddsFormat } from '../mcp/contracts.ts';

export interface Where {
  /** Part A's key prefix for the league's games, when the live engine follows it. */
  prefix: string | null;
  kambi: { endpoint: 'league-odds' | 'competition-odds'; params: Record<string, string> };
  /** Kalshi's game-winner series, read by built ticker. */
  kalshi: string | null;
  /** Polymarket's league tag, read by built slug. */
  polymarket: string | null;
}

const frozen = <T>(value: T): T => {
  if (value && typeof value === 'object') Object.values(value).forEach(frozen);
  return Object.freeze(value);
};

export const WHERE: Record<string, Where> = frozen({
  nhl: { prefix: 'nhl.nhl', kambi: { endpoint: 'league-odds', params: { sport: 'ice_hockey', league: 'nhl' } }, kalshi: 'KXNHLGAME', polymarket: null },
  mlb: { prefix: 'mlb.1', kambi: { endpoint: 'league-odds', params: { sport: 'baseball', league: 'mlb' } }, kalshi: null, polymarket: 'mlb' },
  nfl: { prefix: null, kambi: { endpoint: 'league-odds', params: { sport: 'american_football', league: 'nfl' } }, kalshi: 'KXNFLGAME', polymarket: null },
  nba: { prefix: null, kambi: { endpoint: 'league-odds', params: { sport: 'basketball', league: 'nba' } }, kalshi: 'KXNBAGAME', polymarket: 'nba' },
  'college-football': { prefix: null, kambi: { endpoint: 'league-odds', params: { sport: 'american_football', league: 'ncaaf' } }, kalshi: null, polymarket: null },
  'premier-league': { prefix: null, kambi: { endpoint: 'competition-odds', params: { sport: 'football', region: 'england', competition: 'premier_league' } }, kalshi: null, polymarket: null },
  mls: { prefix: null, kambi: { endpoint: 'competition-odds', params: { sport: 'football', region: 'usa', competition: 'mls' } }, kalshi: null, polymarket: null },
} satisfies Record<string, Where>);

/** The leagues get_odds names, and the ones it reads none for (their cells failed when recorded). */
export const LEAGUES = Object.freeze(['nhl', 'mlb', 'nfl', 'nba', 'college-football', 'college-basketball', 'premier-league', 'mls'] as const);
export type OddsLeague = (typeof LEAGUES)[number];
export const LEAGUE_NAMES: Readonly<Record<string, string>> = frozen({
  nhl: 'NHL', mlb: 'MLB', nfl: 'NFL', nba: 'NBA', 'college-football': 'college football',
  'college-basketball': 'college basketball', 'premier-league': 'Premier League', mls: 'MLS',
});
/** The registry's sport for each league, for a find_sports_sources step. */
export const LEAGUE_SPORT: Readonly<Record<string, string>> = frozen({
  nhl: 'ice-hockey', mlb: 'baseball', nfl: 'american-football', nba: 'basketball', 'college-football': 'american-football',
  'college-basketball': 'basketball', 'premier-league': 'soccer', mls: 'soccer', wnba: 'basketball',
});

/** The registry's id for each source, and the name a price is printed under. */
export const KAMBI = 'kambi-offering-api';
export const KALSHI = 'kalshi-trade-api';
export const POLYMARKET = 'polymarket-gamma-api';
export const POLYMARKET_HISTORY = 'polymarket-data-api';
export const HISTORY_INTERVAL = '1h';

/** Picks, at most 240 characters each, for exactly what the extractors read. */
export const PICKS = frozen({
  kambi: 'events.event.id,events.event.homeName,events.event.awayName,events.event.start,events.betOffers.criterion.label,events.betOffers.outcomes.label,events.betOffers.outcomes.type,events.betOffers.outcomes.odds,events.betOffers.outcomes.line',
  // College football's list is over 12,000 picked with labels (WP23): the same without them.
  kambiTight: 'events.event.id,events.event.homeName,events.event.awayName,events.event.start,events.betOffers.outcomes.type,events.betOffers.outcomes.odds,events.betOffers.outcomes.line',
  kalshiEvent: 'event.event_ticker,event.title,event.sub_title,markets.ticker,markets.yes_sub_title,markets.yes_bid_dollars,markets.yes_ask_dollars,markets.last_price_dollars,markets.occurrence_datetime,markets.status',
  kalshiGames: 'events.event_ticker,events.sub_title,events.markets.ticker,events.markets.yes_sub_title,events.markets.yes_bid_dollars,events.markets.yes_ask_dollars,events.markets.last_price_dollars',
  polymarketMarket: 'slug,question,sportsMarketType,gameStartTime,outcomes,outcomePrices,bestBid,bestAsk,lastTradePrice,clobTokenIds,closed',
  history: 'data.timestamp,data.price',
});
export const kambiPick = (league: string): string => (league === 'college-football' ? PICKS.kambiTight : PICKS.kambi);

/**
 * A team's code as a market writes it, from the league's code. Kalshi's own codes, read from its open NHL, NBA and
 * NFL games on 2026-12-16: four NHL clubs and two NFL clubs differ from the league's; the NBA's are the league's.
 * Polymarket's NBA and MLB slugs were seen with the league's codes (phx-det, bos-nym).
 */
const KALSHI_CODES: Readonly<Record<string, Readonly<Record<string, string>>>> = frozen({
  nhl: { LAK: 'LA', NJD: 'NJ', SJS: 'SJ', TBL: 'TB' },
  nfl: { JAX: 'JAC', WSH: 'WAS' },
});
const POLYMARKET_CODES: Readonly<Record<string, Readonly<Record<string, string>>>> = frozen({ nhl: { NJD: 'NJ' } });

export function marketCode(market: 'kalshi' | 'polymarket', league: string, code: string): string {
  const table = (market === 'kalshi' ? KALSHI_CODES : POLYMARKET_CODES)[league] ?? {};
  return Object.hasOwn(table, code) ? table[code] : code;
}

/** The league's code for a code a market wrote (the reverse of marketCode), so a market's side finds its team. */
export function leagueCode(market: 'kalshi' | 'polymarket', league: string, code: string): string {
  const table = (market === 'kalshi' ? KALSHI_CODES : POLYMARKET_CODES)[league] ?? {};
  const upper = code.toUpperCase();
  return Object.keys(table).find((k) => table[k] === upper) ?? upper;
}

const MONTHS = ['JAN', 'FEB', 'MAR', 'APR', 'MAY', 'JUN', 'JUL', 'AUG', 'SEP', 'OCT', 'NOV', 'DEC'];
const US_DAY = new Intl.DateTimeFormat('en-CA', { timeZone: 'America/New_York', year: 'numeric', month: '2-digit', day: '2-digit' });

/**
 * The US game day a market names a game by: the start's date in New York (a 7 PM Eastern start is 00:00Z the next
 * day, and the market still says the day before). A date given as YYYY-MM-DD is taken as it is.
 */
export function usDay(start: string): string {
  if (/^\d{4}-\d{2}-\d{2}$/.test(start)) return start;
  const at = Date.parse(start);
  return Number.isFinite(at) ? US_DAY.format(at) : '';
}

/** Kalshi's event ticker for one game: <SERIES>-<YY><MON><DD><AWAY><HOME>, KXNHLGAME-26DEC15BOSTOR. '' when it cannot be built. */
export function kalshiTicker(series: string, start: string, away: string, home: string): string {
  const day = usDay(start);
  const m = /^(\d{2})(\d{2})-(\d{2})-(\d{2})$/.exec(day);
  if (!m || !/^[A-Z0-9]{2,20}$/.test(series) || !/^[A-Z]{2,4}$/i.test(away) || !/^[A-Z]{2,4}$/i.test(home)) return '';
  return `${series}-${m[2]}${MONTHS[Number(m[3]) - 1]}${m[4]}${away.toUpperCase()}${home.toUpperCase()}`;
}

/** Polymarket's slug for one game's moneyline: <tag>-<away>-<home>-<YYYY-MM-DD>, nhl-bos-tor-2026-12-15. '' when it cannot be built. */
export function polymarketSlug(tag: string, away: string, home: string, day: string): string {
  const d = usDay(day);
  if (!/^\d{4}-\d{2}-\d{2}$/.test(d) || !/^[a-z0-9]{2,10}$/i.test(tag) || !/^[A-Z]{2,4}$/i.test(away) || !/^[A-Z]{2,4}$/i.test(home)) return '';
  return `${tag.toLowerCase()}-${away.toLowerCase()}-${home.toLowerCase()}-${d}`;
}

export type { OddsFormat };
