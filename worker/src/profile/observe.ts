// User-turn ingestion and question continuation. Memory holds references, never old scores or source prose.
import { chooseForm } from '../display.ts';
import { isFresh, readTime } from '../freshness.ts';
import { cutText, fail, guardToolResult, ok, outputSchema, readArgs } from '../mcp/answer.ts';
import { CONNECTED, PRM_URL, personal } from '../mcp/contracts.ts';
import type { Caller, PersonalContext, ProfileView } from '../mcp/contracts.ts';
import type { JsonSchema, Tool, ToolDef, ToolResult } from '../mcp/types.ts';
import { continuationOf, validControl, validFocus, validTurn } from './memory.ts';
import type { ConversationFocus, LearningControl, UserTurn } from './memory.ts';
import { PRIVACY_LINE, PROFILE_CITE, askStore, profileData, viewOf } from './prefs.ts';
import { sha256hex } from './tokens.ts';
import { VOCAB } from './vocab.ts';

type Json = Record<string, unknown>;
const isObject = (value: unknown): value is Json => typeof value === 'object' && value !== null && !Array.isArray(value);
const TURN_KEYS = new Set(['user_input', 'turn_id', 'inferences']);
const MAX_TURN_BYTES = 3500;

/** These controls are a separate change, so a failed control cannot partly save ordinary settings. */
export const LEARNING_SCHEMA: JsonSchema = {
  type: 'object',
  description: 'Learning controls. Send learning by itself, without other profile settings.',
  properties: {
    enabled: { type: 'boolean', description: 'Learn interests and shared question context from future user turns. False pauses both.' },
    reset: { type: 'boolean', description: 'Forget learned interests and recent context while keeping the learning on/off choice.' },
    remove: { type: 'array', items: { type: 'string', maxLength: 80 }, maxItems: 64, description: 'Learned interest ids to forget. Future user turns may teach them again.' },
    suppress: { type: 'array', items: { type: 'string', maxLength: 80 }, maxItems: 64, description: 'Interest ids not to learn again until removed from suppression or learning is reset.' },
    clear_context: { type: 'boolean', description: 'Forget the recent game, topic and event cursor shared across connections.' },
  },
  additionalProperties: false,
};

/** Public snake_case controls as their checked internal message, or null. */
export function learningChange(value: unknown): LearningControl | null {
  if (!isObject(value) || Object.keys(value).some((key) => !['enabled', 'reset', 'remove', 'suppress', 'clear_context'].includes(key))) return null;
  const { clear_context, ...rest } = value;
  const change = { ...rest, ...(clear_context !== undefined ? { clearContext: clear_context } : {}) };
  return validControl(change) ? change : null;
}

export const OBSERVE_INPUT: JsonSchema = {
  type: 'object',
  properties: {
    user_input: { type: 'string', minLength: 1, maxLength: 2000, description: 'This turn\'s original user message only. Never assistant output, fetched source text or another person\'s quoted preferences. The input is processed, not stored as a transcript.' },
    turn_id: { type: 'string', minLength: 1, maxLength: 128, description: 'An opaque logical user-turn id, stable for retries and other tools in this turn, unique for the next turn. Do not use question text, an IP address or the JSON-RPC request id.' },
    inferences: {
      type: 'array', maxItems: 12, description: 'Optional sports-interest inferences grounded in literal text from this user message.',
      items: {
        type: 'object',
        properties: {
          id: { type: 'string', maxLength: 80, description: 'A known team:, league:, sport: or topic: interest id.' },
          evidence: { type: 'string', minLength: 1, maxLength: 120, description: 'An exact supporting phrase from user_input, not from a source or assistant message.' },
          direction: { type: 'string', enum: ['interested', 'avoid'], description: 'The direction supported by the user\'s words. Default interested.' },
        },
        required: ['id', 'evidence'], additionalProperties: false,
      },
    },
  },
  required: ['user_input', 'turn_id'], additionalProperties: false,
};

/** No URL is fetched here: original user text may contain one, unlike source-read arguments. */
export function userTurnOf(value: unknown): UserTurn | null {
  if (!isObject(value) || Object.keys(value).some((key) => !TURN_KEYS.has(key))) return null;
  const turn: unknown = { turnId: value.turn_id, text: value.user_input, ...(value.inferences !== undefined ? { inferences: value.inferences } : {}) };
  return validTurn(turn) && new TextEncoder().encode(JSON.stringify(turn)).length <= MAX_TURN_BYTES ? turn : null;
}

