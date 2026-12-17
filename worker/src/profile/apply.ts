// worker/src/profile/apply.ts
// The personal layer on Part A's tools (E4). personalize() wraps a tool without editing it: with a bare ToolContext
// every call goes straight through, so each tool answers byte for byte as Part A wrote it; with a PersonalContext the
// answer gains the person's time zone, favourite teams first, spoilers hidden, and the drawing that suits the app.

import { OPEN, personal } from '../mcp/contracts.ts';
import type { Caller, PersonalContext } from '../mcp/contracts.ts';
import { readArgs } from '../mcp/answer.ts';
import { VIEW_META_KEY } from '../mcp/types.ts';
import type { Answer, JsonSchema, Tool, ToolContext, ToolDef, ToolResult } from '../mcp/types.ts';
import type { GameState } from '../model.ts';
import { clean, renderLine } from '../text.ts';
import { renderNarrow } from '../viz/game.ts';

const FAVOURITES_SENTENCE =
  "With a connected Shortstop profile, a question that names no team, player, league or event is about the profile's favourite teams, and the answer says so.";
const SHOW_DESCRIPTION =
  'Draws one game: the scoreboard and the playing surface (hockey: the rink with recent shots and goals; baseball: the diamond with runners, count and outs) as a text picture, 34 columns of plain characters for chat apps or 72 for terminals, and as a live scoreboard and field in apps that display MCP App views, where it keeps itself up to date while on screen. Takes a game key or a team name. The text picture lines up only in a monospace code block.';
const SHOW_ARGS: Record<string, JsonSchema> = {
  width: {
    type: 'string',
    enum: ['narrow', 'wide'],
    description: "'narrow': 34 columns of plain characters, for chat apps and phones. 'wide': 72 columns, for terminals. Default: what suits the app.",
  },
  charset: {
    type: 'string',
    enum: ['unicode', 'ascii'],
    description: "'unicode' (default): box-drawing lines in the wide picture. 'ascii': plain characters only. The narrow picture is always plain.",
  },
};
const HIDDEN_NOTE = 'Scores hidden by your spoilers setting; ask for one game to see its score.';
const SLATE_MOST = 60; // list_games' largest limit
const SLATE_DEFAULT = 25; // list_games' limit when the call names none

type Json = Record<string, unknown>;
const isObject = (value: unknown): value is Json => typeof value === 'object' && value !== null && !Array.isArray(value);

// ---- Which context ----

const PERSONAL_KEYS = ['caller', 'surface', 'choose', 'draw', 'profiles', 'odds', 'forget'];

/** A Part A context: none of the personal members. Such a call goes straight through. */
const isBare = (ctx: ToolContext) => PERSONAL_KEYS.every((key) => (ctx as unknown as Json)[key] === undefined);

// ---- Time zones ----

interface Zone { zone: string; from: 'app' | 'profile' }

/** The IANA name as Intl spells it, or null when it is not one. */
function zoneName(value: unknown): string | null {
  if (typeof value !== 'string' || value.length === 0 || value.length > 40) return null;
  try {
    const name = new Intl.DateTimeFormat('en-US', { timeZone: value }).resolvedOptions().timeZone;
    return /^[A-Za-z0-9/_+:-]{1,40}$/.test(name) ? name : null;
  } catch {
    return null;
  }
}

/** The host's hint for this call, else the profile's zone, else none. */
function zoneOf(p: PersonalContext): Zone | null {
  const hinted = zoneName(p.surface?.hints?.timezone);
  if (hinted) return { zone: hinted, from: 'app' };
  const saved = zoneName(p.caller?.prefs?.timezone);
  return saved ? { zone: saved, from: 'profile' } : null;
}

const whose = (zone: Zone) => (zone.from === 'profile' ? 'your Shortstop profile' : 'from your app');
const spaces = (text: string) => text.replace(/[  ]/g, ' ');

