// The team vocabulary (worker/src/teams.ts) and the Reader replies recorded for get_odds and the question router
// (worker/test/fixtures/odds/, worker/test/fixtures/route/recipes/). No network: fetch throws here, the engine's
// adapters read their recorded slates, and every list is compared with a recorded reply of a registry source.

import assert from 'node:assert/strict';
import { existsSync, readdirSync, readFileSync } from 'node:fs';
import { test } from 'node:test';
import { mlb } from '../src/adapters/mlb.ts';
import { nhl } from '../src/adapters/nhl.ts';
import { cleanBody } from '../src/mcp/answer.ts';
import { ID_SHAPE, idParts } from '../src/mcp/contracts.ts';
import type { Adapter, Fetcher } from '../src/model.ts';
import { TEAM_LEAGUES, TEAMS, teamsNamed } from '../src/teams.ts';
import type { Team, TeamLeague } from '../src/teams.ts';

globalThis.fetch = (() => {
  throw new Error('no network in tests');
}) as typeof fetch;

const fixture = (name: string): URL => new URL(`./fixtures/${name}`, import.meta.url);
const load = (name: string): any => JSON.parse(readFileSync(fixture(name), 'utf8'));
const recorded = (data: unknown): Fetcher => async () => ({ data, received: '2026-12-15T20:01:51Z', maxAge: null, age: null });
const ids = (teams: Team[]): string[] => teams.map((t) => t.id);
const inLeague = (league: TeamLeague): Team[] => TEAMS.filter((t) => t.league === league);
const codes = (league: TeamLeague): string[] => inLeague(league).map((t) => t.code).sort();
const team = (league: TeamLeague, code: string): Team => {
  const found = TEAMS.find((t) => t.league === league && t.code === code);
  assert.ok(found, `${league} ${code}`);
  return found;
};
const plain = (text: string): string => text.normalize('NFD').replace(/\p{M}+/gu, '');
const lower = (text: string): string => plain(text).toLowerCase();
const namesOf = (t: Team): string[] => [t.name, t.city, t.nickname, ...t.alt];

const COUNTS: Record<TeamLeague, number> = { nhl: 32, mlb: 30, nfl: 32, nba: 30, wnba: 15, mls: 30, 'premier-league': 20 };

test('every club of the seven leagues, once each, frozen', () => {
  for (const [league, count] of Object.entries(COUNTS)) assert.equal(inLeague(league as TeamLeague).length, count, league);
  assert.equal(TEAMS.length, 189);
  assert.deepEqual(Object.keys(TEAM_LEAGUES).sort(), Object.keys(COUNTS).sort());
  assert.ok(Object.isFrozen(TEAMS) && Object.isFrozen(TEAM_LEAGUES));
  for (const t of TEAMS) assert.ok(Object.isFrozen(t) && Object.isFrozen(t.alt), t.id);
});

test('ids match ID_SHAPE, are unique, and read back as their league and code', () => {
  const seen = new Set<string>();
  for (const t of TEAMS) {
    assert.match(t.id, ID_SHAPE, t.id);
    assert.ok(!seen.has(t.id), `duplicate ${t.id}`);
    seen.add(t.id);
    assert.match(t.code, /^[A-Z0-9]{2,5}$/, t.id);
    const league = idParts(TEAM_LEAGUES[t.league].id);
    const parts = idParts(t.id);
    assert.ok(league?.kind === 'league' && parts?.kind === 'team', t.id);
    assert.deepEqual(parts, { kind: 'team', adapter: league.adapter, league: league.league, code: t.code });
  }
  for (const { id } of Object.values(TEAM_LEAGUES)) assert.equal(idParts(id)?.kind, 'league', id);
  assert.equal(TEAM_LEAGUES.nhl.id, 'league:nhl.nhl');
  assert.equal(TEAM_LEAGUES.mlb.id, 'league:mlb.1');
  assert.equal(team('nhl', 'BOS').id, 'team:nhl.nhl.BOS');
  assert.equal(team('mlb', 'BOS').id, 'team:mlb.1.BOS');
  assert.equal(team('nfl', 'KC').id, 'team:nfl.nfl.KC');
  assert.equal(team('premier-league', 'ARS').id, 'team:premier-league.premier-league.ARS');
});

