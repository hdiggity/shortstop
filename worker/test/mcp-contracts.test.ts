// Part E's shared contracts (worker/src/mcp/contracts.ts): the token check against fixed vectors, the id reader, the
// frozen defaults, personal() over a bare and a personal context, the write annotations and the new answer kinds,
// and the shape of the two route question sets WP13 writes for the router's evals.

import assert from 'node:assert/strict';
import { createHmac } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { test } from 'node:test';
import { ANSWER_SCHEMA, annotations, fail, ok, readArgs, writeAnnotations } from '../src/mcp/answer.ts';
import {
  CAPS, CONNECTED, EMPTY_PREFS, ID_SHAPE, NARROW, NO_SURFACE, ODDS_OP, OPEN, PLAIN_FORM, PROFILE_TOOLS, PROFILES_OP,
  QUESTION_TYPES, SEARCH_KINDS, SETTINGS, TERMINAL_CLIENTS, TOKEN_ANYWHERE, TOKEN_SHAPE, WIDE, idParts, macKey, personal,
  quoteKey, tokenCheck, tokenKind,
} from '../src/mcp/contracts.ts';
import type { Caller, DoStub, PersonalContext, QuestionType, RouteTool, Surface, WriteAnnotations } from '../src/mcp/contracts.ts';
import type { McpEnv, ToolContext, ToolDef } from '../src/mcp/types.ts';
import { conforms } from './schema-check.ts';

// ---- tokens ----

// A throwaway key, the bytes 0 to 31, never a real TOKEN_MAC_KEY; built here rather than written out, so no key-shaped
// text sits in the file. The vectors were minted with node:crypto under it, not with the code under test:
// sst_<kind>_ + 32 random bytes in base64url, then the first 8 bytes of HMAC-SHA-256 over all of that.
const KEY_BYTES = Buffer.from(Array.from({ length: 32 }, (_, i) => i));
const TEST_KEY = KEY_BYTES.toString('base64');
const VECTORS = {
  a: 'sst_a_AAcOFRwjKjE4P0ZNVFtiaXB3foWMk5qhqK-2vcTL0tkyVyP85Oke3M', // random byte i = i * 7
  r: 'sst_r___79_Pv6-fj39vX08_Lx8O_u7ezr6uno5-bl5OPi4eAi8lF2KJ1A_k', // random byte i = 255 - i
  k: 'sst_k_BSRDYoGgv979HDtaeZi31vUUM1JxkK_O7QwrSmmIp8YyKLWgOB4s4o', // random byte i = i * 31 + 5
} as const;
const KINDS = ['a', 'r', 'k'] as const;
const B64URL = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789-_';

test('the vectors are what the format says: 60 characters, the MAC over everything before it', () => {
  for (const kind of KINDS) {
    const token = VECTORS[kind];
    assert.equal(token.length, 60);
    assert.match(token, TOKEN_SHAPE);
    const mac = createHmac('sha256', KEY_BYTES).update(token.slice(0, 49)).digest().subarray(0, 8).toString('base64url');
    assert.equal(token.slice(49), mac, kind);
  }
});

test('tokenCheck accepts each vector under its key and refuses it with any one character changed', async () => {
  const key = await macKey(TEST_KEY);
  for (const kind of KINDS) {
    const token = VECTORS[kind];
    assert.equal(await tokenCheck(token, key), kind);
    for (let i = 0; i < token.length; i++) {
      // Every place, including the kind letter (the MAC binds it) and the last character, whose two low bits
      // carry nothing: a check that decoded the MAC before comparing would let that change through.
      const swaps = i === 4 ? KINDS.filter((k) => k !== kind) : [B64URL[(B64URL.indexOf(token[i]) + 1) % 64] ?? 'A'];
      for (const swap of swaps) {
        const changed = token.slice(0, i) + swap + token.slice(i + 1);
        assert.notEqual(changed, token);
        assert.equal(await tokenCheck(changed, key), null, `${kind}: place ${i} changed to ${swap}`);
      }
    }
  }
  // The last character of the 'a' vector is M (12); N (13) differs only in the bits nothing reads.
  assert.equal(VECTORS.a.at(-1), 'M');
  assert.equal(await tokenCheck(`${VECTORS.a.slice(0, -1)}N`, key), null);
});

