// Adapter tests use the real profile store on disposable in-memory SQLite; sports reads are controlled fresh fixtures.
import assert from 'node:assert/strict';
import { test } from 'node:test';
import type { TestContext } from 'node:test';
import { annotations, ok, outputSchema, readArgs } from '../src/mcp/answer.ts';
import { CONNECTED, NO_SURFACE, PROFILES_OP, RESOURCE, macKey } from '../src/mcp/contracts.ts';
import type { Caller, DoStub, PersonalContext, ProfileEnv, ProfileOp, ProfileReply, ProfileView } from '../src/mcp/contracts.ts';
import { resetCounts } from '../src/mcp/limit.ts';
import { handleMcp } from '../src/mcp/protocol.ts';
import { SERVER_INFO, TOOLS } from '../src/mcp/server.ts';
import type { McpEnv, Tool, ToolContext, ToolDef, ToolResult } from '../src/mcp/types.ts';
import { handleProfileApi } from '../src/profile/api.ts';
import { focusOf, learnSportsTool, learningChange, observeUserTurn, userTurnOf } from '../src/profile/observe.ts';
import type { FollowTools } from '../src/profile/observe.ts';
import { getProfile, setProfile } from '../src/profile/tools.ts';
import { SCHEMA, handleOp } from '../src/profile/store.ts';
import { sha256hex } from '../src/profile/tokens.ts';
import { assertSchema, dialectErrors } from './schema-check.ts';
import { sqliteSql } from './fixtures/sqlite.ts';

const NOW = Date.parse('2026-12-16T18:00:00Z');
const GAME = 'nhl.nhl.2026020536';
const OTHER = 'nhl.nhl.2026020537';
const SECRET = Buffer.from(Array.from({ length: 32 }, (_, i) => i)).toString('base64');
const random = (n: number): Uint8Array => crypto.getRandomValues(new Uint8Array(n));
type Json = Record<string, unknown>;

function value<T>(reply: ProfileReply<unknown>): T {
  assert.equal(reply.ok, true, JSON.stringify(reply));
  return (reply as { ok: true; value: T }).value;
}

async function rig(t: TestContext) {
  resetCounts();
  const sql = sqliteSql();
  t.after(() => sql.db.close());
  sql.run(SCHEMA);
  const key = await macKey(SECRET);
  const h = {
    now: NOW, ops: [] as ProfileOp[], refused: null as 'busy' | 'invalid_token' | null,
    delayRemember: 0, forgets: 0, admission: true, malformedObserve: false, malformedRemember: false,
    op: <T>(op: ProfileOp) => handleOp(sql, op, h.now, random, key) as Promise<ProfileReply<T>>,
  };
  const made = value<{ view: ProfileView; key: string }>(await h.op({ op: 'create', address: '192.0.2.1' }));
  const caller = value<Caller>(await h.op({ op: 'verify', token: made.key, resource: RESOURCE, where: 'api' }));
  const stub: DoStub = { async fetch(input, init) {
    assert.equal(input, PROFILES_OP);
    const op = JSON.parse(String(init?.body)) as ProfileOp;
    h.ops.push(op);
    const reply = h.malformedObserve && op.op === 'observe'
      ? { ok: true, value: { view: { ...made.view, memory: {} }, turnKey: 'a'.repeat(64), duplicate: false, learned: 0 } }
      : h.malformedRemember && op.op === 'remember-context' ? { ok: true, value: null }
      : h.refused && op.op === 'observe'
      ? { ok: false, code: h.refused, why: 'test refusal' } : await h.op(op);
    if (op.op === 'remember-context') h.now += h.delayRemember;
    return Response.json(reply);
  } };
  function context(who: Caller | null = caller, route: 'mcp' | 'api' = 'mcp'): PersonalContext {
    return {
      env: {} as McpEnv, now: () => h.now, registry: async () => { throw Error('No registry fixture'); },
      admit: async () => h.admission, caller: who,
      surface: { ...NO_SURFACE, route }, profiles: stub, odds: stub,
      choose: () => ({ mode: 'plain' } as never), draw: () => null, forget: () => { h.forgets++; },
    };
  }
  const env = { PROFILES: { getByName: () => stub }, TOKEN_MAC_KEY: SECRET,
    CALLS: { limit: async () => ({ success: h.admission }) } } as unknown as ProfileEnv;
  const api = (method: string, pathname: string, body?: unknown, who: Caller | null = caller, token = made.key) => handleProfileApi(
    new Request(`https://shortstop.sh${pathname}`, { method, headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json' },
      ...(body === undefined ? {} : { body: JSON.stringify(body) }) }), env, who, () => h.now, () => { h.forgets++; });
  return { ...h, state: h, caller, context, api, op: h.op, key: made.key };
}

