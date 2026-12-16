// The team vocabulary: every club of the NHL, MLB, NFL, NBA, WNBA, MLS and Premier League, with an id each and the
// words people use for it. Shared by profile favourites, get_odds (a team's league) and the question router, so no
// level-1 package imports another's file. Data only, plus one matcher; nothing here does I/O.
//
// Ids are `team:<adapter>.<league>.<CODE>`. The NHL and MLB ids are the live engine's own (`team:nhl.nhl.BOS`,
// `team:mlb.1.BOS`, the codes its feeds give). Leagues with no adapter use the league value twice
// (`team:nfl.nfl.KC`, `team:premier-league.premier-league.ARS`), so idParts reads them unchanged.
//
// Each list was checked on 2026-12-16 against a registry source that lists the league's teams, read with the one
// honest user agent; the replies are recorded under worker/test/fixtures/route/recipes/ and the test compares them:
//   NHL             nhl-api-web standings (codes and names)
//   MLB             the engine's MLB fixture slate (codes) and mlb-stats-api standings (club names)
//   NFL             espn-web-pages standings (codes and names)
//   NBA             espn-web-pages standings (names). Codes are the league's own three letters, which Kalshi and
//                   Polymarket use (SAS, PHX); ESPN writes SA, GS, NY, NO, UTAH and WSH for six of them.
//   WNBA            espn-web-pages standings (codes and names), the 2026 season's 15 clubs
//   MLS             mls-stats-api matches (three-letter codes and names), the 2026 season's 30 clubs
//   Premier League  premier-league-pulselive standings (codes and names), the 2026/27 season
// College programs wait: hundreds of them, no agreed codes, and codes that collide with the pros'.
//
// Every string holds only ASCII letters, digits, spaces and . ' & - (accents are folded away when matching).

export type TeamLeague = 'nhl' | 'mlb' | 'nfl' | 'nba' | 'wnba' | 'mls' | 'premier-league';

export interface Team {
  id: string;
  league: TeamLeague;
  code: string;
  name: string;
  city: string;
  nickname: string;
  alt: string[];
}

/** League ids and the words for each league, as a person or a registry's competitions write them. */
export const TEAM_LEAGUES: Readonly<Record<TeamLeague, { id: string; names: string[] }>> = Object.freeze({
  nhl: Object.freeze({ id: 'league:nhl.nhl', names: Object.freeze(['NHL', 'National Hockey League']) as string[] }),
  mlb: Object.freeze({ id: 'league:mlb.1', names: Object.freeze(['MLB', 'Major League Baseball']) as string[] }),
  nfl: Object.freeze({ id: 'league:nfl.nfl', names: Object.freeze(['NFL', 'National Football League']) as string[] }),
  nba: Object.freeze({ id: 'league:nba.nba', names: Object.freeze(['NBA', 'National Basketball Association']) as string[] }),
  wnba: Object.freeze({ id: 'league:wnba.wnba', names: Object.freeze(['WNBA', "Women's National Basketball Association"]) as string[] }),
  mls: Object.freeze({ id: 'league:mls.mls', names: Object.freeze(['MLS', 'Major League Soccer']) as string[] }),
  'premier-league': Object.freeze({
    id: 'league:premier-league.premier-league',
    names: Object.freeze(['Premier League', 'English Premier League', 'EPL']) as string[],
  }),
});

// [code, city, nickname, name (when it is not city + nickname), alt]
type Row = [string, string, string, string | null, string[]];

