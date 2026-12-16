// The profile vocabulary: every id a profile may follow, with the name an answer prints for it. Teams come from
// teams.ts, leagues from the live adapters and teams.ts's leagues, sports from sources/sports.json through the
// registry's sport book. A profile stores ids only, never a name someone typed, so nothing stored can carry words back
// into a model's context. Data and lookups; nothing here does I/O.

import { adapters } from '../adapters/index.ts';
import { ID_SHAPE } from '../mcp/contracts.ts';
import { SPORTS } from '../registry.ts';
import { TEAMS, TEAM_LEAGUES, teamsNamed } from '../teams.ts';
import type { Team } from '../teams.ts';

export interface VocabEntry { id: string; kind: 'team' | 'league' | 'sport'; name: string; league?: string }
export interface Vocabulary {
  /** The ids a name, city, code or id names: one is a match, several are a choice to put back, none is no match. */
  resolve(text: string): string[];
  get(id: string): VocabEntry | null;
}

/** The longest name or id resolve() reads (set_profile's maxLength). */
export const NAME_MAX = 60;

/** Text as names are compared here: lower case, accents and apostrophes dropped, & as "and", anything else one space. */
export function foldName(text: string): string {
  return text
    .slice(0, 200)
    .normalize('NFKD')
    .replace(/\p{M}+/gu, '')
    .toLowerCase()
    .replace(/['’]/g, '')
    .replace(/&/g, ' and ')
    .replace(/[^\p{L}\p{N}]+/gu, ' ')
    .trim();
}

const ID_LIKE = /^(team|league|sport|player):/i;

/** An id as typed with its case put right: 'team:NHL.nhl.bos' is team:nhl.nhl.BOS. Anything else as it came. */
function idCase(text: string): string {
  const m = /^(team|league|sport|player):(.*)$/i.exec(text);
  if (!m) return text;
  const kind = m[1].toLowerCase();
  const parts = m[2].split('.');
  if (kind === 'team' && parts.length === 3) return `team:${parts[0].toLowerCase()}.${parts[1].toLowerCase()}.${parts[2].toUpperCase()}`;
  return `${kind}:${m[2].toLowerCase()}`;
}

function build(): Vocabulary {
  const byId = new Map<string, VocabEntry>();
  const leagueWords = new Map<string, string[]>(); // folded league name -> league ids
  const put = (entry: VocabEntry): void => {
    if (ID_SHAPE.test(entry.id) && !byId.has(entry.id)) byId.set(entry.id, Object.freeze(entry));
  };
  const word = (name: string, id: string): void => {
    const key = foldName(name);
    if (!key) return;
    const ids = leagueWords.get(key) ?? [];
    if (!ids.includes(id)) leagueWords.set(key, [...ids, id]);
  };

  // Leagues: the adapters' own (league:nhl.nhl, league:mlb.1 to league:mlb.17), then teams.ts's (league:nfl.nfl and
  // the like). Where both name one league, the adapter's name is printed and both sets of words find it.
  for (const adapter of Object.values(adapters)) {
    for (const [key, name] of Object.entries(adapter.leagues)) {
      const id = `league:${adapter.id}.${key}`;
      put({ id, kind: 'league', name });
      word(name, id);
      if (/^[a-z]/i.test(key)) word(key, id);
    }
  }
  const leagueOf = new Map<string, string>(); // TeamLeague -> the name printed after a team
  for (const [league, { id, names }] of Object.entries(TEAM_LEAGUES)) {
    put({ id, kind: 'league', name: names[0] });
    for (const name of names) word(name, id);
    leagueOf.set(league, byId.get(id)?.name ?? names[0]);
  }

  for (const team of TEAMS) put({ id: team.id, kind: 'team', name: team.name, league: leagueOf.get(team.league) ?? team.league });

  for (const sport of SPORTS.ids) put({ id: `sport:${sport}`, kind: 'sport', name: SPORTS.name(sport) });

  const exactly = (team: Team, folded: string): boolean =>
    [team.name, team.nickname, team.code, ...team.alt].some((name) => foldName(name) === folded);

  return {
    resolve(text: string): string[] {
      if (typeof text !== 'string') return [];
      const t = text.trim();
      if (!t || [...t].length > NAME_MAX) return [];
      if (byId.has(t)) return [t];
      // An id is taken only when it is one Shortstop knows; a well-formed unknown one is never guessed from.
      if (ID_LIKE.test(t)) {
        const fixed = idCase(t);
        return byId.has(fixed) ? [fixed] : [];
      }
      const folded = foldName(t);
      if (!folded) return [];
      // teams.ts decides what names a team (everyday words, codes in capitals). Among its matches, ones the text names
      // exactly (a name, nickname, code or other name, not only a city) win: 'Liverpool' is the club, not also Everton.
      let teams = teamsNamed(t);
      const exact = teams.filter((team) => exactly(team, folded));
      if (exact.length) teams = exact;
      const ids = teams.map((team) => team.id).filter((id) => byId.has(id));
      for (const id of leagueWords.get(folded) ?? []) ids.push(id);
      const sport = SPORTS.of(t);
      if (sport && byId.has(`sport:${sport}`)) ids.push(`sport:${sport}`);
      return [...new Set(ids)];
    },
    get(id: string): VocabEntry | null {
      return typeof id === 'string' ? (byId.get(id) ?? null) : null;
    },
  };
}

/** The one vocabulary every profile answer and change reads. */
export const VOCAB: Vocabulary = build();

/** What an answer prints for an entry: a team with its league ('Boston Bruins (NHL)'), anything else by its name. */
export function entryName(entry: VocabEntry): string {
  return entry.kind === 'team' && entry.league ? `${entry.name} (${entry.league})` : entry.name;
}