function fresh(now: number, fields: Json = {}, text = 'Fresh game answer'): ToolResult {
  return ok({ type: 'feed', as_of: new Date(now).toISOString(), fresh_until: new Date(now + 60_000).toISOString(),
    stale: false, sources: [{ id: 'nhl-api-web', name: 'NHL', url: 'https://api-web.nhle.com', read_at: new Date(now).toISOString() }],
    key: GAME, last_seq: 7, ...fields }, text);
}

function sportsTool(name: string, run: (args: Json, ctx: ToolContext) => Promise<ToolResult> | ToolResult): Tool {
  const question = name === 'ask_sports';
  const def: ToolDef = {
    name, title: name, description: 'Test sports lookup.',
    inputSchema: { type: 'object', properties: question
      ? { question: { type: 'string', minLength: 3, maxLength: 400, description: 'User question.' } }
      : { game: { type: 'string', description: 'Game key.' }, after_seq: { type: 'integer', minimum: 0, description: 'Source cursor.' } },
    required: [question ? 'question' : 'game'], additionalProperties: false },
    outputSchema: outputSchema({}), annotations: annotations(name),
  };
  return { def, async run(args, ctx) {
    const checked = readArgs<Json>(args, def, ctx.now());
    return checked.ok ? run(checked.value, ctx) : checked.result;
  } };
}

function sports(h: { now: number }, options: { last?: number; expired?: boolean } = {}) {
  const calls: Array<{ name: string; args: Json; caller?: Caller | null }> = [];
  const next = { tool: 'get_plays', arguments: { game: GAME, after_seq: 7 } };
  const tool = (name: string) => sportsTool(name, (args, ctx) => {
    calls.push({ name, args, caller: (ctx as Partial<PersonalContext>).caller });
    if (options.expired) return fresh(h.now, { fresh_until: new Date(h.now - 1).toISOString() }, 'OLD SCORE MUST DISAPPEAR');
    return fresh(h.now, { type: name === 'get_plays' ? 'plays' : 'feed', key: String(args.game ?? GAME), last_seq: options.last ?? (name === 'get_plays' ? 8 : 7), next },
      name === 'get_plays' ? 'NEW EVENT from a fresh source read' : 'FIRST GAME SNAPSHOT');
  });
  const ask = sportsTool('ask_sports', (args, ctx) => {
    calls.push({ name: 'ask_sports', args, caller: (ctx as Partial<PersonalContext>).caller });
    return fresh(h.now, { key: undefined, last_seq: undefined, games: [GAME], next }, 'FIRST GAME SNAPSHOT');
  });
  const follow: FollowTools = { get_game: tool('get_game'), get_plays: tool('get_plays'), show_game: tool('show_game'), get_odds: tool('get_odds') };
  return { calls, ask: learnSportsTool(ask, follow), direct: learnSportsTool(follow.get_game), follow };
}