/** 'Starts 7:00 PM EST (America/New_York, your Shortstop profile).', with the day when it is not today there. */
function startsLine(iso: unknown, zone: Zone, now: number): string | null {
  const at = typeof iso === 'string' ? Date.parse(iso) : NaN;
  if (!Number.isFinite(at)) return null;
  const clock = spaces(new Intl.DateTimeFormat('en-US', { timeZone: zone.zone, hour: 'numeric', minute: '2-digit', hour12: true, timeZoneName: 'short' }).format(at));
  const dayOf = (t: number) => new Intl.DateTimeFormat('en-CA', { timeZone: zone.zone, year: 'numeric', month: '2-digit', day: '2-digit' }).format(t);
  const day = dayOf(at) === dayOf(now) ? '' : `${spaces(new Intl.DateTimeFormat('en-US', { timeZone: zone.zone, weekday: 'short', month: 'short', day: 'numeric' }).format(at))}, `;
  return `Starts ${day}${clock} (${zone.zone}, ${whose(zone)}).`;
}

// ---- The slate line ----

const PHASE_WORDS = new Map<string, string>([
  ['live', 'LIVE'], ['break', 'IN A BREAK'], ['pre', 'NOT STARTED'], ['final', 'FINAL'], ['postponed', 'POSTPONED'], ['unknown', 'STATUS UNKNOWN'],
]);
const num = (value: unknown) => (typeof value === 'number' && Number.isInteger(value) && Math.abs(value) < 1000 ? String(value) : '-');
const startedPhase = (phase: unknown) => phase === 'live' || phase === 'break' || phase === 'final';
const sideOf = (game: Json, side: 'home' | 'away'): Json => (isObject(game[side]) ? game[side] : {});

/** "21:00 EST" in a time zone, or "02:00 UTC" with none (as list_games prints a start). */
function startAt(iso: unknown, zone: string | undefined): string {
  const at = typeof iso === 'string' ? Date.parse(iso) : NaN;
  if (!Number.isFinite(at)) return 'start time not given';
  if (zone) {
    try {
      const parts = new Intl.DateTimeFormat('en-US', { timeZone: zone, hour: '2-digit', minute: '2-digit', hourCycle: 'h23', timeZoneName: 'short' }).formatToParts(at);
      const part = (type: string) => parts.find((one) => one.type === type)?.value ?? '';
      return `${part('hour')}:${part('minute')} ${part('timeZoneName')}`;
    } catch {
      // not a zone: UTC below, as with none
    }
  }
  return `${new Date(at).toISOString().slice(11, 16)} UTC`;
}

/** Part A's slate line for one game, with its score left out (`hide`) when it would print one. */
function lineOf(game: Json, zone: string | undefined, hide: boolean): { line: string; hid: boolean } {
  const away = clean(sideOf(game, 'away').code, 6) || 'AWAY';
  const home = clean(sideOf(game, 'home').code, 6) || 'HOME';
  const [a, h] = [num(sideOf(game, 'away').score), num(sideOf(game, 'home').score)];
  const scored = startedPhase(game.phase) && a !== '-' && h !== '-';
  const hid = hide && scored;
  const teams = hid ? `${away} at ${home}  score hidden` : scored ? `${away} ${a} at ${home} ${h}` : `${away} at ${home}`;
  const period = clean(game.period, 12);
  let detail = '';
  if (game.phase === 'pre') detail = `starts ${startAt(game.start, zone)}`;
  if (game.phase === 'live') detail = [period, clean(game.clock, 8)].filter(Boolean).join(' ');
  if (game.phase === 'break') detail = period;
  // A final's "OT" or "F/10" tells how close it was: hidden with the score.
  if (game.phase === 'final' && !/^final$/i.test(period) && !hid) detail = period;
  const phase = (typeof game.phase === 'string' && PHASE_WORDS.get(game.phase)) || 'STATUS UNKNOWN';
  const key = typeof game.key === 'string' ? game.key : '';
  return { line: [phase, teams, detail, clean(game.league, 48), key].filter(Boolean).join('  '), hid };
}

/**
 * One `structuredContent.games` item of list_games as Part A prints it: phase, teams and score, period and clock (or
 * the start, in `timezone` when the call named one), league, key.
 */
export function slateLine(game: Record<string, unknown>, timezone?: string): string {
  return lineOf(game, timezone, false).line;
}

// ---- Favourites and spoilers ----

/** The favourite teams' codes in a game (visitors first), by `team:<adapter>.<league>.<CODE>` id. */
function favouritesIn(game: Json, teams: ReadonlySet<string>): string[] {
  if (!teams.size || typeof game.key !== 'string') return [];
  const [adapter, league] = game.key.split('.');
  return (['away', 'home'] as const)
    .map((side) => sideOf(game, side).code)
    .filter((code): code is string => typeof code === 'string' && teams.has(`team:${adapter}.${league}.${code}`));
}