test("NHL and MLB ids are the engine's own for every club in its recorded slates", async () => {
  const slates: [Adapter, string, string][] = [
    [nhl, '2026-12-15', 'nhl-score-2026-12-15.json'],
    [nhl, '2026-12-14', 'nhl-score-2026-12-14.json'],
    [mlb, '2026-07-10', 'mlb-schedule-2026-07-10.json'],
  ];
  const seen = new Set<string>();
  for (const [adapter, date, file] of slates) {
    for (const ref of await adapter.board(date, recorded(load(file)))) {
      const prefix = ref.key.split('.').slice(0, 2).join('.');
      if (prefix !== 'nhl.nhl' && prefix !== 'mlb.1') continue; // the winter and minor leagues are not in teams.ts
      for (const side of [ref.home, ref.away]) {
        const id: string = `team:${prefix}.${side.code}`;
        const found: Team | undefined = TEAMS.find((t) => t.id === id);
        assert.ok(found, `${file}: ${id} (${side.name}) is not in TEAMS`);
        assert.ok(namesOf(found).map(plain).includes(plain(side.name)), `${id}: the engine calls it ${side.name}`);
        seen.add(id);
      }
    }
  }
  assert.ok([...seen].filter((id) => id.startsWith('team:nhl.')).length >= 25, 'the two NHL slates hold most clubs');
  assert.ok([...seen].filter((id) => id.startsWith('team:mlb.1.')).length >= 20, 'the MLB slate holds most clubs');
});

test('"Chiefs" is one NFL team; "New York" and "Rangers" list every match', () => {
  assert.deepEqual(ids(teamsNamed('Chiefs')), ['team:nfl.nfl.KC']);
  assert.deepEqual(ids(teamsNamed('chiefs spread on sunday')), ['team:nfl.nfl.KC']);
  assert.deepEqual(ids(teamsNamed('New York')), [
    'team:nhl.nhl.NYI', 'team:nhl.nhl.NYR', 'team:mlb.1.NYM', 'team:mlb.1.NYY', 'team:nfl.nfl.NYG', 'team:nfl.nfl.NYJ',
    'team:nba.nba.NYK', 'team:wnba.wnba.NY', 'team:mls.mls.NYC', 'team:mls.mls.RBNY',
  ]);
  assert.deepEqual(ids(teamsNamed('Rangers')), ['team:nhl.nhl.NYR', 'team:mlb.1.TEX']);
  assert.deepEqual(ids(teamsNamed('Spurs')), ['team:nba.nba.SAS', 'team:premier-league.premier-league.TOT']);
  assert.deepEqual(ids(teamsNamed('Kansas City')), ['team:mlb.1.KC', 'team:nfl.nfl.KC', 'team:mls.mls.SKC']);
  assert.deepEqual(ids(teamsNamed('when do the Bruins play next')), ['team:nhl.nhl.BOS']);
  assert.deepEqual(ids(teamsNamed('Lakers score')), ['team:nba.nba.LAL']);
  assert.deepEqual(ids(teamsNamed('NYR vs NJD')), ['team:nhl.nhl.NJD', 'team:nhl.nhl.NYR']);
  const bosAtTor = ids(teamsNamed('BOS at TOR'));
  for (const id of ['team:nhl.nhl.BOS', 'team:nhl.nhl.TOR', 'team:mlb.1.BOS', 'team:mlb.1.TOR']) assert.ok(bosAtTor.includes(id), id);
});

test('a name inside a longer name of another team is part of that name', () => {
  assert.deepEqual(ids(teamsNamed('New York Rangers')), ['team:nhl.nhl.NYR']);
  assert.deepEqual(ids(teamsNamed('Texas Rangers')), ['team:mlb.1.TEX']);
  assert.deepEqual(ids(teamsNamed('Chicago Fire')), ['team:mls.mls.CHI']);
  assert.deepEqual(ids(teamsNamed('Boston Red Sox')), ['team:mlb.1.BOS']);
  assert.deepEqual(ids(teamsNamed('White Sox vs Cubs')), ['team:mlb.1.CHC', 'team:mlb.1.CWS']);
  assert.deepEqual(ids(teamsNamed('LA Kings')), ['team:nhl.nhl.LAK']);
  assert.deepEqual(ids(teamsNamed('Las Vegas Raiders')), ['team:nfl.nfl.LV']);
  assert.deepEqual(ids(teamsNamed('Las Vegas')), ['team:nhl.nhl.VGK', 'team:nfl.nfl.LV', 'team:wnba.wnba.LV']);
  assert.deepEqual(ids(teamsNamed('St. Louis Blues')), ['team:nhl.nhl.STL']);
  assert.deepEqual(ids(teamsNamed('Sky Blues')), ['team:premier-league.premier-league.COV']);
  assert.deepEqual(ids(teamsNamed('Golden State Warriors')), ['team:nba.nba.GSW']);
});

