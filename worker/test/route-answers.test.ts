// Thirty independently written league checks: a correctly classified question must still reach the right league.
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { plan } from '../src/route/router.ts';
import { competitionKeys, coverageCell, listsCompetition, typeFit } from '../src/route/coverage.ts';
import type { QuestionType } from '../src/mcp/contracts.ts';
import { load, NOW, registryFixture } from './route-fixtures.ts';

const registry = registryFixture();
const leagues: Record<string, string> = { nfl: 'NFL', nba: 'NBA', nhl: 'NHL', mlb: 'MLB', 'premier-league': 'Premier League' };
const rows = load<Array<{ q: string; type: QuestionType; league: string }>>('route/answers-30.json');

test('all thirty answers choose the asked league and an endpoint that fits, or say the snapshot has none', () => {
  assert.equal(rows.length, 30);
  for (const row of rows) {
    const got = plan(row.q, { prefs: null, registry, teams: [], now: NOW });
    assert.equal(got.type, row.type, row.q);
    if (got.tool === 'get_odds') { assert.equal(got.arguments.league, row.league, row.q); continue; }
    if (got.tool === 'list_games' || got.tool === 'get_game' || got.tool === 'get_plays') {
      assert.ok(['nhl', 'mlb'].includes(row.league), row.q);
      continue;
    }
    if (got.tool === 'find_sports_sources') {
      assert.ok(coverageCell(registry, row.type, { competition: leagues[row.league] }).cannot, row.q);
      continue;
    }
    assert.equal(got.tool, 'read_sports_source', row.q);
    const src = registry.byId.get(String(got.arguments.source))!;
    const ep = src.endpoints.find((e) => e.name === got.arguments.endpoint)!;
    assert.ok(!src.competitions.length || listsCompetition(src, competitionKeys(leagues[row.league])), `${row.q}: ${src.id}`);
    assert.ok(typeFit(ep, row.type, got.futures), `${row.q}: ${ep.name}`);
  }
});
