// The narrow game form against 9 states the real adapters and room logic made from recorded feeds (made once, kept in
// fixtures/narrow/ with their recorded renders), plus a live hockey game made by hand from a recorded final, since no
// live hockey game was recorded. Hostile text goes into every slot the form fills.

import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { test } from 'node:test';
import type { GameState } from '../src/model.ts';
import { renderText } from '../src/text.ts';
import { NARROW_LINES, renderNarrow, slot } from '../src/viz/game.ts';

const DIR = join(import.meta.dirname, 'fixtures', 'narrow');
const NAMES = [
  'nhl-pbp-2026020532', 'nhl-pbp-2026020536', 'nhl-pbp-2022030311',
  'mlb-feed-869914-warmup', 'mlb-feed-869914-live', 'mlb-feed-869914-third-strike', 'mlb-feed-869914-final',
  'mlb-feed-823927-first-inning', 'mlb-feed-849167-first-inning',
];
const state = (name: string): GameState => JSON.parse(readFileSync(join(DIR, `${name}.json`), 'utf8')) as GameState;
const recorded = (name: string): string => readFileSync(join(DIR, `${name}.txt`), 'utf8').replace(/\n$/, '');
const block = (s: GameState, zone?: string) => renderNarrow(s, zone).join('\n');

/** The recorded Florida at Philadelphia final, made live in overtime with Philadelphia on a 5-on-4 power play. */
function liveHockey(): GameState {
  const s = structuredClone(state('nhl-pbp-2026020532'));
  Object.assign(s, { phase: 'live', period: 'OT', clock: '3:21', clockSeconds: 201, clockRunning: true });
  Object.assign(s.situation as object, { strength: '5v4', powerPlay: 'home', emptyNet: null });
  return s;
}

/** Every line at most 34 columns of printable ASCII, at most 24 lines, and nothing that could close a fence. */
function inGrid(lines: string[], label: string) {
  assert.ok(lines.length <= NARROW_LINES, `${label}: ${lines.length} lines`);
  for (const line of lines) {
    assert.match(line, /^[\x20-\x7e]*$/, `${label}: not printable ASCII: ${JSON.stringify(line)}`);
    assert.ok(line.length <= 34, `${label}: ${line.length} columns: ${line}`);
    assert.equal(line, line.trimEnd(), `${label}: trailing space`);
  }
  assert.ok(!lines.join('\n').includes('`'), `${label}: a backtick could close the fence`);
}

test('the 9 recorded games render exactly as recorded, inside the grid', () => {
  for (const name of NAMES) {
    const lines = renderNarrow(state(name));
    assert.equal(lines.join('\n'), recorded(name), name);
    inGrid(lines, name);
  }
  inGrid(renderNarrow(liveHockey()), 'live hockey');
});

test('the narrow form draws the field: the diamond with the count in a live baseball game', () => {
  const b = block(state('mlb-feed-869914-live'));
  assert.match(b, /^ {8}\[[ x]\] 2B/m);
  assert.match(b, /^3B \[[ x]\] {7}\[[ x]\] 1B/m);
  assert.match(b, /plate/);
  assert.match(b, /\d balls?$/m);
  assert.match(b, /\d strikes?$/m);
  assert.match(b, /\d outs?$/m);
  assert.doesNotMatch(b, /\b0 out\b|\b2 out\b/, 'outs read as a plural');
  assert.match(b, /^Batting: /m);
  assert.match(b, /^Pitching: /m);
  assert.match(b, /^ +1 +2 +3 +R$/m, 'the line score');
});

test('the narrow form draws the rink with the newest shots, and names strength visitors first', () => {
  const b = block(liveHockey());
  assert.match(b, /^\+<- FLA -+\+-+ PHI ->\+$/m, 'the top edge says which way each team attacks');
  assert.match(b, /^\+-{15}\+-{15}\+$/m, 'the bottom edge');
  assert.match(b, /^Newest \d marked(, \d hidden)?$/m, 'says how many marks are drawn and how many are covered');
  assert.match(b, /^\| +\[.*\] +\|$/m, 'both nets on the middle row');
  assert.match(b, /^a\/A FLA shot\/goal, \d+ on goal$/m);
  assert.match(b, /^h\/H PHI shot\/goal, \d+ on goal$/m);
  assert.match(b, /^LIVE  OT, clock 3:21$/m, 'the period as the source gives it');
  assert.match(b, /^Skaters: FLA 4, PHI 5$/m);
  assert.match(b, /^Power play: PHI$/m);
  assert.doesNotMatch(b, /POT|5v4|\(5v4\)/, 'no "POT", and no bare home-first count');
});