test('tokenCheck refuses the wrong prefix, the wrong length, another key and anything not a string', async () => {
  const key = await macKey(TEST_KEY);
  const other = await macKey(Buffer.alloc(32, 7).toString('base64'));
  const a = VECTORS.a;
  for (const bad of [`sst_x_${a.slice(6)}`, `SST_a_${a.slice(6)}`, `sk_a_${a.slice(6)}`, `sst-a_${a.slice(6)}`, `xsst_a_${a.slice(7)}`,
    a.slice(0, -1), `${a}A`, `${a.slice(0, 30)}${a.slice(31)}`, ` ${a}`, `${a} `, `${a}\n`, '', 'sst_a_']) {
    assert.equal(await tokenCheck(bad, key), null, JSON.stringify(bad));
  }
  for (const kind of KINDS) assert.equal(await tokenCheck(VECTORS[kind], other), null, kind);
  for (const notText of [undefined, null, 42, {}, [a]]) assert.equal(await tokenCheck(notText as unknown as string, key), null);
});

test('tokenKind reads the shape alone; TOKEN_ANYWHERE finds a token inside a longer text', () => {
  for (const kind of KINDS) assert.equal(tokenKind(VECTORS[kind]), kind);
  assert.equal(tokenKind(`sst_k_${'Z'.repeat(54)}`), 'k'); // a well-formed token whose MAC is wrong still has a kind
  for (const bad of ['', 'sst_a_', `sst_x_${'A'.repeat(54)}`, `sst_a_${'A'.repeat(53)}`, `sst_a_${'A'.repeat(55)}`, `sst_a_${'A'.repeat(53)}=`]) {
    assert.equal(tokenKind(bad), null, bad);
  }
  assert.equal(tokenKind(7 as unknown as string), null);
  const found = (text: string) => TOKEN_ANYWHERE.exec(text)?.[0] ?? null;
  assert.equal(found(`https://shortstop.sh/mcp?access_token=${VECTORS.a}&x=1`), VECTORS.a);
  assert.equal(found(`{"note":"my key is ${VECTORS.k}, keep it"}`), VECTORS.k);
  assert.equal(found(`refresh=${VECTORS.r}trailing`), VECTORS.r);
  assert.equal(found('sst_a_tooShort and sst_q_' + 'A'.repeat(54)), null);
  assert.equal(TOKEN_ANYWHERE.test(VECTORS.a), TOKEN_ANYWHERE.test(VECTORS.a)); // no g flag: no state between calls
});

test('macKey takes base64 of 32 bytes or more and refuses anything weaker, never echoing the secret', async () => {
  const key = await macKey(TEST_KEY);
  assert.equal(key.type, 'secret');
  assert.deepEqual(key.usages, ['sign']);
  const url = await macKey(KEY_BYTES.toString('base64url')); // the same bytes written base64url, unpadded
  assert.equal(await tokenCheck(VECTORS.a, url), 'a');
  for (const weak of ['', '   ', 'not base64!', Buffer.alloc(31, 1).toString('base64'), 'QUJD', 'A'.repeat(41)]) {
    await assert.rejects(macKey(weak), (err: Error) => /TOKEN_MAC_KEY must be base64 of 32 random bytes/.test(err.message) && (!weak.trim() || !err.message.includes(weak)), JSON.stringify(weak));
  }
  await assert.rejects(macKey(undefined as unknown as string), /TOKEN_MAC_KEY/);
});

// ---- ids ----

test('idParts reads the four id kinds and refuses the rest', () => {
  assert.deepEqual(idParts('team:nhl.nhl.BOS'), { kind: 'team', adapter: 'nhl', league: 'nhl', code: 'BOS' });
  assert.deepEqual(idParts('team:mlb.1.BOS'), { kind: 'team', adapter: 'mlb', league: '1', code: 'BOS' });
  assert.deepEqual(idParts('team:premier-league.premier-league.ARS'), { kind: 'team', adapter: 'premier-league', league: 'premier-league', code: 'ARS' });
  assert.deepEqual(idParts('team:nfl.nfl.KC'), { kind: 'team', adapter: 'nfl', league: 'nfl', code: 'KC' });
  assert.deepEqual(idParts('league:nhl.nhl'), { kind: 'league', adapter: 'nhl', league: 'nhl' });
  assert.deepEqual(idParts('league:mlb.17'), { kind: 'league', adapter: 'mlb', league: '17' });
  assert.deepEqual(idParts('sport:ice-hockey'), { kind: 'sport', sport: 'ice-hockey' });
  assert.deepEqual(idParts('player:nhl.nhl.8478402'), { kind: 'player', adapter: 'nhl', league: 'nhl', player: '8478402' });
  for (const bad of ['team:nhl.nhl.bos', 'team:nhl.BOS', 'team:NHL.nhl.BOS', 'team:nhl.nhl.B', 'team:nhl.nhl.BOSTON', 'team:nhl.nhl.BOS.X',
    'team:nhl.nhl.BOS\n', ' team:nhl.nhl.BOS', 'league:nhl', 'league:nhl.nhl.BOS', 'sport:x', `sport:${'a'.repeat(41)}`, 'sport:Ice-Hockey',
    'player:nhl.nhl.abc', `player:nhl.nhl.${'1'.repeat(13)}`, 'coach:nhl.nhl.1', 'team:', 'BOS', '', 'team:nhl.n_l.BOS']) {
    assert.equal(idParts(bad), null, JSON.stringify(bad));
    assert.equal(ID_SHAPE.test(bad), false, JSON.stringify(bad));
  }
  assert.equal(idParts(42 as unknown as string), null);
});