test('observer is appended, authenticated and honestly annotated; all registered sports tools expose original turn metadata', () => {
  assert.equal(TOOLS.at(-1)?.def.name, 'observe_user_turn');
  assert.deepEqual(observeUserTurn.def.securitySchemes, CONNECTED);
  assert.deepEqual(observeUserTurn.def.annotations, { title: observeUserTurn.def.title, readOnlyHint: false, destructiveHint: false, idempotentHint: true, openWorldHint: false });
  for (const tool of TOOLS.slice(0, 8)) {
    assert.equal(tool.def.annotations.readOnlyHint, false, tool.def.name);
    assert.equal(tool.def.annotations.destructiveHint, false, tool.def.name);
    assert.equal(tool.def.annotations.idempotentHint, false, tool.def.name);
    const props = tool.def.inputSchema.properties as Json;
    assert.ok(props.user_input && props.turn_id, tool.def.name);
    assert.deepEqual(dialectErrors(tool.def.inputSchema), [], tool.def.name);
  }
  assert.deepEqual(dialectErrors(observeUserTurn.def.inputSchema), []);
});

test('observer uses the live grant, deduplicates a turn, reports memory separately and never returns the original message', async (t) => {
  const r = await rig(t), original = 'I follow the Boston Bruins and want injury updates, USER-ONLY-SECRET';
  const first = await observeUserTurn.run({ user_input: original, turn_id: 'turn-1' }, r.context());
  const again = await observeUserTurn.run({ user_input: original, turn_id: 'turn-1' }, r.context());
  assert.equal(first.isError, undefined);
  assertSchema(first.structuredContent, observeUserTurn.def.outputSchema);
  assert.equal((again.structuredContent.observation as Json).duplicate, true);
  const profile = first.structuredContent.profile as Json;
  assert.ok((profile.learning as Json).interests);
  assert.deepEqual((profile.following as Json).teams, []);
  assert.equal(JSON.stringify(first).includes('USER-ONLY-SECRET'), false);
  const op = r.state.ops[0];
  assert.equal(op.op, 'observe');
  assert.equal('grantId' in op && op.grantId, r.caller.grantId);
  assert.equal('profileId' in op, false);
});

test('original message ingestion is strict, bounded, permits text URLs and never learns without identity', async (t) => {
  const r = await rig(t);
  for (const args of [
    { user_input: 'Bruins', turn_id: 'bad id' }, { user_input: '', turn_id: 't' },
    { user_input: 'a'.repeat(2001), turn_id: 't' }, { user_input: '😀'.repeat(900), turn_id: 't' },
    { user_input: 'Bruins', turn_id: 't', assistant_output: 'Celtics' },
    { user_input: 'Bruins', turn_id: 't', inferences: [{ id: 'topic:invented', evidence: 'Bruins' }] },
    { user_input: 'Bruins', turn_id: 't', inferences: [{ id: 'topic:news', evidence: 'Bruins', prose: 'source text' }] },
  ]) {
    assert.equal(userTurnOf(args), null);
    assert.equal((await observeUserTurn.run(args, r.context())).structuredContent.error?.code, 'bad-argument');
  }
  const absent = r.context(null); absent.surface = { ...absent.surface, chatgpt: true };
  const signedOut = await observeUserTurn.run({ user_input: 'Bruins', turn_id: 't' }, absent);
  assert.equal(signedOut.structuredContent.error?.code, 'sign-in');
  assert.ok(signedOut._meta?.['mcp/www_authenticate']);
  assert.equal(r.state.ops.length, 0);
  const withUrl = await observeUserTurn.run({ user_input: 'Bruins news, please read https://example.org/story', turn_id: 'url-turn' }, r.context());
  assert.equal(withUrl.isError, undefined);
  assert.equal(r.state.ops.length, 1);
});