test('the score sits next to the code, so a block cut on a narrow phone keeps it', () => {
  const b = block(liveHockey());
  assert.match(b, /^FLA {2}3 {2}Florida Panthers$/m);
  assert.match(b, /^PHI {2}4 {2}Philadelphia Flyers$/m);
});

test('team codes keep up to five columns and are never cut to "..."', () => {
  const b = block(state('mlb-feed-849167-first-inning'));
  assert.match(b, /^D-ROJ /m);
  assert.match(b, /^D-ORO /m);
  assert.doesNotMatch(b, /^\.\.\./m);
});

test('a start carries its date, and the last line says what its time is', () => {
  const s = state('nhl-pbp-2026020536');
  const b = block(s);
  assert.match(b, /^NOT STARTED$/m);
  assert.match(b, /^Starts 2026-12-16 00:00 UTC$/m);
  assert.match(b, /^Source: NHL\nFeed written 2026-12-15 21:29 UTC$/m, 'the feed stamp, not the check');
  assert.match(block(state('mlb-feed-869914-live')), /^MLB Stats API, last play 00:07 UTC$/m, 'the newest play, not the check; no date while under way');
  assert.match(b, /^FLA {2}Florida Panthers$/m, 'no score column before the start');
  const unknown = structuredClone(s);
  unknown.lag = { basis: 'none', seconds: null };
  assert.match(block(unknown), /^NHL, checked 2026-12-15 21:30 UTC$/m, 'only the check time when the feed dates nothing');
});

test('the start prints in the zone given, with the zone named, and in UTC when the zone is not one', () => {
  const s = state('nhl-pbp-2026020536');
  assert.match(block(s, 'America/New_York'), /^Starts 2026-12-15 19:00 EST$/m);
  assert.match(block(s, 'Europe/Paris'), /^Starts 2026-12-16 01:00 GMT\+1$/m);
  assert.match(block(s, 'Not/AZone'), /^Starts 2026-12-16 00:00 UTC$/m);
  assert.match(block(s, '`rm -rf`'), /^Starts 2026-12-16 00:00 UTC$/m);
  // A postponed game's longer words leave no room for a long zone name: UTC, never a cut time.
  const postponed = { ...structuredClone(s), phase: 'postponed' as const };
  assert.match(block(postponed, 'Asia/Kolkata'), /^Was to start 2026-12-16 00:00 UTC$/m);
  assert.match(block(postponed, 'America/New_York'), /^Was to start 2026-12-15 19:00 EST$/m);
  // The source's own times stay in UTC.
  assert.match(block(s, 'America/New_York'), /^Feed written 2026-12-15 21:29 UTC$/m);
  inGrid(renderNarrow(s, 'Asia/Kolkata'), 'Kolkata');
});

test('old data says so before anything else', () => {
  const s = structuredClone(state('mlb-feed-869914-live'));
  s.stale = true;
  const lines = renderNarrow(s);
  assert.equal(lines[0], 'OLD DATA: source not answering');
  assert.match(lines[1], /^LIVE when last read/);
});

const HOSTILE = [
  'Evil ```\n\x1b[31mTeam \u{1F3D2} https://bad.example/x',
  '`X`',
  'Goal ``` </code> \u{202e}flip www.bad.example $500 and $1000',
  '\u{200b}\u{2066}zero\u{2069}width\u{fe0f} ⠀⠀ braille',
  '东京ヤクルトスワローズ東京ヤクルト',
  'Ünïcödé Mönträl Çanadiens ßtraße Øster æble',
  'x'.repeat(3000),
  '\t\r\n\v\f',
  '[link](javascript:alert(1)) <script>alert(1)</script>',
];