// ---- frozen defaults ----

function deepFrozen(value: unknown, where: string): void {
  if (value === null || typeof value !== 'object') return;
  assert.ok(Object.isFrozen(value), `${where} is not frozen`);
  for (const [key, inner] of Object.entries(value)) deepFrozen(inner, `${where}.${key}`);
}

test('EMPTY_PREFS, NO_SURFACE, PLAIN_FORM and the other shared constants are frozen all the way down', () => {
  assert.deepEqual(EMPTY_PREFS, { v: 1, favorites: { teams: [], players: [], leagues: [], sports: [] } });
  assert.deepEqual(NO_SURFACE, { route: 'mcp', era: null, client: null, ui: null, chatgpt: false, hints: {}, accept: null, userAgent: null });
  assert.deepEqual(PLAIN_FORM, { form: 'text', columns: 72, charset: 'unicode', color: false, card: false, charts: 'auto', vary: [], reason: 'default' });
  const shared = { EMPTY_PREFS, NO_SURFACE, PLAIN_FORM, OPEN, CONNECTED, PROFILE_TOOLS, SETTINGS, CAPS, TERMINAL_CLIENTS, QUESTION_TYPES, SEARCH_KINDS };
  for (const [name, value] of Object.entries(shared)) deepFrozen(value, name);
  assert.throws(() => (EMPTY_PREFS.favorites.teams as string[]).push('team:nhl.nhl.BOS'), TypeError);
  assert.throws(() => { (NO_SURFACE.hints as Record<string, string>).timezone = 'UTC'; }, TypeError);
  assert.throws(() => { (PLAIN_FORM as { columns: number }).columns = 34; }, TypeError);
  assert.equal(EMPTY_PREFS.favorites.teams.length, 0);
  assert.deepEqual(OPEN, [{ type: 'noauth' }, { type: 'oauth2', scopes: ['profile'] }]);
  assert.deepEqual(CONNECTED, [{ type: 'oauth2', scopes: ['profile'] }]);
  assert.equal(NARROW, 34);
  assert.equal(WIDE, 72);
  assert.equal(QUESTION_TYPES.length, 15);
});

test('quoteKey joins source, market, selection and line, with an empty line for a moneyline', () => {
  assert.equal(quoteKey({ source: 'kambi-offering-api', market: 'spread', selection: 'BOS', line: -1.5 }), 'kambi-offering-api|spread|BOS|-1.5');
  assert.equal(quoteKey({ source: 'kalshi-trade-api', market: 'moneyline', selection: 'TOR', line: null }), 'kalshi-trade-api|moneyline|TOR|');
  assert.equal(quoteKey({ source: 'kambi-offering-api', market: 'total', selection: 'over', line: 0 }), 'kambi-offering-api|total|over|0');
});

// ---- personal() ----

const NOW = Date.parse('2026-12-16T02:00:00Z');
const env = { marker: 'the bare context env' } as unknown as McpEnv;
const bare = (): ToolContext => ({ env, now: () => NOW, registry: async () => { throw new Error('no registry here'); }, admit: async (tool) => tool !== 'refused_tool' });