const teamsOf = (caller: Caller | null): Set<string> =>
  new Set(Array.isArray(caller?.prefs?.favorites?.teams) ? caller.prefs.favorites.teams.filter((id) => typeof id === 'string') : []);

/** Learned interests can order a slate, but never become a declared favourite or remove a requested game. */
function learnedWeights(caller: Caller | null): Map<string, number> {
  if (!caller?.memory?.learning.enabled) return new Map();
  return new Map(caller.memory.learning.interests.map(interest => [interest.id,
    (interest.direction === 'avoid' ? -1 : 1) * (interest.basis === 'stated' ? 4 : interest.strength === 'established' ? 2 : 1)]));
}

function learnedRank(game: Json, weights: ReadonlyMap<string, number>): number {
  if (typeof game.key !== 'string') return 0;
  const [adapter, league] = game.key.split('.');
  let rank = (weights.get(`league:${adapter}.${league}`) ?? 0) * 0.25;
  if (typeof game.sport === 'string') rank += (weights.get(`sport:${game.sport}`) ?? 0) * 0.125;
  for (const side of ['away', 'home'] as const) {
    const code = sideOf(game, side).code;
    if (typeof code === 'string') rank += weights.get(`team:${adapter}.${league}.${code}`) ?? 0;
  }
  return rank;
}

// ---- Results ----

/** The same result with a new answer (content[0].text and structuredContent.answer, always the same) and fields. */
function withText(result: ToolResult, text: string, fields: Json = {}): ToolResult {
  const structuredContent = { ...result.structuredContent, ...fields, answer: text } as Answer;
  return { ...result, content: [{ type: 'text', text }], structuredContent };
}

/** `line` as the answer's second line. */
function second(text: string, line: string): string {
  const lines = text.split('\n');
  return [lines[0], line, ...lines.slice(1)].join('\n');
}

const timesLine = (zone: Zone) => `Times in ${zone.zone} (${whose(zone)}).`;

/** The call with the resolved zone filled in where the tool takes one and the call has none. */
function zoned(def: ToolDef, args: Json, p: PersonalContext): { args: Json; zone: Zone | null } {
  const props = isObject(def.inputSchema.properties) ? def.inputSchema.properties : {};
  if (!Object.hasOwn(props, 'timezone') || (args.timezone !== undefined && args.timezone !== null)) return { args, zone: null };
  const zone = zoneOf(p);
  return zone ? { args: { ...args, timezone: zone.zone }, zone } : { args, zone: null };
}

/** The Times line, second, on a good answer that does not say it already. */
function sayZone(result: ToolResult, zone: Zone | null): ToolResult {
  const text = result.content[0].text;
  if (!zone || result.isError || text.split('\n').some((line) => line.startsWith('Times in '))) return result;
  return withText(result, second(text, timesLine(zone)));
}

// ---- list_games ----

// Part A reads a null argument as an absent one, so this layer does too.
const validLimit = (value: unknown) => value == null || (typeof value === 'number' && Number.isInteger(value) && value >= 1 && value <= SLATE_MOST);

/** Part A's "N of M shown." line for the limit asked. */
function shownLine(args: Json, shown: number, total: number, limit: number): string {
  const narrow = [args.league == null && 'league', args.team == null && 'team'].filter(Boolean);
  if (!narrow.length && (args.phase ?? 'all') === 'all') narrow.push('phase');
  const hint = narrow.length ? ` Narrow with ${narrow.join(' or ')}.` : limit < SLATE_MOST ? ' Raise limit (most 60).' : '';
  return `${shown} of ${total} shown.${hint}`;
}