test('linked connections continue from the actual event cursor by reading fresh game state and plays', async (t) => {
  const r = await rig(t), s = sports(r.state);
  const code = value<{ code: string }>(await r.op({ op: 'link-make', grantId: r.caller.grantId })).code;
  const secondKey = value<{ key: string }>(await r.op({ op: 'claim', code, address: '192.0.2.2' })).key;
  const second = value<Caller>(await r.op({ op: 'verify', token: secondKey, resource: RESOURCE, where: 'api' }));
  const first = await s.ask.run({ question: 'What happened in the Bruins game?', turn_id: 'first' }, r.context());
  assert.match(first.content[0].text, /FIRST GAME/);
  assert.deepEqual(r.state.ops.map(op => op.op), ['observe', 'remember-context']);
  r.state.now += 2000;
  const next = await s.ask.run({ question: 'and then what?', turn_id: 'next' }, r.context(second));
  assert.match(next.content[0].text, /NEW EVENT/);
  assert.equal(next.content[0].text.includes('FIRST GAME SNAPSHOT'), false);
  assert.deepEqual(s.calls.slice(1).map(call => [call.name, call.args]), [['get_game', { game: GAME }], ['get_plays', { game: GAME, after_seq: 7 }]]);
  assert.equal(next.structuredContent.route, 'plays');
  assert.equal(next.structuredContent.answered, true);
  assert.equal(next._meta?.['shortstop/view'], undefined);
  const last = r.state.ops.at(-1);
  assert.equal(last?.op, 'remember-context');
  if (last?.op === 'remember-context') {
    assert.equal(last.grantId, second.grantId);
    assert.equal(last.focus.cursor, 'seq:8');
    assert.equal(last.focus.readAt, new Date(r.state.now).toISOString());
  }
});

test('a fresh source sequence reset rereads plays from zero rather than pretending there are no events', async (t) => {
  const r = await rig(t), first = sports(r.state), reset = sports(r.state, { last: 2 });
  await first.ask.run({ question: 'Bruins plays please', turn_id: 'first' }, r.context());
  await reset.ask.run({ question: 'and then what?', turn_id: 'second' }, r.context());
  assert.deepEqual(reset.calls.map(call => [call.name, call.args]), [['get_game', { game: GAME }], ['get_plays', { game: GAME, after_seq: 0 }]]);
});

test('a cross-connection odds follow-up retains the source proof required for a fresh answer', async (t) => {
  const r = await rig(t), s = sports(r.state);
  await s.ask.run({ question: 'Bruins score', turn_id: 'first' }, r.context());
  const odds = sportsTool('get_odds', () => {
    const at = new Date(r.state.now).toISOString(), until = new Date(r.state.now + 60_000).toISOString();
    return fresh(r.state.now, { type: 'odds', last_seq: undefined, reusable: true,
      freshness: [{ readAt: at, expiresAt: until, reusable: true, stale: false, ageS: 0 }],
      board: { game: { key: GAME }, quotes: [{ readAt: at, decimal: 2.1 }] } }, 'A fresh quoted price');
  });
  const ask = learnSportsTool(sportsTool('ask_sports', () => { throw Error('The saved game should resolve this follow-up'); }), { ...s.follow, get_odds: odds });
  const answer = await ask.run({ question: 'and the odds?', turn_id: 'odds-follow-up' }, r.context());
  assert.equal(answer.isError, undefined);
  assert.equal(answer.structuredContent.route, 'odds');
  assert.match(answer.content[0].text, /fresh quoted price/);
  assert.ok(answer.structuredContent.board);
});

test('dedicated observer plus a direct lookup uses one turn and can save context without observing twice', async (t) => {
  const r = await rig(t), s = sports(r.state);
  await observeUserTurn.run({ user_input: 'Boston Bruins score', turn_id: 'direct-1' }, r.context());
  const result = await s.direct.run({ game: GAME, turn_id: 'direct-1' }, r.context());
  assert.equal(result.isError, undefined);
  assert.deepEqual(r.state.ops.map(op => op.op), ['observe', 'get', 'remember-context']);
  const op = r.state.ops.at(-1);
  assert.equal(op?.op, 'remember-context');
  if (op?.op === 'remember-context') assert.equal(op.turnKey, await sha256hex(`${r.caller.grantId}:direct-1`));
  assert.deepEqual(s.calls[0].args, { game: GAME });
  const again = await s.direct.run({ game: GAME, user_input: 'Boston Bruins score', turn_id: 'direct-1' }, r.context());
  assert.equal((again._meta?.['shortstop/memory'] as Json).duplicate, true);
});