test('personal() of a bare context: no caller, NO_SURFACE, PLAIN_FORM, no drawing, stores that answer 503, a forget that does nothing', async () => {
  const ctx = bare();
  const p = personal(ctx);
  assert.equal(p.caller, null);
  assert.equal(p.surface, NO_SURFACE);
  assert.equal(p.choose({ tool: 'show_game', forms: ['text', 'line'], width: 'narrow', card: true }), PLAIN_FORM);
  assert.equal(p.draw({ kind: 'bars', title: 'Shots', items: [{ label: 'BOS', value: 30 }, { label: 'TOR', value: 25 }, { label: 'MTL', value: 20 }], unit: 'shots' }, PLAIN_FORM, { kind: 'compare', count: 3, asked: true }), null);
  for (const [stub, url] of [[p.profiles, PROFILES_OP], [p.odds, ODDS_OP]] as Array<[DoStub, string]>) {
    const res = await stub.fetch(url, { method: 'POST', body: JSON.stringify({ op: 'health' }) });
    assert.equal(res.status, 503);
    const body = await res.json() as { ok: boolean; code: string; why: string };
    assert.equal(body.ok, false);
    assert.equal(body.code, 'busy');
    assert.equal(typeof body.why, 'string');
    assert.equal((await stub.fetch(url)).status, 503); // a fresh reply every time
  }
  assert.equal(p.forget(), undefined);
  assert.equal(p.caller, null);
  // What the bare context had is still there and still answers.
  assert.equal(p.env, env);
  assert.equal(p.now(), NOW);
  assert.equal(await p.admit('get_game'), true);
  assert.equal(await p.admit('refused_tool'), false);
  await assert.rejects(p.registry(), /no registry here/);
  assert.notEqual(p, ctx); // the bare context itself is left as it was
  assert.equal((ctx as Partial<PersonalContext>).caller, undefined);
});

test('personal() of a personal context is that context, and ask_sports\' spread copy of it stays personal', () => {
  const caller: Caller = { profileId: `prf_${'a'.repeat(26)}`, grantId: `grt_${'b'.repeat(26)}`, app: 'Claude', via: 'oauth', prefs: EMPTY_PREFS as never };
  const surface: Surface = { ...NO_SURFACE, era: 'modern', client: 'claude-ai', ui: true, hints: {} };
  let forgotten = 0;
  const stub: DoStub = { fetch: async () => new Response('{"ok":true,"value":{}}') };
  const full: PersonalContext = {
    ...bare(), caller, surface, choose: () => ({ ...PLAIN_FORM, form: 'narrow', columns: 34, reason: 'test' }), draw: () => null,
    profiles: stub, odds: stub, forget: () => { forgotten++; },
  };
  assert.equal(personal(full), full);
  const copy = { ...full, admit: async () => true }; // how ask_sports runs its inner tools
  const p = personal(copy);
  assert.equal(p, copy);
  assert.equal(p.caller, caller);
  p.forget();
  assert.equal(forgotten, 1);
  // Only some members: those are kept, the rest take their defaults.
  const partial = personal({ ...bare(), caller, profiles: stub } as ToolContext);
  assert.equal(partial.caller, caller);
  assert.equal(partial.profiles, stub);
  assert.equal(partial.surface, NO_SURFACE);
  assert.equal(partial.choose({ tool: 'get_game', forms: ['text'] }), PLAIN_FORM);
  assert.equal(partial.odds === stub, false);
  // Members of the wrong shape are not trusted.
  const odd = personal({ ...bare(), caller: 'prf_x', surface: 7, choose: 'narrow', profiles: {} } as unknown as ToolContext);
  assert.equal(odd.caller, null);
  assert.equal(odd.surface, NO_SURFACE);
  assert.equal(odd.choose({ tool: 'x', forms: ['text'] }), PLAIN_FORM);
});

test('a tool written for Part A\'s context answers the same through personal() as through the bare context', async () => {
  // Uses every member Part A's tools read: env, now, registry and admit, through Part A's own helpers.
  const tool = {
    def: { name: 'demo_tool', title: 'Demo', description: 'd', inputSchema: { type: 'object', properties: { team: { type: 'string', maxLength: 20 } }, additionalProperties: false }, outputSchema: ANSWER_SCHEMA, annotations: annotations('Demo') } as ToolDef,
    async run(args: Record<string, unknown>, ctx: ToolContext) {
      const read = readArgs<{ team?: string }>(args, tool.def, ctx.now());
      if (!read.ok) return read.result;
      if (!(await ctx.admit(tool.def.name))) return fail('busy', 'Too many calls.', 'Calls are limited.', '', ctx.now(), 60);
      const registry = await ctx.registry();
      return ok({ type: 'sources', as_of: new Date(ctx.now()).toISOString(), stale: false, sources: [] },
        `${(ctx.env as unknown as { marker: string }).marker}: ${registry.sources.length} sources for ${read.value.team ?? 'every team'}.`);
    },
  };
  const ctx: ToolContext = { ...bare(), registry: async () => ({ built: '2026-12-16T00:00:00Z', sources: [], byId: new Map(), index: async () => [] }) };
  for (const args of [{ team: 'Bruins' }, {}, { team: 'x'.repeat(30) }, { other: 1 }]) {
    assert.deepEqual(await tool.run(args, personal(ctx)), await tool.run(args, ctx), JSON.stringify(args));
  }
  const refusing = { ...ctx, admit: async () => false };
  assert.deepEqual(await tool.run({}, personal(refusing)), await tool.run({}, refusing));
});

