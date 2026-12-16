// Recipes: the registry reads that answer the most-asked cells in one read, each checked live and recorded at level 0
// (worker/test/fixtures/route/recipes/, one note and one reply each). A recipe overrides the coverage map's ranking for
// its cell: the source, the endpoint, fixed params, a pick of at most 240 characters, and the path to the rows, so the
// answer is a table and a first line in words instead of a cut body. A recipe whose recording failed is left out, and
// its cell falls back to the ranking. Nothing here makes a request.

import { fold } from '../registry.ts';
import type { QuestionType } from '../mcp/contracts.ts';
import type { Registry } from '../mcp/types.ts';

export interface Column { label: string; path: string }
export interface Recipe {
  type: QuestionType;
  competition: string;                 // as the registry's sources write it
  source: string;
  endpoint: string;
  params: Record<string, string | number>;
  pick: string;                        // JSON recipes: the Reader's pick; '' for a page
  rows: string;                        // JSON recipes: the path to the rows ('records[].teamRecords'); '' for a page
  columns: Column[];                   // JSON: a path a column; a page: the stat header's labels, in its order
  format: 'json' | 'html';
  teamLine?: string;                   // a page: the line that names a team, its code in group 1 and its name in group 2
  // A season param that follows the clock: the season's year at the time asked, which starts in this month (1 to 12).
  seasonFrom?: number;
}

// ESPN's standings pages: team lines and stat lines are separate tables, in the same order (WP23's notes).
const ESPN_TEAM_LINE = '^(?:\\d+ )?(?:[a-z*]+ -- )?([A-Z]{2,5}) \\1 (.+)$';

export const RECIPES: ReadonlyArray<Recipe> = Object.freeze([
  {
    type: 'standings', competition: 'NHL', source: 'nhl-api-web', endpoint: 'standings', params: {},
    pick: 'standings.teamAbbrev.default,standings.placeName.default,standings.teamCommonName.default,standings.gamesPlayed,standings.wins,standings.losses,standings.otLosses,standings.points,standings.conferenceAbbrev,standings.divisionAbbrev',
    rows: 'standings',
    columns: [
      { label: 'TEAM', path: 'teamAbbrev.default' }, { label: 'GP', path: 'gamesPlayed' }, { label: 'W', path: 'wins' },
      { label: 'L', path: 'losses' }, { label: 'OTL', path: 'otLosses' }, { label: 'PTS', path: 'points' },
    ],
    format: 'json',
  },
  {
    type: 'standings', competition: 'MLB', source: 'mlb-stats-api', endpoint: 'standings', params: { season: 2026 }, seasonFrom: 3,
    pick: 'records.division.id,records.teamRecords.team.id,records.teamRecords.team.name,records.teamRecords.wins,records.teamRecords.losses,records.teamRecords.winningPercentage,records.teamRecords.gamesBack,records.teamRecords.divisionRank',
    rows: 'records[].teamRecords',
    columns: [
      { label: 'TEAM', path: 'team.name' }, { label: 'W', path: 'wins' }, { label: 'L', path: 'losses' },
      { label: 'PCT', path: 'winningPercentage' }, { label: 'GB', path: 'gamesBack' },
    ],
    format: 'json',
  },
  {
    type: 'standings', competition: 'Premier League', source: 'premier-league-pulselive', endpoint: 'standings', params: {},
    pick: 'tables.entries.team.name,tables.entries.team.club.abbr,tables.entries.overall.played,tables.entries.overall.won,tables.entries.overall.drawn,tables.entries.overall.lost,tables.entries.overall.goalsDifference,tables.entries.overall.points',
    rows: 'tables[].entries',
    columns: [
      { label: 'TEAM', path: 'team.club.abbr' }, { label: 'P', path: 'overall.played' }, { label: 'W', path: 'overall.won' },
      { label: 'D', path: 'overall.drawn' }, { label: 'L', path: 'overall.lost' }, { label: 'GD', path: 'overall.goalsDifference' },
      { label: 'PTS', path: 'overall.points' },
    ],
    format: 'json',
  },
  {
    type: 'standings', competition: 'NFL', source: 'espn-web-pages', endpoint: 'standings', params: { league: 'nfl' }, pick: '', rows: '',
    columns: [{ label: 'TEAM', path: '' }, { label: 'W', path: 'W' }, { label: 'L', path: 'L' }, { label: 'T', path: 'T' }, { label: 'PCT', path: 'PCT' }],
    format: 'html', teamLine: ESPN_TEAM_LINE,
  },
  {
    type: 'standings', competition: 'NBA', source: 'espn-web-pages', endpoint: 'standings', params: { league: 'nba' }, pick: '', rows: '',
    columns: [{ label: 'TEAM', path: '' }, { label: 'W', path: 'W' }, { label: 'L', path: 'L' }, { label: 'PCT', path: 'PCT' }, { label: 'GB', path: 'GB' }],
    format: 'html', teamLine: ESPN_TEAM_LINE,
  },
  {
    type: 'standings', competition: 'WNBA', source: 'espn-web-pages', endpoint: 'standings', params: { league: 'wnba' }, pick: '', rows: '',
    columns: [{ label: 'TEAM', path: '' }, { label: 'W', path: 'W' }, { label: 'L', path: 'L' }, { label: 'PCT', path: 'PCT' }, { label: 'GB', path: 'GB' }],
    format: 'html', teamLine: ESPN_TEAM_LINE,
  },
].map((r) => Object.freeze(r as Recipe)));