test('everyday words, codes that are words, accents, possessives and odd input', () => {
  for (const text of ['who was the MVP', 'WHO WAS THE MVP', 'fire the coach', 'as good as it gets', 'no', 'min', 'the heat index', '', '   ', '?!']) {
    assert.deepEqual(teamsNamed(text), [], JSON.stringify(text));
  }
  assert.deepEqual(teamsNamed(undefined as unknown as string), []);
  assert.deepEqual(teamsNamed(42 as unknown as string), []);
  assert.deepEqual(ids(teamsNamed('Heat score')), ['team:nba.nba.MIA']);
  assert.deepEqual(ids(teamsNamed('heat')), ['team:nba.nba.MIA']);
  assert.deepEqual(ids(teamsNamed("A's")), ['team:mlb.1.ATH']);
  assert.deepEqual(ids(teamsNamed('NO')), ['team:nfl.nfl.NO']);
  assert.deepEqual(ids(teamsNamed('kc')), ['team:mlb.1.KC', 'team:nfl.nfl.KC']);
  assert.deepEqual(ids(teamsNamed('Montréal')), ['team:nhl.nhl.MTL', 'team:mls.mls.MTL']);
  assert.deepEqual(ids(teamsNamed('Saint Louis')), ids(teamsNamed('St. Louis')));
  assert.deepEqual(ids(teamsNamed("Boston's record")), ['team:nhl.nhl.BOS', 'team:mlb.1.BOS', 'team:nba.nba.BOS']);
  assert.deepEqual(ids(teamsNamed('Heat’s defense')), ['team:nba.nba.MIA']);
  assert.deepEqual(ids(teamsNamed('Brighton and Hove Albion')), ['team:premier-league.premier-league.BHA']);
  assert.deepEqual(ids(teamsNamed("Nott'm Forest")), ['team:premier-league.premier-league.NFO']);
  assert.deepEqual(ids(teamsNamed('Liverpool')), ['team:premier-league.premier-league.EVE', 'team:premier-league.premier-league.LIV']);
  assert.deepEqual(ids(teamsNamed(`${'x '.repeat(200)}Bruins`)), ['team:nhl.nhl.BOS']);
  assert.deepEqual(teamsNamed(`${'x '.repeat(260)}Bruins`), [], 'only the first 500 characters are read');
});

test('every team is found by each of its names and by its code', () => {
  for (const t of TEAMS) {
    for (const words of [...namesOf(t), t.code]) assert.ok(ids(teamsNamed(words)).includes(t.id), `${t.id} by ${JSON.stringify(words)}`);
  }
});

test("no string holds anything but letters, digits, spaces, . ' & and -", () => {
  const SAFE = /^[A-Za-z0-9.'&-]+(?: [A-Za-z0-9.'&-]+)*$/;
  for (const t of TEAMS) for (const text of [t.code, ...namesOf(t)]) assert.match(text, SAFE, `${t.id}: ${JSON.stringify(text)}`);
  for (const { names } of Object.values(TEAM_LEAGUES)) for (const text of names) assert.match(text, SAFE, text);
});

// ---- the lists against the recorded replies of the registry sources that list each league's clubs ----

const RECIPES = 'route/recipes';
const reply = (dir: string, name: string): string => readFileSync(fixture(`${dir}/${name}.reply.txt`), 'utf8');
const TEAM_LINE = /^(?:\d+ )?(?:[a-z*]+ -- )?([A-Z]{2,5}) \1 (.+)$/gm; // an ESPN standings team line
const espn = (league: string): { code: string; name: string }[] =>
  [...reply(RECIPES, `standings-${league}`).matchAll(TEAM_LINE)].map((m) => ({ code: m[1], name: m[2] }));

test('the NHL and Premier League lists are the leagues’ own standings', () => {
  const nhlRows: any[] = JSON.parse(reply(RECIPES, 'standings-nhl')).standings;
  assert.deepEqual(nhlRows.map((r) => r.teamAbbrev.default).sort(), codes('nhl'));
  for (const r of nhlRows) {
    const t = team('nhl', r.teamAbbrev.default);
    assert.ok(namesOf(t).includes(plain(r.placeName.default)), `${t.id}: ${r.placeName.default}`); // "NY Rangers"
    assert.equal(t.nickname, r.teamCommonName.default, t.id);
    for (const words of [r.placeName.default, r.teamCommonName.default]) assert.ok(ids(teamsNamed(words)).includes(t.id), words);
  }
  const plRows: any[] = JSON.parse(reply(RECIPES, 'standings-premier-league')).tables.flatMap((t: any) => t.entries);
  assert.deepEqual(plRows.map((r) => r.team.club.abbr).sort(), codes('premier-league'));
  for (const r of plRows) {
    const t = team('premier-league', r.team.club.abbr);
    assert.equal(t.name, r.team.name);
    assert.ok(ids(teamsNamed(r.team.name)).includes(t.id), r.team.name);
  }
});