async function slate(tool: Tool, args: Json, ctx: ToolContext, p: PersonalContext): Promise<ToolResult> {
  const { args: filled, zone } = zoned(tool.def, args, p);
  const teams = teamsOf(p.caller);
  const learned = args.team == null ? learnedWeights(p.caller) : new Map<string, number>();
  const spoilers = p.caller?.prefs?.spoilers;
  const hideFor = (mine: string[]) => spoilers === 'hide-all' || (spoilers === 'hide-favorites' && mine.length > 0);
  // A followed team's game past Part A's cut still comes first: ask for every game Part A will give, then cut.
  const reorder = (teams.size > 0 || learned.size > 0) && validLimit(args.limit);
  const asked: Json = { ...filled, ...(reorder ? { limit: SLATE_MOST } : {}) };
  const result = await tool.run(asked, ctx);
  if (result.isError || (!reorder && spoilers !== 'hide-all' && spoilers !== 'hide-favorites' && teams.size === 0)) return sayZone(result, zone);

  const sc = result.structuredContent as Json;
  const games = Array.isArray(sc.games) ? (sc.games as unknown[]).filter(isObject) : [];
  const lines = result.content[0].text.split('\n');
  const printed = typeof asked.timezone === 'string' ? asked.timezone : undefined;
  // Part A's game lines, found by the key each ends with, so a spoiler is hidden even if their wording changes.
  const holds = (line: string | undefined, key: unknown) => typeof line === 'string' && typeof key === 'string' && ` ${line} `.includes(` ${key} `);
  const at = games.length ? lines.findIndex((line) => holds(line, games[0].key)) : -1;
  if (games.length && (at < 0 || games.some((game, i) => !holds(lines[at + i], game.key)))) {
    // Nothing to anchor on: Part A's own answer for the call as made, with the zone line only.
    return sayZone(reorder ? await tool.run(filled, ctx) : result, zone);
  }

  const marked = games.map((game) => ({ game, mine: favouritesIn(game, teams), rank: learnedRank(game, learned) }));
  const ordered = reorder ? [...marked].sort((a, b) => {
    const favourite = Number(b.mine.length > 0) - Number(a.mine.length > 0);
    return favourite || (a.mine.length && b.mine.length ? 0 : b.rank - a.rank);
  }) : marked;
  const limit = reorder ? ((args.limit as number | undefined) ?? SLATE_DEFAULT) : ordered.length;
  const kept = ordered.slice(0, limit);
  let hidAny = false;
  const gameLines: string[] = [];
  const out: Json[] = [];
  for (const { game, mine, rank } of kept) {
    const hide = hideFor(mine);
    const drawn = lineOf(game, printed, hide);
    hidAny ||= hide && (drawn.hid || sideOf(game, 'home').score != null || sideOf(game, 'away').score != null);
    gameLines.push(mine.length ? `${drawn.line}  ${mine.join(' and ')}, your team${mine.length > 1 ? 's' : ''}`
      : rank > 0 ? `${drawn.line}  recent interest` : drawn.line);
    out.push(hide ? { ...game, home: { ...sideOf(game, 'home'), score: null }, away: { ...sideOf(game, 'away'), score: null } } : game);
  }

  const total = typeof sc.total === 'number' ? sc.total : games.length;
  const start = at < 0 ? lines.length : at;
  let end = start + games.length;
  const before = lines.slice(0, start);
  const hadShown = /^\d+ of \d+ shown\./.test(lines[end] ?? '');
  if (hadShown) end += 1;
  const after = lines.slice(end);
  const shownNote = reorder ? (kept.length < total ? [shownLine(args, kept.length, total, limit)] : []) : hadShown ? [lines[start + games.length]] : [];
  const text = [...before, ...gameLines, ...shownNote, ...after, ...(hidAny ? [HIDDEN_NOTE] : [])].join('\n');
  return sayZone(withText(result, text, { shown: kept.length, games: out,
    ...(learned.size && marked.some(one => one.rank !== 0) ? { profile_order: 'chosen-favourites-then-learned-interests' } : {}) }), zone);
}

// ---- get_game and show_game ----

/** The local start line for a game not started, when a zone resolves. */
function withStart(result: ToolResult, game: unknown, p: PersonalContext, now: number): ToolResult {
  if (result.isError || !isObject(game) || game.phase !== 'pre') return result;
  const zone = zoneOf(p);
  const line = zone ? startsLine(game.start, zone, now) : null;
  return line ? withText(result, `${result.content[0].text}\n${line}`) : result;
}