/** The recipe for a cell, when its source and endpoint are callable in the registry loaded now. */
export function recipeFor(registry: Registry, type: QuestionType, competition: string | undefined): Recipe | null {
  if (!competition) return null;
  const f = fold(competition);
  for (const r of RECIPES) {
    if (r.type !== type || fold(r.competition) !== f) continue;
    const src = registry.byId.get(r.source);
    if (!src || src.status !== 'verified' || src.auth !== 'none' || src.env.length) continue;
    const ep = src.endpoints.find((e) => e.name === r.endpoint);
    if (ep && ep.format === r.format) return r;
  }
  return null;
}

/** The recipe a cell came from, by its source, endpoint and fixed params. */
export function recipeOf(cell: { source: string | null; endpoint: string | null; params: Record<string, string | number> | null; type: QuestionType; competition: string | null }): Recipe | null {
  return RECIPES.find((r) => r.source === cell.source && r.endpoint === cell.endpoint && r.type === cell.type &&
    (cell.competition === null || fold(r.competition) === fold(cell.competition))) ?? null;
}

/** A cell's fixed params at a time: a season that follows the clock is the season's year then. */
export function recipeParams(cell: { source: string | null; endpoint: string | null; params: Record<string, string | number> | null; type: QuestionType; competition: string | null }, now: number): Record<string, string | number> {
  const recipe = recipeOf(cell);
  const params = { ...(cell.params ?? {}) };
  if (recipe?.seasonFrom && 'season' in params) {
    const at = new Date(now);
    params.season = at.getUTCMonth() + 1 >= recipe.seasonFrom ? at.getUTCFullYear() : at.getUTCFullYear() - 1;
  }
  return params;
}

export interface RecipeTable { header: string[]; rows: string[][] }

/** The value at a dotted path ('teamAbbrev.default'), as one short line of text. */
function at(row: unknown, path: string): string {
  let v: unknown = row;
  for (const key of path.split('.')) v = v && typeof v === 'object' ? (v as Record<string, unknown>)[key] : undefined;
  if (typeof v === 'number') return String(v);
  return typeof v === 'string' ? v.replace(/\s+/g, ' ').trim().slice(0, 40) : '';
}

/** The rows at a path such as 'records[].teamRecords': each '[]' flattens one list. */
function rowsAt(body: unknown, path: string): unknown[] {
  let level: unknown[] = [body];
  for (const part of path.split('.')) {
    const many = part.endsWith('[]');
    const key = many ? part.slice(0, -2) : part;
    level = level.flatMap((v) => {
      const next = v && typeof v === 'object' ? (v as Record<string, unknown>)[key] : undefined;
      return Array.isArray(next) ? next : next === undefined ? [] : [next];
    });
  }
  return level;
}

/**
 * The table a recipe's reply holds: a JSON body's rows at the recipe's path, one cell a column; or a page's team
 * lines zipped by order with its stat lines, under the stat header's labels. Null when the reply holds no rows.
 */
export function recipeTable(recipe: Recipe, body: string): RecipeTable | null {
  const header = recipe.columns.map((c) => c.label);
  if (recipe.format === 'json') {
    let data: unknown;
    try {
      data = JSON.parse(body);
    } catch {
      return null;
    }
    const rows = rowsAt(data, recipe.rows).map((row) => recipe.columns.map((c) => at(row, c.path))).filter((r) => r[0] !== '');
    return rows.length ? { header, rows } : null;
  }
  const teamLine = new RegExp(recipe.teamLine ?? '^$');
  const teams: string[] = [];
  const stats: Array<Record<string, string>> = [];
  let labels: string[] | null = null;
  for (const raw of body.split('\n')) {
    const line = raw.trim();
    const t = teamLine.exec(line);
    if (t) { teams.push(t[1]); continue; }
    const cells = line.split(' | ').map((s) => s.trim());
    if (cells.length < 3) continue;
    if (cells[0] === 'W' && cells[1] === 'L') { labels = cells; continue; }
    if (labels && /^\d+$/.test(cells[0]) && cells.length === labels.length) stats.push(Object.fromEntries(labels.map((l, i) => [l, cells[i]])));
  }
  const n = Math.min(teams.length, stats.length);
  if (!n || teams.length !== stats.length) return null;
  const rows = teams.map((code, i) => recipe.columns.map((c) => (c.path ? stats[i][c.path] ?? '' : code)));
  return { header, rows };
}