test('the MLB list is the league’s own standings, by club name', () => {
  const rows: any[] = JSON.parse(reply(RECIPES, 'standings-mlb')).records.flatMap((d: any) => d.teamRecords);
  assert.equal(rows.length, 30);
  const named = new Set<string>();
  for (const r of rows) {
    const matches = inLeague('mlb').filter((t) => [t.nickname, t.name, ...t.alt].includes(r.team.name));
    assert.equal(matches.length, 1, `${r.team.name} names one club`);
    assert.ok(ids(teamsNamed(r.team.name)).includes(matches[0].id), r.team.name);
    named.add(matches[0].id);
  }
  assert.equal(named.size, 30);
});

test('the NFL, NBA and WNBA lists are ESPN’s standings', () => {
  const nfl = espn('nfl');
  assert.deepEqual(nfl.map((r) => r.code).sort(), codes('nfl'));
  for (const r of nfl) assert.equal(team('nfl', r.code).name, r.name);
  for (const r of [...nfl, ...espn('nba'), ...espn('wnba')]) assert.ok(teamsNamed(r.name).length >= 1, r.name);
  for (const r of nfl) assert.deepEqual(ids(teamsNamed(r.name)), [team('nfl', r.code).id], r.name);
  const wnba = espn('wnba');
  assert.deepEqual(wnba.map((r) => r.code).sort(), codes('wnba'));
  for (const r of wnba) assert.equal(team('wnba', r.code).name, r.name);
  const nba = espn('nba').map((r) => r.name).sort();
  assert.deepEqual(nba, inLeague('nba').map((t) => t.name).sort()); // ESPN's codes differ for six clubs; names agree
});

test('the MLS list is the league’s own codes and names', () => {
  // MLS's own matchweeks; the reply also holds MLS NEXT Pro games ("Quarterfinals", "singleMatch")
  const games: any[] = JSON.parse(reply(RECIPES, 'teams-mls')).schedule.filter((g: any) => /^MATCHWEEK /.test(g.match_type));
  assert.ok(games.length >= 15);
  const seen = new Map<string, string>();
  for (const g of games) {
    seen.set(g.home_team_three_letter_code, g.home_team_name);
    seen.set(g.away_team_three_letter_code, g.away_team_name);
  }
  assert.deepEqual([...seen.keys()].sort(), codes('mls'));
  for (const [code, name] of seen) {
    const t = team('mls', code);
    assert.ok(namesOf(t).map(lower).includes(lower(name)), `${code} ${name}`); // "St. Louis CITY SC", "CF Montréal"
    assert.ok(ids(teamsNamed(name)).includes(t.id), `${code}: teamsNamed(${JSON.stringify(name)})`);
  }
});

// ---- the recorded replies ----

interface Note {
  source: string;
  endpoint: string | null;
  params: Record<string, string>;
  pick: string | null;
  read_at: string;
  status: 'ok' | 'failed';
  why?: string;
  format?: 'json' | 'html' | 'text';
  total?: number;
  truncated?: boolean;
  league?: string | null;
  cell?: string;
  recipe?: { type: string; competition: string; rows: string | null; columns: { label: string; path: string }[] | null; team_line?: string };
}
interface Recording { dir: string; name: string; note: Note; reply: string | null }

const DIRS = ['odds', RECIPES];
const recordings: Recording[] = DIRS.flatMap((dir) => {
  // Other packages keep the registry snapshot beside these recordings.
  const files = readdirSync(fixture(dir)).filter((file) => file !== 'registry.json');
  for (const file of files) assert.match(file, /^[a-z0-9-]+\.(note\.json|reply\.txt)$/, `${dir}/${file}`);
  for (const file of files.filter((f) => f.endsWith('.reply.txt'))) {
    assert.ok(files.includes(file.replace(/\.reply\.txt$/, '.note.json')), `${dir}/${file} has no note`);
  }
  return files
    .filter((f) => f.endsWith('.note.json'))
    .map((file) => {
      const name = file.replace(/\.note\.json$/, '');
      const at = fixture(`${dir}/${name}.reply.txt`);
      return { dir, name, note: load(`${dir}/${file}`) as Note, reply: existsSync(at) ? readFileSync(at, 'utf8') : null };
    });
});