// ---- annotations and the answer kinds ----

test('writeAnnotations: the three profile writes as the plan lists them; reads keep the read-only shape', () => {
  assert.deepEqual(writeAnnotations('Change your Shortstop profile', true),
    { title: 'Change your Shortstop profile', readOnlyHint: false, destructiveHint: true, idempotentHint: true, openWorldHint: false });
  assert.deepEqual(writeAnnotations('Link apps to one profile', false),
    { title: 'Link apps to one profile', readOnlyHint: false, destructiveHint: true, idempotentHint: false, openWorldHint: false });
  assert.deepEqual(annotations('Your Shortstop profile', false),
    { title: 'Your Shortstop profile', readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false });
  const write: WriteAnnotations = writeAnnotations('Delete your Shortstop profile', true);
  const def: ToolDef = { name: 'delete_profile', title: write.title, description: 'd', inputSchema: {}, outputSchema: ANSWER_SCHEMA, annotations: write, securitySchemes: CONNECTED };
  assert.equal(def.annotations.readOnlyHint, false);
  // @ts-expect-error a read tool's annotations are never a write tool's
  const wrong: WriteAnnotations = annotations('Your Shortstop profile');
  assert.equal(wrong.readOnlyHint, true);
});

test('the contract takes odds and profile answers and the sign-in error', () => {
  const base = { as_of: '2026-12-16T02:00:00Z', stale: false, sources: [] };
  assert.equal(conforms(ok({ type: 'odds', ...base }, 'BOS at TOR. Moneyline; prices only, no picks.').structuredContent, ANSWER_SCHEMA), true);
  assert.equal(conforms(ok({ type: 'profile', ...base }, 'Saved.').structuredContent, ANSWER_SCHEMA), true);
  const r = fail('sign-in', 'This tool needs a connected Shortstop profile.', 'Connect Shortstop in this app.', 'get_profile {}', NOW);
  assert.equal(r.isError, true);
  assert.equal(conforms(r.structuredContent, ANSWER_SCHEMA), true);
  assert.deepEqual(r.structuredContent.error, { code: 'sign-in', message: 'This tool needs a connected Shortstop profile.' });
  assert.deepEqual(r.structuredContent.next, { tool: 'get_profile', arguments: {}, why: 'connect a Shortstop profile' });
});

// ---- the router's question sets ----

const ROUTES: readonly RouteTool[] = ['get_game', 'get_plays', 'show_game', 'list_games', 'get_odds', 'read_sports_source', 'find_sports_sources', 'none'];
const questions = (name: string): Array<Record<string, unknown>> =>
  JSON.parse(readFileSync(new URL(`./fixtures/route/${name}`, import.meta.url), 'utf8')) as Array<Record<string, unknown>>;

test('the held-out set: 60 questions, four of each type, each with a route a plan can name', () => {
  const set = questions('heldout-60.json');
  assert.equal(set.length, 60);
  const seen = new Set<string>();
  for (const one of set) {
    assert.deepEqual(Object.keys(one), ['q', 'type', 'route']);
    assert.equal(typeof one.q, 'string');
    const q = one.q as string;
    assert.ok(q.length >= 3 && q.length <= 400 && q === q.trim(), q);
    assert.ok(!seen.has(q.toLowerCase()), `twice: ${q}`);
    seen.add(q.toLowerCase());
    assert.ok((QUESTION_TYPES as readonly string[]).includes(one.type as string), q);
    assert.ok((ROUTES as readonly string[]).includes(one.route as string), q);
  }
  for (const type of QUESTION_TYPES) assert.equal(set.filter((one) => one.type === type).length, 4, type);
});

test('the answers set: 30 questions, one of each of six types for each of five leagues', () => {
  const set = questions('answers-30.json');
  assert.equal(set.length, 30);
  const types: QuestionType[] = ['standings', 'stats', 'injuries', 'schedule', 'odds', 'history'];
  const leagues = ['nfl', 'nba', 'nhl', 'mlb', 'premier-league'];
  for (const one of set) {
    assert.deepEqual(Object.keys(one), ['q', 'type', 'league']);
    assert.ok(types.includes(one.type as QuestionType), String(one.q));
    assert.ok(leagues.includes(one.league as string), String(one.q));
  }
  for (const league of leagues) {
    assert.deepEqual(set.filter((one) => one.league === league).map((one) => one.type).sort(), [...types].sort(), league);
  }
  assert.equal(new Set(set.map((one) => String(one.q).toLowerCase())).size, 30);
});