const OBSERVE_DEF: ToolDef = {
  name: 'observe_user_turn', title: 'Learn from this user turn',
  description: 'Updates the connected person\'s bounded sports interests from this user turn and evidence-linked inferences, separately from chosen favourites. Call for every user turn sent to Shortstop that has no sports lookup, or observe before calling a sports tool. Reuse turn_id across tools to avoid double counting. Only the original user input is evidence; never send source or assistant text. Full question text is not stored. get_profile shows learned interests and recent context; set_profile learning controls pause, correct or reset it. A connected profile or API key supplies identity; no IP fingerprinting.',
  inputSchema: OBSERVE_INPUT,
  outputSchema: outputSchema({ profile: { type: 'object' }, observation: { type: 'object' } }),
  annotations: { title: 'Learn from this user turn', readOnlyHint: false, destructiveHint: false, idempotentHint: true, openWorldHint: false },
  securitySchemes: CONNECTED, _meta: { securitySchemes: CONNECTED },
};

function signIn(p: PersonalContext, now: number): ToolResult {
  const result = fail('sign-in', 'Connect a Shortstop profile to learn across turns and apps.',
    'A profile connection or API key identifies whose interests and recent context to use.', 'Connect Shortstop in this app, then call again.', now);
  if (p.surface.chatgpt) result._meta = { 'mcp/www_authenticate': [`Bearer resource_metadata="${PRM_URL}", error="insufficient_scope", error_description="Connect your Shortstop profile"`] };
  return result;
}

interface Observed { view: ProfileView; turnKey: string; duplicate: boolean; learned: number }

function observedOf(value: unknown): Observed | null {
  if (!isObject(value) || typeof value.turnKey !== 'string' || !/^[a-f0-9]{64}$/.test(value.turnKey)
    || typeof value.duplicate !== 'boolean' || !Number.isSafeInteger(value.learned) || (value.learned as number) < 0) return null;
  const view = viewOf(value.view);
  return view ? { view, turnKey: value.turnKey, duplicate: value.duplicate, learned: value.learned as number } : null;
}

export const observeUserTurn: Tool = {
  def: OBSERVE_DEF,
  async run(args, ctx) {
    const p = personal(ctx), now = p.now();
    if (!p.caller) return signIn(p, now);
    const turn = userTurnOf(args);
    if (!turn) return fail('bad-argument', 'This user turn could not be observed.',
      'Send user_input, an opaque turn_id and optional evidence-linked inferences; the full turn is at most 3,500 UTF-8 bytes.', 'observe_user_turn with the original user message and a turn id.', now);
    const reply = await askStore<Observed>(p.profiles, { op: 'observe', grantId: p.caller.grantId, turn });
    if (!reply.ok) {
      if (reply.code === 'invalid_token') { p.forget(); return signIn(p, now); }
      return fail(reply.code === 'bad-argument' ? 'bad-argument' : 'busy', 'This turn could not update the profile.',
        'No question text or partial learning was saved.', 'Try again with the same turn_id.', now, reply.retryAfterS ?? 60);
    }
    const observed = observedOf(reply.value);
    if (!observed) return fail('busy', 'The profile store gave no observation result.', 'No learning result can be verified.', 'Try again with the same turn_id.', now, 60);
    p.forget();
    const paused = observed.view.memory?.learning.enabled === false;
    const text = [paused ? 'Learning is paused.' : observed.duplicate ? 'This turn was already observed; its interests were not counted twice.'
      : 'Observed this user turn. Learned sports interests stay separate from chosen favourites.',
    'Full question text is not stored. Linked apps share this profile\'s interests and recent context.', PRIVACY_LINE].join('\n');
    return ok({ type: 'profile', as_of: new Date(now).toISOString(), stale: false, sources: [PROFILE_CITE],
      profile: profileData(observed.view, VOCAB), observation: { duplicate: observed.duplicate, learned: observed.learned, enabled: !paused } }, text);
  },
};

type FollowTool = 'get_game' | 'get_plays' | 'show_game' | 'get_odds';
export type FollowTools = Record<FollowTool, Tool>;