const NHL: Row[] = [
  ['ANA', 'Anaheim', 'Ducks', null, []],
  ['BOS', 'Boston', 'Bruins', null, ['Bs']],
  ['BUF', 'Buffalo', 'Sabres', null, []],
  ['CGY', 'Calgary', 'Flames', null, []],
  ['CAR', 'Carolina', 'Hurricanes', null, ['Canes']],
  ['CHI', 'Chicago', 'Blackhawks', null, []],
  ['COL', 'Colorado', 'Avalanche', null, ['Avs']],
  ['CBJ', 'Columbus', 'Blue Jackets', null, ['Jackets']],
  ['DAL', 'Dallas', 'Stars', null, []],
  ['DET', 'Detroit', 'Red Wings', null, ['Wings']],
  ['EDM', 'Edmonton', 'Oilers', null, []],
  ['FLA', 'Florida', 'Panthers', null, []],
  ['LAK', 'Los Angeles', 'Kings', null, ['LA Kings']],
  ['MIN', 'Minnesota', 'Wild', null, []],
  ['MTL', 'Montreal', 'Canadiens', null, ['Habs']],
  ['NSH', 'Nashville', 'Predators', null, ['Preds']],
  ['NJD', 'New Jersey', 'Devils', null, []],
  ['NYI', 'New York', 'Islanders', null, ['NY Islanders', 'Isles']],
  ['NYR', 'New York', 'Rangers', null, ['NY Rangers', 'Blueshirts']],
  ['OTT', 'Ottawa', 'Senators', null, ['Sens']],
  ['PHI', 'Philadelphia', 'Flyers', null, []],
  ['PIT', 'Pittsburgh', 'Penguins', null, ['Pens']],
  ['SJS', 'San Jose', 'Sharks', null, []],
  ['SEA', 'Seattle', 'Kraken', null, []],
  ['STL', 'St. Louis', 'Blues', null, []],
  ['TBL', 'Tampa Bay', 'Lightning', null, ['Bolts']],
  ['TOR', 'Toronto', 'Maple Leafs', null, ['Leafs']],
  ['UTA', 'Utah', 'Mammoth', null, []],
  ['VAN', 'Vancouver', 'Canucks', null, []],
  ['VGK', 'Vegas', 'Golden Knights', null, ['Las Vegas Golden Knights', 'Las Vegas']],
  ['WSH', 'Washington', 'Capitals', null, ['Caps']],
  ['WPG', 'Winnipeg', 'Jets', null, []],
];

const MLB: Row[] = [
  ['ATH', 'Sacramento', 'Athletics', 'Athletics', ["A's", 'Oakland Athletics']],
  ['ATL', 'Atlanta', 'Braves', null, []],
  ['AZ', 'Arizona', 'Diamondbacks', null, ['D-backs', 'Dbacks']],
  ['BAL', 'Baltimore', 'Orioles', null, ["O's"]],
  ['BOS', 'Boston', 'Red Sox', null, ['Sox']],
  ['CHC', 'Chicago', 'Cubs', null, []],
  ['CWS', 'Chicago', 'White Sox', null, ['Sox', 'ChiSox']],
  ['CIN', 'Cincinnati', 'Reds', null, []],
  ['CLE', 'Cleveland', 'Guardians', null, ['Guards']],
  ['COL', 'Colorado', 'Rockies', null, []],
  ['DET', 'Detroit', 'Tigers', null, []],
  ['HOU', 'Houston', 'Astros', null, []],
  ['KC', 'Kansas City', 'Royals', null, []],
  ['LAA', 'Los Angeles', 'Angels', null, ['LA Angels', 'Halos']],
  ['LAD', 'Los Angeles', 'Dodgers', null, ['LA Dodgers']],
  ['MIA', 'Miami', 'Marlins', null, []],
  ['MIL', 'Milwaukee', 'Brewers', null, ['Brew Crew']],
  ['MIN', 'Minnesota', 'Twins', null, []],
  ['NYM', 'New York', 'Mets', null, ['NY Mets']],
  ['NYY', 'New York', 'Yankees', null, ['NY Yankees', 'Yanks']],
  ['PHI', 'Philadelphia', 'Phillies', null, ['Phils']],
  ['PIT', 'Pittsburgh', 'Pirates', null, ['Bucs']],
  ['SD', 'San Diego', 'Padres', null, ['Friars']],
  ['SF', 'San Francisco', 'Giants', null, []],
  ['SEA', 'Seattle', 'Mariners', null, ["M's"]],
  ['STL', 'St. Louis', 'Cardinals', null, ['Cards']],
  ['TB', 'Tampa Bay', 'Rays', null, []],
  ['TEX', 'Texas', 'Rangers', null, []],
  ['TOR', 'Toronto', 'Blue Jays', null, ['Jays']],
  ['WSH', 'Washington', 'Nationals', null, ['Nats']],
];