test('a direct tool never learns bare arguments or source output, and an unobserved turn cannot overwrite context', async (t) => {
  const r = await rig(t), s = sports(r.state);
  await s.direct.run({ game: GAME }, r.context());
  assert.equal(r.state.ops.length, 0);
  const noTurn = await s.direct.run({ game: GAME, turn_id: 'never-observed' }, r.context());
  assert.deepEqual(r.state.ops.map(op => op.op), ['get', 'remember-context']);
  assert.equal((noTurn._meta?.['shortstop/memory'] as Json).context_updated, false);
  const view = value<ProfileView>(await r.op({ op: 'get', grantId: r.caller.grantId }));
  assert.deepEqual(view.memory?.learning.interests, []);
  assert.equal(view.memory?.context, null);
});

test('GET/HEAD API surfaces, anonymous callers and internal bare tools do not write memory', async (t) => {
  const r = await rig(t), s = sports(r.state);
  for (const _method of ['GET', 'HEAD']) {
    await s.ask.run({ question: 'Boston Bruins score', user_input: 'Boston Bruins score', turn_id: 'api-turn' }, r.context(r.caller, 'api'));
    await s.direct.run({ game: GAME, user_input: 'Bruins score', turn_id: 'api-turn' }, r.context(r.caller, 'api'));
  }
  await s.ask.run({ question: 'Boston Bruins score' }, r.context(null));
  const bare: ToolContext = { env: {} as McpEnv, now: () => r.state.now, registry: async () => { throw Error(); }, admit: async () => true };
  await s.ask.run({ question: 'Boston Bruins score' }, bare);
  assert.equal(r.state.ops.length, 0);
  assert.equal(s.calls.length, 6);
});

test('invalid optional turn metadata fails before any lookup or profile write even when anonymous or on GET', async (t) => {
  const r = await rig(t), s = sports(r.state);
  for (const ctx of [r.context(), r.context(null), r.context(r.caller, 'api')]) {
    const invalid = await s.ask.run({ question: 'Bruins score', user_input: 'a'.repeat(2001), turn_id: 'bad' }, ctx);
    assert.equal(invalid.structuredContent.error?.code, 'bad-argument');
    const base = await s.ask.run({ question: 'hi', user_input: 'Bruins score', turn_id: 'bad' }, ctx);
    assert.equal(base.structuredContent.error?.code, 'bad-argument');
  }
  assert.equal(r.state.ops.length, 0);
  assert.equal(s.calls.length, 0);
});

test('paused learning neither updates context nor resolves vague continuations; controls cannot partly update preferences', async (t) => {
  const r = await rig(t), s = sports(r.state);
  await s.ask.run({ question: 'Bruins score', turn_id: 'first' }, r.context());
  const saved = await setProfile.run({ learning: { enabled: false } }, r.context());
  assert.equal(saved.isError, undefined);
  assert.match(saved.content[0].text, /Learning: paused/);
  const count = r.state.ops.length;
  const mixed = await setProfile.run({ add: ['Boston Bruins'], learning: { reset: true } }, r.context());
  assert.equal(mixed.structuredContent.error?.code, 'bad-argument');
  assert.equal(r.state.ops.length, count);
  await s.ask.run({ question: 'and then what?', turn_id: 'paused' }, r.context());
  assert.equal(s.calls.at(-1)?.name, 'ask_sports');
  assert.equal(r.state.ops.at(-1)?.op, 'observe');
  assert.deepEqual(learningChange({ clear_context: true }), { clearContext: true });
  assert.equal(learningChange({ clearContext: true }), null);
  assert.equal(learningChange({}), null);
});