// Box and block characters as one ASCII character each, so every column of Part A's wide picture stays put.
const TO_ASCII = new Map<string, string>([
  ...[...'─━═╌┄'].map((c): [string, string] => [c, '-']),
  ...[...'│┃║╎┆'].map((c): [string, string] => [c, '|']),
  ...[...'┌┐└┘├┤┬┴┼╭╮╯╰╔╗╚╝'].map((c): [string, string] => [c, '+']),
  ...[...'▁▂▃▄▅▆▇█'].map((c, i): [string, string] => [c, '_.,:-=+#'[i]]),
  ...[...'▏▎▍'].map((c): [string, string] => [c, ' ']),
  ...[...'▌▋▊▉'].map((c): [string, string] => [c, '#']),
  ['░', '.'], ['▒', ':'], ['▓', '#'], ['·', '.'], ['•', '*'], ['×', 'x'],
]);
const asciiBoxes = (text: string) => [...text].map((ch) => TO_ASCII.get(ch) ?? ch).join('');

async function show(tool: Tool, args: Json, ctx: ToolContext, p: PersonalContext, card: boolean): Promise<ToolResult> {
  const { width, charset, ...rest } = args;
  const form = p.choose({
    tool: 'show_game',
    forms: ['narrow', 'text'],
    ...(width === 'narrow' || width === 'wide' ? { width } : {}),
    ...(charset === 'unicode' || charset === 'ascii' ? { charset } : {}),
    card,
  });
  const result = await tool.run(rest, ctx);
  const state = result._meta?.[VIEW_META_KEY] as GameState | undefined;
  if (result.isError || !isObject(state)) return result;
  const partA = result.content[0].text.split('\n');
  const read = partA[partA.length - 1];
  const words = renderLine(state);
  let text: string;
  if (form.card || form.form === 'line') {
    text = [words, read].join('\n');
  } else if (form.form === 'narrow') {
    let drawing: string[] | null = null;
    try {
      drawing = renderNarrow(state, zoneOf(p)?.zone);
    } catch {
      drawing = null; // a layout bug: the wide picture below instead, never a failed answer
    }
    const plainOnly = partA.filter((line) => line.startsWith('No drawing of the playing surface'));
    text = drawing ? [words, '```text', ...drawing, '```', ...plainOnly, read].join('\n') : [words, ...partA].join('\n');
  } else {
    text = [words, ...(form.charset === 'ascii' ? partA.map(asciiBoxes) : partA)].join('\n');
  }
  return withStart(withText(result, text), state, p, ctx.now());
}

// ---- The wrapper ----

/** The def with Part E's sign-in schemes, top level and in _meta. */
function schemed(def: ToolDef, extra: Partial<ToolDef> = {}): ToolDef {
  return { ...def, ...extra, securitySchemes: OPEN, _meta: { ...(def._meta ?? {}), securitySchemes: OPEN } };
}

function defOf(def: ToolDef): ToolDef {
  if (def.name === 'show_game') {
    const schema = def.inputSchema;
    const props = isObject(schema.properties) ? schema.properties : {};
    return schemed(def, { description: SHOW_DESCRIPTION, inputSchema: { ...schema, properties: { ...props, ...SHOW_ARGS } } });
  }
  if (def.name === 'ask_sports') return schemed(def, { description: `${def.description} ${FAVOURITES_SENTENCE}` });
  return schemed(def);
}

/**
 * A Part A tool with the personal layer. `opts.card: false` is for the show_game that ask_sports runs inside itself:
 * its answer carries no card, so the drawing goes in the text.
 */
export function personalize(tool: Tool, opts: { card?: boolean } = {}): Tool {
  const def = defOf(tool.def);
  const card = opts.card !== false;
  return {
    def,
    async run(args: Record<string, unknown>, ctx: ToolContext): Promise<ToolResult> {
      const given: Json = isObject(args) ? args : {};
      if (def.name === 'show_game') {
        // width and charset are this layer's: checked against the def that names them, then kept from Part A.
        const read = readArgs<Json>(args, def, ctx.now());
        if (!read.ok) return read.result;
        if (isBare(ctx)) {
          const { width: _w, charset: _c, ...rest } = given;
          return tool.run(rest, ctx);
        }
        return show(tool, given, ctx, personal(ctx), card);
      }
      if (isBare(ctx)) return tool.run(args, ctx);
      const p = personal(ctx);
      if (def.name === 'list_games') return slate(tool, given, ctx, p);
      if (def.name === 'get_game') {
        const result = await tool.run(args, ctx);
        return withStart(result, (result.structuredContent as Json | undefined)?.game, p, ctx.now());
      }
      const { args: filled, zone } = zoned(def, given, p);
      return sayZone(await tool.run(zone ? filled : args, ctx), zone);
    },
  };
}