const NFL: Row[] = [
  ['ARI', 'Arizona', 'Cardinals', null, ['Cards']],
  ['ATL', 'Atlanta', 'Falcons', null, []],
  ['BAL', 'Baltimore', 'Ravens', null, []],
  ['BUF', 'Buffalo', 'Bills', null, []],
  ['CAR', 'Carolina', 'Panthers', null, []],
  ['CHI', 'Chicago', 'Bears', null, []],
  ['CIN', 'Cincinnati', 'Bengals', null, []],
  ['CLE', 'Cleveland', 'Browns', null, []],
  ['DAL', 'Dallas', 'Cowboys', null, []],
  ['DEN', 'Denver', 'Broncos', null, []],
  ['DET', 'Detroit', 'Lions', null, []],
  ['GB', 'Green Bay', 'Packers', null, []],
  ['HOU', 'Houston', 'Texans', null, []],
  ['IND', 'Indianapolis', 'Colts', null, []],
  ['JAX', 'Jacksonville', 'Jaguars', null, ['Jags']],
  ['KC', 'Kansas City', 'Chiefs', null, []],
  ['LV', 'Las Vegas', 'Raiders', null, []],
  ['LAC', 'Los Angeles', 'Chargers', null, ['LA Chargers']],
  ['LAR', 'Los Angeles', 'Rams', null, ['LA Rams']],
  ['MIA', 'Miami', 'Dolphins', null, []],
  ['MIN', 'Minnesota', 'Vikings', null, []],
  ['NE', 'New England', 'Patriots', null, ['Pats']],
  ['NO', 'New Orleans', 'Saints', null, []],
  ['NYG', 'New York', 'Giants', null, ['NY Giants']],
  ['NYJ', 'New York', 'Jets', null, ['NY Jets']],
  ['PHI', 'Philadelphia', 'Eagles', null, []],
  ['PIT', 'Pittsburgh', 'Steelers', null, []],
  ['SF', 'San Francisco', '49ers', null, ['Niners']],
  ['SEA', 'Seattle', 'Seahawks', null, []],
  ['TB', 'Tampa Bay', 'Buccaneers', null, ['Bucs']],
  ['TEN', 'Tennessee', 'Titans', null, []],
  ['WSH', 'Washington', 'Commanders', null, []],
];

const NBA: Row[] = [
  ['ATL', 'Atlanta', 'Hawks', null, []],
  ['BOS', 'Boston', 'Celtics', null, []],
  ['BKN', 'Brooklyn', 'Nets', null, []],
  ['CHA', 'Charlotte', 'Hornets', null, []],
  ['CHI', 'Chicago', 'Bulls', null, []],
  ['CLE', 'Cleveland', 'Cavaliers', null, ['Cavs']],
  ['DAL', 'Dallas', 'Mavericks', null, ['Mavs']],
  ['DEN', 'Denver', 'Nuggets', null, []],
  ['DET', 'Detroit', 'Pistons', null, []],
  ['GSW', 'Golden State', 'Warriors', null, []],
  ['HOU', 'Houston', 'Rockets', null, []],
  ['IND', 'Indiana', 'Pacers', null, []],
  ['LAC', 'Los Angeles', 'Clippers', 'LA Clippers', ['Los Angeles Clippers']],
  ['LAL', 'Los Angeles', 'Lakers', null, ['LA Lakers']],
  ['MEM', 'Memphis', 'Grizzlies', null, []],
  ['MIA', 'Miami', 'Heat', null, []],
  ['MIL', 'Milwaukee', 'Bucks', null, []],
  ['MIN', 'Minnesota', 'Timberwolves', null, ['Wolves', 'T-Wolves']],
  ['NOP', 'New Orleans', 'Pelicans', null, []],
  ['NYK', 'New York', 'Knicks', null, ['NY Knicks']],
  ['OKC', 'Oklahoma City', 'Thunder', null, []],
  ['ORL', 'Orlando', 'Magic', null, []],
  ['PHI', 'Philadelphia', '76ers', null, ['Sixers']],
  ['PHX', 'Phoenix', 'Suns', null, []],
  ['POR', 'Portland', 'Trail Blazers', null, ['Blazers']],
  ['SAC', 'Sacramento', 'Kings', null, []],
  ['SAS', 'San Antonio', 'Spurs', null, []],
  ['TOR', 'Toronto', 'Raptors', null, []],
  ['UTA', 'Utah', 'Jazz', null, []],
  ['WAS', 'Washington', 'Wizards', null, []],
];

