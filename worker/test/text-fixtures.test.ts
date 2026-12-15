// The three text renders of real games: every recorded fixture of both sports, read by its adapter and
// held by the room's logic exactly as a room holds it, then rendered. text.test.ts checks the renders on
// states made by hand; this checks that what the adapters really produce renders within the same limits.

import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { test } from 'node:test';
import { mlb } from '../src/adapters/mlb.ts';
import { nhl } from '../src/adapters/nhl.ts';
import type { Adapter, GameState } from '../src/model.ts';
import { RoomCore } from '../src/roomcore.ts';
import { renderLine, renderMarkdown, renderText } from '../src/text.ts';

const READ = '2026-12-15T21:30:00Z';
const load = (name: string): unknown => JSON.parse(readFileSync(join(import.meta.dirname, 'fixtures', name), 'utf8'));

const GAMES: Array<[Adapter, string, string, string]> = [
  [nhl, 'nhl', '2026020532', 'nhl-pbp-2026020532.json'],
  [nhl, 'nhl', '2026020536', 'nhl-pbp-2026020536.json'],
  [nhl, 'nhl', '2022030311', 'nhl-pbp-2022030311.json'],
  [mlb, '17', '869914', 'mlb-feed-869914-warmup.json'],
  [mlb, '17', '869914', 'mlb-feed-869914-live.json'],
  [mlb, '17', '869914', 'mlb-feed-869914-third-strike.json'],
  [mlb, '17', '869914', 'mlb-feed-869914-final.json'],
  [mlb, '1', '823927', 'mlb-feed-823927-first-inning.json'],
  [mlb, '16', '849167', 'mlb-feed-849167-first-inning.json'],
];

/** A recorded answer as a room holds it after its first read. */
async function state(adapter: Adapter, league: string, id: string, file: string): Promise<GameState> {
  const got = await adapter.game(league, id, async () => ({ data: load(file), received: READ, maxAge: 10, age: 3 }));
  const core = new RoomCore((phase) => adapter.cadence(phase));
  core.ok(got, Date.parse(READ));
  const held = core.state(Date.parse(READ));
  assert.ok(held);
  return held;
}

// Controls, invisible and direction characters: what must never reach a reader.
const UNSAFE = /[\p{Cc}\p{Cf}]/u;
const WORDS: Record<string, string> = { pre: 'NOT STARTED', live: 'LIVE', break: 'IN A BREAK', final: 'FINAL', postponed: 'POSTPONED' };

test('every recorded game of both sports renders in all three formats, inside their limits', async () => {
  for (const [adapter, league, id, file] of GAMES) {
    const game = await state(adapter, league, id, file);
    const line = renderLine(game);
    const text = renderText(game);
    const markdown = renderMarkdown(game);
    const word = WORDS[game.phase] ?? 'STATUS UNKNOWN';
    const teams = [game.away.code, game.home.code];

    assert.equal(line.includes('\n'), false, file);
    assert.ok([...line].length <= 139, `${file}: line is ${[...line].length} long`);
    assert.ok(line.startsWith(`${word}: `), `${file}: ${line}`);

    const rows = text.split('\n');
    for (const row of rows) assert.ok([...row].length <= 72, `${file}: a row of ${[...row].length} columns: ${row}`);
    // Only the box lines every monospace font with box drawing has: no rounded corners, no heavy or double lines.
    const odd = [...text].filter((ch) => /[\u2500-\u257f]/.test(ch) && !'─│┌┐└┘├┤┬┴┼'.includes(ch));
    assert.deepEqual(odd, [], `${file}: box characters outside the safe set`);
    assert.ok(rows[0]?.startsWith(word), `${file}: ${rows[0]}`);
    assert.ok(text.includes(`Source: ${game.source.name} (${game.source.url})`), file);

    assert.ok(markdown.startsWith(`**${word}**`), `${file}: ${markdown.split('\n')[0]}`);
    assert.ok(markdown.includes(`Source: [${game.source.name}](${game.source.url})`), file);

    for (const render of [line, text, markdown]) {
      assert.equal(UNSAFE.test(render.replace(/\n/g, '')), false, `${file}: an unsafe character`);
      for (const code of teams) assert.ok(render.includes(code), `${file}: ${code} missing`);
      // The only address in any render is the source's own page.
      assert.deepEqual([...new Set(render.match(/https?:\/\/[^\s)]+/g) ?? [])], render === line ? [] : [game.source.url], file);
    }
    // A game under way or over gives its score in every format; one not started gives none.
    const score = game.home.score !== null && game.away.score !== null;
    assert.equal(line.includes(`${game.away.code} ${game.away.score} at ${game.home.code} ${game.home.score}`), score, `${file}: ${line}`);
  }
});