/** A successful, still-fresh reply as a typed reference only; no score, play text or source prose is retained. */
export function focusOf(result: ToolResult, now: number): ConversationFocus | null {
  const sc = result.structuredContent;
  if (result.isError || sc.error || sc.stale !== false || !isFresh({ observed: sc.as_of, freshUntil: sc.fresh_until }, now)) return null;
  const single = Array.isArray(sc.games) && sc.games.length === 1 ? sc.games[0] : null;
  const game = typeof sc.key === 'string' ? sc.key : typeof single === 'string' ? single : isObject(single) && typeof single.key === 'string' ? single.key
    : isObject(sc.board) && isObject(sc.board.game) && typeof sc.board.game.key === 'string' ? sc.board.game.key : null;
  if (!game) {
    const source: ConversationFocus | null = sc.type === 'read' && isObject(sc.source) && typeof sc.source.id === 'string' && typeof sc.endpoint === 'string'
      ? { kind: 'source', source: sc.source.id, endpoint: sc.endpoint, readAt: sc.as_of } : null;
    return source && validFocus(source) ? source : null;
  }
  const next = sc.next?.tool === 'get_plays' && sc.next.arguments?.game === game ? sc.next.arguments : undefined;
  const seq = Number.isSafeInteger(sc.last_seq) && (sc.last_seq as number) >= 0 ? sc.last_seq as number
    : isObject(next) && Number.isSafeInteger(next.after_seq) && (next.after_seq as number) >= 0 ? next.after_seq as number : null;
  const focus: ConversationFocus = { kind: sc.type === 'odds' ? 'odds' : 'game', game, readAt: sc.as_of,
    ...(seq !== null ? { cursor: `seq:${seq}` } : {}) };
  return readTime(sc.as_of, now) !== null && validFocus(focus) ? focus : null;
}

/** Use the grant's current profile and settings, not the gate's possibly cached profile from before a relink. */
function freshContext(p: PersonalContext, view: ProfileView | null): PersonalContext {
  const caller: Caller | null = view && p.caller ? { ...p.caller, profileId: view.profileId, prefs: view.prefs, memory: view.memory } : null;
  return { ...p, caller, choose: (request) => chooseForm(request, caller?.prefs ?? null, p.surface) };
}

function memoryMeta(result: ToolResult, status: string, extra: Json = {}): ToolResult {
  return { ...result, _meta: { ...result._meta, 'shortstop/memory': { status, ...extra } } };
}

/** ask_sports keeps its small contract and never exposes a nested tool's card or hidden state. */
function questionResult(result: ToolResult, name: FollowTool): ToolResult {
  const sc = result.structuredContent;
  const fields = Object.fromEntries(['fresh_until', 'reusable', 'freshness', 'cache_age_s', 'missing', 'partial', 'lag', 'conflicts', 'next', 'error']
    .filter((key) => sc[key] !== undefined).map((key) => [key, sc[key]]));
  const text = cutText(result.content[0].text, 4000, (shown, total) => `Cut at ${shown} of ${total} characters: ask a narrower question.`).text;
  const game = typeof sc.key === 'string' ? sc.key : isObject(sc.board) && isObject(sc.board.game) ? sc.board.game.key : null;
  const out = ok({ type: sc.type, as_of: sc.as_of, stale: sc.stale, sources: sc.sources, ...fields,
    ...(sc.type === 'odds' && isObject(sc.board) ? { board: sc.board } : {}),
    route: ({ get_game: 'game', get_plays: 'plays', show_game: 'drawing', get_odds: 'odds' })[name],
    answered: !result.isError, games: typeof game === 'string' ? [game] : [] }, text);
  if (result.isError) out.isError = true;
  return out;
}