const WNBA: Row[] = [
  ['ATL', 'Atlanta', 'Dream', null, []],
  ['CHI', 'Chicago', 'Sky', null, []],
  ['CON', 'Connecticut', 'Sun', null, []],
  ['DAL', 'Dallas', 'Wings', null, []],
  ['GS', 'Golden State', 'Valkyries', null, []],
  ['IND', 'Indiana', 'Fever', null, []],
  ['LV', 'Las Vegas', 'Aces', null, []],
  ['LA', 'Los Angeles', 'Sparks', null, ['LA Sparks']],
  ['MIN', 'Minnesota', 'Lynx', null, []],
  ['NY', 'New York', 'Liberty', null, ['NY Liberty']],
  ['PHX', 'Phoenix', 'Mercury', null, []],
  ['POR', 'Portland', 'Fire', null, []],
  ['SEA', 'Seattle', 'Storm', null, []],
  ['TOR', 'Toronto', 'Tempo', null, []],
  ['WSH', 'Washington', 'Mystics', null, []],
];

const MLS: Row[] = [
  ['ATL', 'Atlanta', 'Atlanta United', 'Atlanta United', ['Atlanta United FC']],
  ['ATX', 'Austin', 'Austin FC', 'Austin FC', []],
  ['CLT', 'Charlotte', 'Charlotte FC', 'Charlotte FC', []],
  ['CHI', 'Chicago', 'Fire', 'Chicago Fire FC', ['Chicago Fire']],
  ['CIN', 'Cincinnati', 'FC Cincinnati', 'FC Cincinnati', []],
  ['COL', 'Colorado', 'Rapids', 'Colorado Rapids', []],
  ['CLB', 'Columbus', 'Crew', 'Columbus Crew', []],
  ['DAL', 'Dallas', 'FC Dallas', 'FC Dallas', []],
  ['DC', 'Washington', 'D.C. United', 'D.C. United', ['DC United']],
  ['HOU', 'Houston', 'Dynamo', 'Houston Dynamo FC', ['Houston Dynamo']],
  ['MIA', 'Miami', 'Inter Miami', 'Inter Miami CF', []],
  ['LA', 'Los Angeles', 'Galaxy', 'LA Galaxy', ['Los Angeles Galaxy']],
  ['LAFC', 'Los Angeles', 'LAFC', 'Los Angeles FC', ['Los Angeles Football Club']],
  ['MIN', 'Minnesota', 'Minnesota United', 'Minnesota United FC', ['Loons']],
  ['MTL', 'Montreal', 'CF Montreal', 'CF Montreal', []],
  ['NSH', 'Nashville', 'Nashville SC', 'Nashville SC', []],
  ['NE', 'New England', 'Revolution', 'New England Revolution', ['Revs']],
  ['NYC', 'New York', 'NYCFC', 'New York City FC', ['New York City Football Club']],
  ['RBNY', 'New York', 'Red Bulls', 'Red Bull New York', ['New York Red Bulls']],
  ['ORL', 'Orlando', 'Orlando City', 'Orlando City SC', []],
  ['PHI', 'Philadelphia', 'Union', 'Philadelphia Union', []],
  ['POR', 'Portland', 'Timbers', 'Portland Timbers', []],
  ['RSL', 'Salt Lake', 'Real Salt Lake', 'Real Salt Lake', ['RSL', 'Salt Lake City']],
  ['SD', 'San Diego', 'San Diego FC', 'San Diego FC', []],
  ['SJ', 'San Jose', 'Earthquakes', 'San Jose Earthquakes', ['Quakes']],
  ['SEA', 'Seattle', 'Sounders', 'Seattle Sounders FC', ['Seattle Sounders']],
  ['SKC', 'Kansas City', 'Sporting KC', 'Sporting Kansas City', ['Sporting']],
  ['STL', 'St. Louis', 'St. Louis City', 'St. Louis City SC', []],
  ['TOR', 'Toronto', 'Toronto FC', 'Toronto FC', ['TFC']],
  ['VAN', 'Vancouver', 'Whitecaps', 'Vancouver Whitecaps FC', ['Vancouver Whitecaps']],
];