test('hostile feed text in every slot stays inside its slot and inside the grid', () => {
  for (const [i, bad] of HOSTILE.entries()) {
    for (const base of [liveHockey(), state('mlb-feed-869914-live'), state('nhl-pbp-2026020536')]) {
      const s = structuredClone(base);
      s.away.name = bad;
      s.home.name = bad;
      s.away.code = bad;
      s.home.code = `${bad}\``;
      s.period = bad;
      s.clock = bad;
      s.source = { ...s.source, name: bad };
      if (s.events.length) s.events[s.events.length - 1].text = bad;
      const sit = s.situation as unknown as Record<string, unknown> | null;
      if (sit?.kind === 'baseball') Object.assign(sit, { batter: bad, pitcher: bad });
      if (sit?.kind === 'ice-hockey') Object.assign(sit, { strength: bad, powerPlay: bad, emptyNet: bad });
      const lines = renderNarrow(s);
      inGrid(lines, `hostile ${i} in ${base.key}`);
      const b = lines.join('\n');
      // Inside the fence a scheme with no address (javascript:) is inert text, as in Part A's own renders.
      assert.doesNotMatch(b, /https?:|www\./i, `hostile ${i}: a link`);
      assert.ok(!/\x1b|\u{202e}|\u{1F3D2}/u.test(b), `hostile ${i}`);
      // The code slot keeps five columns at most, so the score still sits beside it.
      const teamRows = lines.filter((line) => /^\S{1,5}( {2}|$)/.test(line));
      assert.ok(teamRows.length >= 2, `hostile ${i}: team rows ${JSON.stringify(lines)}`);
    }
  }
  assert.equal(slot('Montréal Canadiens', 34), 'Montreal Canadiens', 'accents fold, letters stay');
  assert.equal(slot('Øster “quoted” — dash…', 34), 'Oster "quoted" - dash...');
  assert.equal(slot('東京ヤクルト', 34), '?', 'a run of letters ASCII cannot spell is one mark');
  assert.equal(slot('x'.repeat(50), 10), 'xxxxxxx...');
  assert.equal(slot('a ``` b', 34), "a ''' b");
  assert.equal(slot(null, 10), '');
});

test('a game with everything at once still fits 24 lines, keeping the scoreboard, the field and the source', () => {
  const s = liveHockey();
  s.stale = true;
  s.clockRunning = false;
  Object.assign(s.situation as object, { strength: '5v3', powerPlay: 'home', emptyNet: 'away' });
  s.events[s.events.length - 1].text = 'A long play by play sentence that runs on well past two narrow lines of text in this form '.repeat(3);
  const lines = renderNarrow(s);
  inGrid(lines, 'everything');
  assert.equal(lines[0], 'OLD DATA: source not answering');
  assert.match(lines.join('\n'), /^\+<- FLA -+\+-+ PHI ->\+$/m);
  assert.match(lines.join('\n'), /^Skaters: FLA 3, PHI 5$/m);
  assert.match(lines.join('\n'), /^Power play: PHI\. Empty net: FLA$/m, 'two facts share a line when they fit');
  assert.match(lines[lines.length - 1], /UTC$/);
  // The same game with the last play: it shrinks before anything else goes.
  assert.ok(lines.some((line) => line.startsWith('Last: ')), 'the last play kept on one line');
});

test('a sport with no field drawn gets the scoreboard, the last play and the source', () => {
  const s = structuredClone(state('mlb-feed-869914-live'));
  (s as { sport: string }).sport = 'basketball';
  s.situation = { kind: 'basketball', possession: 'home', fouls: null, timeouts: null };
  const lines = renderNarrow(s);
  inGrid(lines, 'basketball');
  assert.doesNotMatch(lines.join('\n'), /plate|\+<-/);
  assert.match(lines.join('\n'), /^Last: /m);
});

test("Part A's wide text, the form a terminal gets, is the narrow form's reference for the same game", () => {
  // Both name the same score, status and source for every recorded game, so the two forms never disagree.
  for (const name of NAMES) {
    const s = state(name);
    const wide = renderText(s);
    const narrow = block(s);
    for (const side of ['away', 'home'] as const) {
      const score = s[side].score;
      if (typeof score === 'number') assert.ok(wide.includes(String(score)) && narrow.includes(` ${score} `), `${name} ${side}`);
    }
    assert.ok(narrow.includes(s.source.name), name);
  }
});