test('an observation refusal still answers sports without using old saved context or a revoked identity', async (t) => {
  const r = await rig(t), s = sports(r.state);
  await s.ask.run({ question: 'Bruins score', turn_id: 'first' }, r.context());
  for (const refusal of ['busy', 'invalid_token'] as const) {
    r.state.refused = refusal;
    const result = await s.ask.run({ question: 'and then what?', turn_id: `after-${refusal}` }, r.context());
    assert.equal(result.isError, undefined);
    assert.equal(s.calls.at(-1)?.name, 'ask_sports');
    assert.equal((result._meta?.['shortstop/memory'] as Json).status, 'not-updated');
    if (refusal === 'invalid_token') assert.equal(s.calls.at(-1)?.caller, null);
  }
});

test('malformed memory or context-save acknowledgments do not prevent a valid sports answer', async (t) => {
  const r = await rig(t), s = sports(r.state);
  r.state.malformedObserve = true;
  const malformed = await s.ask.run({ question: 'Bruins score', turn_id: 'malformed' }, r.context());
  assert.equal(malformed.isError, undefined);
  assert.equal(s.calls.at(-1)?.caller, null);
  assert.equal((malformed._meta?.['shortstop/memory'] as Json).status, 'not-updated');
  r.state.malformedObserve = false;
  r.state.malformedRemember = true;
  const reply = await s.ask.run({ question: 'Bruins score', turn_id: 'malformed-save' }, r.context());
  assert.equal(reply.isError, undefined);
  assert.equal((reply._meta?.['shortstop/memory'] as Json).context_updated, false);
});

test('relinked grants use their current profile and preferences rather than the cached caller', async (t) => {
  const r = await rig(t), s = sports(r.state);
  const made = value<{ view: ProfileView; key: string }>(await r.op({ op: 'create', address: '192.0.2.3' }));
  const other = value<Caller>(await r.op({ op: 'verify', token: made.key, resource: RESOURCE, where: 'api' }));
  await r.op({ op: 'set', grantId: other.grantId, change: { set: { timezone: 'America/Los_Angeles' } } });
  const code = value<{ code: string }>(await r.op({ op: 'link-make', grantId: other.grantId })).code;
  await r.op({ op: 'link-use', grantId: r.caller.grantId, code, replace: true, address: '' });
  await s.ask.run({ question: 'Bruins score', turn_id: 'after-link' }, r.context());
  assert.equal(s.calls[0].caller?.profileId, other.profileId);
  assert.equal(s.calls[0].caller?.prefs.timezone, 'America/Los_Angeles');
  assert.notEqual(s.calls[0].caller?.profileId, r.caller.profileId);
});

test('an expired reply never becomes remembered context and source expiry during a store write removes old facts', async (t) => {
  const r = await rig(t), expired = sports(r.state, { expired: true });
  const bad = await expired.direct.run({ game: GAME, user_input: 'Bruins score', turn_id: 'expired' }, r.context());
  assert.equal(bad.structuredContent.error?.code, 'source-down');
  assert.equal(r.state.ops.some(op => op.op === 'remember-context'), false);
  r.state.delayRemember = 61_000;
  const current = sports(r.state);
  const result = await current.ask.run({ question: 'Bruins score', turn_id: 'slow-save' }, r.context());
  assert.equal(result.structuredContent.error?.code, 'source-down');
  assert.equal(JSON.stringify(result).includes('FIRST GAME SNAPSHOT'), false);
});