const PREMIER_LEAGUE: Row[] = [
  ['ARS', 'London', 'Gunners', 'Arsenal', []],
  ['AVL', 'Birmingham', 'Villa', 'Aston Villa', []],
  ['BOU', 'Bournemouth', 'Cherries', 'Bournemouth', ['AFC Bournemouth']],
  ['BRE', 'London', 'Bees', 'Brentford', []],
  ['BHA', 'Brighton', 'Seagulls', 'Brighton & Hove Albion', ['Brighton and Hove Albion']],
  ['CHE', 'London', 'Blues', 'Chelsea', []],
  ['COV', 'Coventry', 'Sky Blues', 'Coventry City', []],
  ['CRY', 'London', 'Palace', 'Crystal Palace', ['Eagles']],
  ['EVE', 'Liverpool', 'Toffees', 'Everton', []],
  ['FUL', 'London', 'Cottagers', 'Fulham', []],
  ['HUL', 'Hull', 'Tigers', 'Hull City', []],
  ['IPS', 'Ipswich', 'Tractor Boys', 'Ipswich Town', []],
  ['LEE', 'Leeds', 'Leeds', 'Leeds United', []],
  ['LIV', 'Liverpool', 'Reds', 'Liverpool', []],
  ['MCI', 'Manchester', 'Man City', 'Manchester City', ['Citizens']],
  ['MUN', 'Manchester', 'Man United', 'Manchester United', ['Man Utd', 'Red Devils']],
  ['NEW', 'Newcastle', 'Magpies', 'Newcastle United', ['Newcastle', 'Toon']],
  ['NFO', 'Nottingham', 'Forest', 'Nottingham Forest', ["Nott'm Forest", 'Nottm Forest']],
  ['SUN', 'Sunderland', 'Black Cats', 'Sunderland', []],
  ['TOT', 'London', 'Spurs', 'Tottenham Hotspur', ['Tottenham']],
];

const ADAPTER: Record<TeamLeague, string> = {
  nhl: 'nhl.nhl', mlb: 'mlb.1', nfl: 'nfl.nfl', nba: 'nba.nba', wnba: 'wnba.wnba', mls: 'mls.mls',
  'premier-league': 'premier-league.premier-league',
};

function build(league: TeamLeague, rows: Row[]): Team[] {
  return rows.map(([code, city, nickname, name, alt]) =>
    Object.freeze({
      id: `team:${ADAPTER[league]}.${code}`,
      league,
      code,
      name: name ?? `${city} ${nickname}`,
      city,
      nickname,
      alt: Object.freeze([...alt]) as string[],
    }),
  );
}

export const TEAMS: readonly Team[] = Object.freeze([
  ...build('nhl', NHL),
  ...build('mlb', MLB),
  ...build('nfl', NFL),
  ...build('nba', NBA),
  ...build('wnba', WNBA),
  ...build('mls', MLS),
  ...build('premier-league', PREMIER_LEAGUE),
]);

// ---- matching ----

interface Word { raw: string; low: string }

