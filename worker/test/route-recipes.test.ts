// Every usable recorded standings recipe gives a real table, and every pick is within the Reader's contract.
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { pickJson } from '../src/reader/convert.ts';
import { RECIPES, recipeFor, recipeParams, recipeTable } from '../src/route/recipes.ts';
import { fixture, registryFixture } from './route-fixtures.ts';

const registry = registryFixture();

for (const recipe of RECIPES) test(`${recipe.competition} standings: bounded pick and at least three recorded rows`, () => {
  assert.ok(recipe.pick.length <= 240, `${recipe.pick.length} characters`);
  assert.equal(recipeFor(registry, recipe.type, recipe.competition), recipe);
  const body = fixture(`route/recipes/standings-${recipe.competition.toLowerCase().replace(/ /g, '-')}.reply.txt`);
  const picked = recipe.format === 'json' ? JSON.stringify(pickJson(JSON.parse(body), recipe.pick)) : body;
  const table = recipeTable(recipe, picked);
  assert.ok(table && table.rows.length >= 3, recipe.competition);
  assert.deepEqual(table.header, recipe.columns.map((c) => c.label));
  assert.ok(table.rows.every((r) => r.length === table.header.length && r.every((c) => c !== '')), recipe.competition);
});

test('a recipe follows the season clock, and a missing or no-longer-callable endpoint is not used', () => {
  const recipe = RECIPES.find((r) => r.competition === 'MLB')!;
  const cell = { ...recipe };
  assert.equal(recipeParams(cell, Date.parse('2027-01-01T00:00Z')).season, 2026);
  assert.equal(recipeParams(cell, Date.parse('2027-04-01T00:00Z')).season, 2027);
  const missing = { ...registry, byId: new Map(registry.byId) };
  missing.byId.delete(recipe.source);
  assert.equal(recipeFor(missing, 'standings', 'MLB'), null);
});