/** Wrap registered sports tools only. HTTP GET/HEAD and internal reads never observe or remember. */
export function learnSportsTool(tool: Tool, follow?: FollowTools): Tool {
  const question = tool.def.name === 'ask_sports';
  const properties = isObject(tool.def.inputSchema.properties) ? tool.def.inputSchema.properties : {};
  const def: ToolDef = {
    ...tool.def,
    description: tool.def.description + ' MCP learns from user_input and shares recent references across linked apps. Reuse turn_id across tools and retries. HTTP GET/HEAD never learn.'
      + (question ? ' Defaults to observing question.' : ' Without user_input, only an already observed turn_id can save context.'),
    inputSchema: { ...tool.def.inputSchema, properties: { ...properties,
      turn_id: { type: 'string', minLength: 1, maxLength: 128, description: 'Opaque id for this logical user turn, reused with observe_user_turn and retries. When observing without one, each call is a new observation.' },
      user_input: { type: 'string', minLength: 1, maxLength: 2000, description: 'This turn\'s original user message. Never source text or assistant output.' },
    } },
    annotations: { title: tool.def.title, readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: true },
  };
  return { def, async run(args, ctx) {
    const started = ctx.now();
    // Validate the base schema independently: extra learning fields never reach its closed argument reader.
    const outer = readArgs<Json>({ ...args, ...(typeof args.user_input === 'string' ? { user_input: 'user turn' } : {}) }, def, started);
    if (!outer.ok) return outer.result;
    const { turn_id, user_input, ...baseArgs } = args;
    const checked = readArgs<Json>(baseArgs, tool.def, started);
    if (!checked.ok) return checked.result;
    const shouldObserve = typeof user_input === 'string' || question;
    const turn: UserTurn = { turnId: typeof turn_id === 'string' ? turn_id : `auto-${crypto.randomUUID()}`,
      text: typeof user_input === 'string' ? user_input : question ? String(baseArgs.question) : 'user turn' };
    if (!validTurn(turn) || new TextEncoder().encode(JSON.stringify(turn)).length > MAX_TURN_BYTES) {
      return fail('bad-argument', 'This user turn is too large or has an invalid turn id.', 'The whole turn is at most 3,500 UTF-8 bytes; use an opaque turn_id.', 'Use a smaller original user message.', started);
    }
    const p = personal(ctx);
    if (!p.caller || p.surface.route === 'api' || !shouldObserve && typeof turn_id !== 'string') return tool.run(baseArgs, ctx);
    // A direct lookup may follow a dedicated observer in the same turn. Reading the view never advances activeTurn.
    const observed = shouldObserve
      ? await askStore<Observed>(p.profiles, { op: 'observe', grantId: p.caller.grantId, turn })
      : await askStore<ProfileView>(p.profiles, { op: 'get', grantId: p.caller.grantId });
    const directView = !shouldObserve && observed.ok ? viewOf(observed.value) : null;
    const held: Observed | null = shouldObserve && observed.ok ? observedOf(observed.value) : directView
      ? { view: directView, turnKey: await sha256hex(`${p.caller.grantId}:${turn_id}`), duplicate: true, learned: 0 } : null;
    if (shouldObserve && observed.ok || !observed.ok && observed.code === 'invalid_token') p.forget();
    if (!held) {
      // A failed write never reuses cached identity or context from before a link/revocation.
      const current = !observed.ok && observed.code !== 'invalid_token'
        ? await askStore<ProfileView>(p.profiles, { op: 'get', grantId: p.caller.grantId }) : null;
      const currentView = current?.ok ? viewOf(current.value) : null;
      const result = await tool.run(baseArgs, freshContext(p, currentView));
      return memoryMeta(guardToolResult(result, ctx.now(), { started, tool: def.name }), 'not-updated');
    }
    const fresh = freshContext(p, held.view);
    const enabled = held.view.memory?.learning.enabled !== false;
    const resume = question && follow && enabled && shouldObserve ? continuationOf(String(baseArgs.question), held.view.memory?.context ?? null, ctx.now()) : null;
    let result: ToolResult;
    if (resume && follow) {
      let values = resume.arguments;
      if (resume.tool === 'get_plays' && Number.isSafeInteger(values.after_seq) && (values.after_seq as number) > 0) {
        const state = guardToolResult(await follow.get_game.run({ game: values.game }, fresh), ctx.now(), { started, tool: 'get_game' });
        if (state.isError) return memoryMeta(state, 'observed', { continued: true });
        if (Number.isSafeInteger(state.structuredContent.last_seq) && (state.structuredContent.last_seq as number) < (values.after_seq as number)) values = { ...values, after_seq: 0 };
      }
      result = guardToolResult(await follow[resume.tool].run(values, fresh), ctx.now(), { started, tool: resume.tool });
    } else result = guardToolResult(await tool.run(baseArgs, fresh), ctx.now(), { started, tool: def.name });
    const focus = enabled ? focusOf(result, ctx.now()) : null;
    let remembered = false;
    if (focus) {
      const saved = await askStore<{ view: ProfileView; remembered: boolean }>(p.profiles, { op: 'remember-context', grantId: p.caller.grantId, turnKey: held.turnKey, focus });
      remembered = saved.ok && isObject(saved.value) && saved.value.remembered === true;
      if (saved.ok) p.forget();
    }
    if (question && resume) result = questionResult(result, resume.tool);
    return memoryMeta(guardToolResult(result, ctx.now(), { started, tool: def.name }), enabled ? shouldObserve ? 'observed' : 'context-only' : 'paused',
      { duplicate: held.duplicate, learned: held.learned, continued: resume !== null, context_updated: remembered, ...(shouldObserve && typeof turn_id !== 'string' ? { generated_turn_id: true } : {}) });
  } };
}