// A word is letters and digits, an apostrophe inside it kept ("Nott'm", "A's"). A closing 's after two or more letters
// is a possessive and is dropped ("Boston's", "Heat's"). `low` is the word folded: lower case, no accents, no
// apostrophes, Saint as St; & reads as "and".
const WORD = /[\p{L}\p{N}]+(?:['\u2019][\p{L}\p{N}]+)*/gu;

function words(text: string): Word[] {
  const out: Word[] = [];
  const plain = text.normalize('NFD').replace(/\p{M}+/gu, '').replace(/&/g, ' and ');
  for (const [found] of plain.matchAll(WORD)) {
    let raw = found.replace(/\u2019/g, "'");
    if (/^[\p{L}\p{N}]{2,}'s$/iu.test(raw)) raw = raw.slice(0, -2);
    let low = raw.replace(/'/g, '').toLowerCase();
    if (low === 'saint') low = 'st';
    out.push({ raw, low });
  }
  return out;
}

// Words that are names here and ordinary words everywhere else ("fire the coach", "the heat today", "as of"): they
// name a team only written as the team writes them (capitalized, apostrophe kept), or as the whole text.
const EVERYDAY = new Set([
  'Fire', 'Heat', 'Magic', 'Thunder', 'Jazz', 'Wild', 'Sun', 'Sky', 'Storm', 'Dream', 'Fever', 'Liberty', 'Mercury',
  'Union', 'Crew', 'Stars', 'Lightning', 'Kings', 'Galaxy', 'Rapids', 'Dynamo', 'Revolution', 'Sporting', 'Forest',
  'Palace', 'Villa', 'Bees', 'Blues', 'Reds', 'Eagles', 'Wings', 'Aces', 'Tempo', 'Twins', 'Giants', 'Jets', 'Nets',
  'Bucks', 'Caps', 'Pens', 'Bolts', 'Preds', 'Guards', 'Cards', 'Wolves', 'Citizens', 'Bs', "A's", "O's", "M's",
]);
// Codes that are also English words: in lower case they are never codes, and a text in capitals only ("WHO WAS THE
// MVP") takes them as codes only when the code is the whole text.
const WORD_CODES = new Set([
  'WAS', 'NO', 'TEN', 'CAR', 'MIN', 'SEA', 'PIT', 'CON', 'NE', 'DEN', 'SUN', 'NEW', 'EVE', 'CRY', 'TOT', 'VAN', 'SAC',
  'LA', 'ANA', 'DC', 'SD', 'IND',
]);

function add<T>(map: Map<string, T[]>, key: string, value: T): void {
  const list = map.get(key);
  if (list) list.push(value);
  else map.set(key, [value]);
}

const PHRASES = new Map<string, { team: number; low: string[] }[]>(); // by the phrase's first folded word
const EVERYDAY_AS_WRITTEN = new Map<string, number[]>();
const EVERYDAY_FOLDED = new Map<string, number[]>();
const CODES = new Map<string, number[]>();
TEAMS.forEach((team, i) => {
  for (const name of new Set([team.name, team.city, team.nickname, ...team.alt])) {
    const low = words(name).map((w) => w.low);
    if (!low.length) continue;
    if (EVERYDAY.has(name)) {
      add(EVERYDAY_AS_WRITTEN, name, i);
      add(EVERYDAY_FOLDED, low.join(' '), i);
    } else add(PHRASES, low[0], { team: i, low });
  }
  add(CODES, team.code, i);
});

/**
 * Every team a text names, in TEAMS order. A team is named by its name, city, nickname or another name anywhere in
 * the text (folded: case, accents and punctuation ignored, whole words only); by a nickname that is also an everyday
 * word only as the team writes it (capitalized) or as the whole text; by its code in capitals as a word of its own
 * ("BOS at TOR"), or as the whole text in any case. A code that is also an English word ("no", "was") is never one in
 * lower case, and in a text in capitals only ("WHO WAS THE MVP") only as the whole text.
 * Ambiguity is the caller's: "New York" gives every New York club, "Rangers" both Rangers, "Liverpool" Liverpool and
 * Everton (whose city it is). A match inside another team's longer match is part of that name, not a team of its own:
 * "New York Rangers" gives the Rangers alone, "Chicago Fire" the Fire of MLS alone.
 */
export function teamsNamed(text: string): Team[] {
  if (typeof text !== 'string') return [];
  const ws = words(text.slice(0, 500));
  if (!ws.length) return [];
  const shouting = !ws.some((w) => /\p{Ll}/u.test(w.raw));
  const spans: { team: number; start: number; end: number }[] = [];
  ws.forEach((w, at) => {
    for (const p of PHRASES.get(w.low) ?? []) {
      if (p.low.every((low, k) => ws[at + k]?.low === low)) spans.push({ team: p.team, start: at, end: at + p.low.length });
    }
    for (const team of EVERYDAY_AS_WRITTEN.get(w.raw) ?? []) spans.push({ team, start: at, end: at + 1 });
    if (!(shouting && WORD_CODES.has(w.raw) && ws.length > 1)) {
      for (const team of CODES.get(w.raw) ?? []) spans.push({ team, start: at, end: at + 1 });
    }
  });
  if (ws.length === 1) {
    const only = ws[0];
    for (const team of EVERYDAY_FOLDED.get(only.low) ?? []) spans.push({ team, start: 0, end: 1 });
    const code = only.low.toUpperCase();
    if (!WORD_CODES.has(code)) for (const team of CODES.get(code) ?? []) spans.push({ team, start: 0, end: 1 });
  }
  const kept = new Set<number>();
  for (const s of spans) {
    const inside = spans.some(
      (o) => o.team !== s.team && o.start <= s.start && s.end <= o.end && o.end - o.start > s.end - s.start,
    );
    if (!inside) kept.add(s.team);
  }
  return TEAMS.filter((_, i) => kept.has(i));
}