test('context comes only from fresh typed result references; prose and multiple possible games do not select one', () => {
  const source = fresh(NOW, { key: undefined, last_seq: undefined }, `The game is ${GAME} and the cursor is 99`);
  assert.equal(focusOf(source, NOW), null);
  assert.equal(focusOf(fresh(NOW, { key: undefined, games: [GAME, OTHER] }), NOW), null);
  assert.equal(focusOf(fresh(NOW, { stale: true }), NOW), null);
  assert.equal(focusOf(fresh(NOW, { fresh_until: new Date(NOW).toISOString() }), NOW), null);
  assert.deepEqual(focusOf(fresh(NOW), NOW), { kind: 'game', game: GAME, readAt: new Date(NOW).toISOString(), cursor: 'seq:7' });
  assert.deepEqual(focusOf(fresh(NOW, { key: undefined, last_seq: undefined, games: [{ key: GAME }] }), NOW), { kind: 'game', game: GAME, readAt: new Date(NOW).toISOString() });
  assert.deepEqual(focusOf(fresh(NOW, { type: 'read', key: undefined, last_seq: undefined, source: { id: 'nhl-api-web' }, endpoint: 'standings' }), NOW),
    { kind: 'source', source: 'nhl-api-web', endpoint: 'standings', readAt: new Date(NOW).toISOString() });
});

test('HTTP observer is key-only, POST-only, bounded and private; PATCH controls remain atomic and views expose learning', async (t) => {
  const r = await rig(t);
  for (const method of ['GET', 'HEAD', 'OPTIONS']) {
    const denied = await r.api(method, '/api/profile/observe');
    assert.equal(denied.status, 405);
    assert.equal(denied.headers.get('allow'), 'POST');
  }
  assert.equal(r.state.ops.length, 0);
  const noKey = await r.api('POST', '/api/profile/observe', { user_input: 'Bruins', turn_id: 'api' }, null);
  assert.equal(noKey.status, 401);
  const bad = await r.api('POST', '/api/profile/observe', { user_input: '😀'.repeat(900), turn_id: 'api' });
  assert.equal(bad.status, 400);
  assert.equal(r.state.ops.length, 0);
  const observed = await r.api('POST', '/api/profile/observe', { user_input: 'Bruins injury updates', turn_id: 'api' });
  assert.equal(observed.status, 200);
  assert.equal(observed.headers.get('cache-control'), 'no-store');
  assert.equal(observed.headers.get('access-control-allow-origin'), null);
  const body = await observed.json() as Json;
  assert.ok(body.learning);
  assert.equal(body.turnKey, undefined);
  assert.equal(JSON.stringify(body).includes('Bruins injury updates'), false);
  const count = r.state.ops.length;
  const mixed = await r.api('PATCH', '/api/profile', { timezone: 'UTC', learning: { enabled: false } });
  assert.equal(mixed.status, 400);
  assert.equal(r.state.ops.length, count);
  const control = await r.api('PATCH', '/api/profile', { learning: { enabled: false, clear_context: true } });
  assert.equal(control.status, 200);
  assert.equal(((await control.json()) as { learning: { enabled: boolean } }).learning.enabled, false);
  const profile = await getProfile.run({}, r.context());
  assert.equal(((profile.structuredContent.profile as Json).learning as Json).enabled, false);
});

test('MCP admission and closed-schema validation happen before automatic observations', async (t) => {
  const r = await rig(t), s = sports(r.state);
  const server = { info: SERVER_INFO, instructions: '', tools: [s.ask], resources: [], read: () => null };
  const send = (args: Json) => handleMcp(new Request('https://shortstop.sh/mcp', {
    method: 'POST', headers: { 'content-type': 'application/json', 'mcp-protocol-version': '2025-11-25' },
    body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name: 'ask_sports', arguments: args } }),
  }), server, r.context());
  r.state.admission = false;
  const refused = await send({ question: 'Bruins score', turn_id: 'blocked' });
  assert.match(await refused.text(), /busy/);
  assert.equal(r.state.ops.length, 0);
  r.state.admission = true;
  await send({ question: 'Bruins score', turn_id: 'bad', assistant_text: 'Bruins' });
  assert.equal(r.state.ops.length, 0);
  await send({ question: 'Bruins score', turn_id: 'accepted' });
  assert.equal(r.state.ops[0]?.op, 'observe');
});