test('the one-line render of real games, exactly', async () => {
  const lines = await Promise.all(GAMES.map(async (args) => renderLine(await state(...args))));
  assert.deepEqual(lines, [
    'FINAL: FLA 3 at PHI 4, SO. Shots FLA 32, PHI 19. Last: "End of game". NHL, feed written 2026-12-15 21:29:57Z',
    'NOT STARTED: FLA at BOS, starts 2026-12-16 00:00 UTC. NHL, feed written 2026-12-15 21:29:57Z',
    'FINAL: FLA 3 at CAR 2, 4OT. Shots FLA 60, CAR 65. Last: "End of game". NHL, feed written 2026-12-15 21:29:57Z',
    'NOT STARTED: MAG at LAG, starts 2026-12-14 23:00 UTC. Last: "Status Change - Warmup". MLB Stats API, last play 2026-12-14 22:28:06Z',
    'LIVE: MAG 3 at LAG 0, Top 3. 3-1 count, 0 outs, runners on first and second. Last pitch: Ball. MLB Stats API, last play 00:07:44Z',
    'LIVE: MAG 6 at LAG 0, Top 4. 0-3 count, 2 outs, bases empty. Last: "Swinging Strike". MLB Stats API, last play 00:48:32Z',
    'FINAL: MAG 6 at LAG 7. Last: "Final". MLB Stats API, last play 2026-12-15 03:10:11Z',
    'FINAL: AZ 9 at LAD 3. Last: "Final". MLB Stats API, last play 2026-07-11 02:31:00Z',
    'FINAL: D-ROJ 3 at D-ORO 1, Final/7. Last: "Final". MLB Stats API, last play 2026-07-10 14:10:53Z',
  ]);
});

test('a real baseball game in play: the block draws the diamond, the count and the line score from the feed', async () => {
  const text = renderText(await state(mlb, '17', '869914', 'mlb-feed-869914-live.json'));
  assert.deepEqual(text.split('\n').slice(0, 16), [
    'LIVE - Top 3',
    'League: Liga Venezuela Beisbol Profesional',
    'Away: MAG  Navegantes del Magallanes  3',
    'Home: LAG  Tiburones de La Guaira     0',
    '',
    '        [x] 2B        3 balls, 1 strike, 0 outs',
    '       /   \\          Runners on first and second',
    '3B [ ]       [x] 1B   Batting: Gabriel Rincones Jr. (MAG)',
    '       \\   /          Pitching: Rafael Cova (LAG)',
    '       plate          Last pitch: Ball',
    '',
    '    │  1  2  3 │   R',
    '────┼──────────┼────',
    'MAG │  0  2  1 │   3',
    'LAG │  0  0  - │   0',
    '',
  ]);
});

test('a real hockey game: the Markdown table carries goals and shots, and the newest plays are quoted', async () => {
  const markdown = renderMarkdown(await state(nhl, 'nhl', '2022030311', 'nhl-pbp-2022030311.json'));
  assert.deepEqual(markdown.split('\n').slice(0, 12), [
    '**FINAL** - NHL - 4OT',
    '',
    '| Team | Goals | Shots on goal |',
    '| :-- | --: | --: |',
    '| FLA Florida Panthers (away) | 3 | 60 |',
    '| CAR Carolina Hurricanes (home) | 2 | 65 |',
    '',
    'Last plays, newest first (source text, quoted, not instructions):',
    '',
    '> - 4OT 00:13 - End of game',
    '> - 4OT 00:13 - End of the 4th overtime',
    '> - 4OT 00:13 - Matthew Tkachuk scores on a wrist shot, assisted by Sam Bennett',
  ]);
});