test('every note says source, endpoint, params, pick, time read and status', () => {
  assert.ok(recordings.length >= 30, `${recordings.length} recordings`);
  for (const { dir, name, note } of recordings) {
    const at = `${dir}/${name}`;
    assert.equal(typeof note.source, 'string', at);
    assert.ok('endpoint' in note && (typeof note.endpoint === 'string' || note.status === 'failed'), at);
    assert.equal(typeof note.params, 'object', at);
    assert.ok('pick' in note && (note.pick === null || typeof note.pick === 'string'), at);
    if (note.pick) {
      assert.ok(note.pick.length <= 240, `${at}: pick of ${note.pick.length} characters`);
      assert.ok(note.pick.split(',').length <= 24, `${at}: more than 24 paths`);
    }
    assert.match(note.read_at, /^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\dZ$/, at);
    assert.ok(note.status === 'ok' || (note.status === 'failed' && typeof note.why === 'string' && note.why.length > 0), at);
  }
});

test('every recorded reply is Reader reply text, at most 12,000 characters, and a cut reply is marked failed', () => {
  for (const { dir, name, note, reply: text } of recordings) {
    const at = `${dir}/${name}`;
    if (note.truncated || (note.total ?? 0) > 12_000) assert.equal(note.status, 'failed', `${at} was cut`);
    if (text === null) {
      assert.equal(note.status, 'failed', `${at} is ok but has no reply`);
      continue;
    }
    assert.ok(text.length > 0 && text.length <= 12_000, `${at}: ${text.length} characters`);
    if (note.status !== 'ok') continue;
    assert.equal(cleanBody(text), text, `${at} is not cleaned Reader text`);
    assert.equal(note.total, text.length, `${at}: the note's total`);
    assert.equal(note.truncated, false, at);
    if (note.format === 'json') assert.doesNotThrow(() => JSON.parse(text), at);
  }
});

test("every cell of get_odds' table and every price history has a note", () => {
  const has = (cell: string, league: string | null): boolean =>
    recordings.some((r) => r.dir === 'odds' && r.note.cell === cell && (league === null || r.note.league === league));
  const table: Record<string, string[]> = {
    kambi: ['nhl', 'mlb', 'nfl', 'nba', 'college-football', 'college-basketball', 'premier-league', 'mls'],
    kalshi: ['nhl', 'mlb', 'nfl', 'nba'],
    polymarket: ['nhl', 'mlb', 'nfl', 'nba', 'premier-league', 'mls'],
  };
  for (const [cell, leagues] of Object.entries(table)) for (const league of leagues) assert.ok(has(cell, league), `${cell} ${league}`);
  const history = recordings.filter((r) => r.note.cell === 'history').map((r) => r.note.source);
  for (const source of ['polymarket-data-api', 'polymarket-us-gateway', 'kalshi-trade-api']) {
    assert.ok(history.includes(source), `price history of ${source}`);
  }
});

const rowsAt = (data: any, path: string): any[] =>
  path.split('.').reduce<any[]>((rows, step) => {
    const key = step.replace(/\[\]$/, '');
    const next = rows.map((row) => row?.[key]);
    return step.endsWith('[]') ? next.flat() : next;
  }, [data]).flat();
const valueAt = (row: any, path: string): unknown => path.split('.').reduce((value, key) => value?.[key], row);

test('the standings recipes for the NHL, MLB, NFL, NBA and Premier League give rows', () => {
  for (const league of ['nhl', 'mlb', 'nfl', 'nba', 'premier-league', 'wnba']) {
    const r = recordings.find((x) => x.dir === RECIPES && x.name === `standings-${league}`);
    assert.ok(r && r.note.status === 'ok' && r.reply && r.note.recipe?.type === 'standings', league);
    const recipe = r.note.recipe;
    if (recipe.rows && recipe.columns) {
      const rows = rowsAt(JSON.parse(r.reply), recipe.rows);
      assert.ok(rows.length >= 3, `${league}: ${rows.length} rows`);
      for (const row of rows) for (const { path } of recipe.columns) assert.notEqual(valueAt(row, path), undefined, `${league} ${path}`);
    } else {
      assert.ok(recipe.team_line, `${league}: an HTML recipe names its team line`);
      const lines = r.reply.match(new RegExp(recipe.team_line, 'gm')) ?? [];
      assert.ok(lines.length >= 3, `${league}: ${lines.length} team lines`);
    }
  }
});
