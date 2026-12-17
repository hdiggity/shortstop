// Profile settings and explicit turn observation. Each tool needs a connected
// profile, whose caller the gate puts on the context; with none it answers `sign-in`, and on ChatGPT its result carries
// the header ChatGPT reads to show its own connect step. Every op names this connection's grant, never a profile id,
// and the store re-checks the grant in the same transaction. A change that succeeds calls ctx.forget() once, so the
// next call through this isolate reads the store; a refused one never does. The text prints only Shortstop's own
// words: vocabulary names, setting values, dates, and an app's label only as quoted data.

import { ANTHROPIC_RANGES, clientKey, inRanges } from '../mcp/limit.ts';
import { annotations, fail, ok, outputSchema, readArgs, writeAnnotations } from '../mcp/answer.ts';
import { CONNECTED, PRM_URL, personal } from '../mcp/contracts.ts';
import type { PersonalContext, ProfileReply, ProfileView } from '../mcp/contracts.ts';
import type { Tool, ToolContext, ToolDef, ToolResult } from '../mcp/types.ts';
import {
  PRIVACY_LINE, PROFILE_CITE, appsLine, askStore, changeWords, describeMemory, describePrefs, linkCodeOf, othersWords, profileData, resolveChange, said, viewOf,
} from './prefs.ts';
import { LEARNING_SCHEMA, learningChange, observeUserTurn } from './observe.ts';
import { VOCAB } from './vocab.ts';

const PROFILE_OUTPUT = outputSchema({ profile: { type: 'object' } });
const SETTINGS_HELP = "add and remove take teams, leagues or sports by name, city, code or id, at most 20 each; timezone an IANA name; locale a tag such as 'en-GB'; the other settings the values their schema lists.";
/** ChatGPT shows its own connect step for a tool result carrying this (E3; Part D 20). */
export const CHATGPT_CHALLENGE = `Bearer resource_metadata="${PRM_URL}", error="insufficient_scope", error_description="Connect your Shortstop profile"`;

// ---- Definitions (E3) ----

const GET_DEF: ToolDef = {
  name: 'get_profile',
  title: 'Your Shortstop profile',
  description:
    'Returns the connected person\'s chosen favourites and settings, learned sports interests with their basis and strength, learning on/off choice, recent shared game/event context, and connected apps. Learned interests stay separate from chosen favourites; context is a reference, never a saved current score. With no connected profile it says how to connect one.',
  inputSchema: { type: 'object', properties: {}, additionalProperties: false },
  outputSchema: PROFILE_OUTPUT,
  annotations: annotations('Your Shortstop profile', false),
  securitySchemes: CONNECTED,
  _meta: { securitySchemes: CONNECTED },
};

const SET_DEF: ToolDef = {
  name: 'set_profile',
  title: 'Change your Shortstop profile',
  description:
    'Changes chosen favourites and settings in the connected Shortstop profile. Answers use favourite teams first, the chosen time zone and odds format. learning controls pause automatic interests and context, remove or suppress interests, reset learning, or clear recent shared context. Send learning by itself, without ordinary settings, so a refused change cannot partially save. Returns the profile as saved.',
  inputSchema: {
    type: 'object',
    properties: {
      add: { type: 'array', items: { type: 'string', maxLength: 60 }, maxItems: 20, description: 'Teams, leagues or sports to follow, by name, city, code or id.' },
      remove: { type: 'array', items: { type: 'string', maxLength: 60 }, maxItems: 20, description: 'Ones to stop following.' },
      timezone: { type: 'string', maxLength: 40, description: "IANA time zone, e.g. 'America/Chicago'." },
      locale: { type: 'string', maxLength: 35, description: "Language tag, e.g. 'en-GB'." },
      // E3 gives these five no description; Part A's input dialect requires one on every argument.
      odds: { type: 'string', enum: ['american', 'decimal', 'fractional', 'probability', 'off'], description: "How prices print. 'off': answers to other questions leave prices out." },
      units: { type: 'string', enum: ['imperial', 'metric'], description: 'Kept for later: no answer converts units yet.' },
      spoilers: { type: 'string', enum: ['show', 'hide-favorites', 'hide-all'], description: 'Hide scores in lists of games.' },
      charts: { type: 'string', enum: ['auto', 'off', 'always'], description: "Text pictures: 'auto' where they help, 'off' never, 'always' at lower thresholds." },
      card: { type: 'string', enum: ['auto', 'off'], description: "'off': text pictures even where a live card can show." },
      width: { type: 'string', enum: ['auto', 'narrow', 'wide'], description: "Text pictures 34 columns ('narrow') or 72 ('wide')." },
      charset: { type: 'string', enum: ['unicode', 'ascii'], description: 'Characters of text pictures: Unicode box drawing or plain ASCII.' },
      color: { type: 'string', enum: ['auto', 'off'], description: 'Kept for later: answers carry no colour yet.' },
      analytics: { type: 'string', enum: ['on', 'off'], description: 'Usage analytics, separate from sports learning. Off stops connected usage events and queues erasure of its analytics pseudonym. Turning on starts a new pseudonym.' },
      learning: LEARNING_SCHEMA,
    },
    additionalProperties: false,
  },
  outputSchema: PROFILE_OUTPUT,
  annotations: writeAnnotations('Change your Shortstop profile', true),
  securitySchemes: CONNECTED,
  _meta: { securitySchemes: CONNECTED },
};

const LINK_DEF: ToolDef = {
  name: 'link_profile',
  title: 'Link apps to one profile',
  description:
    "Joins this app to a Shortstop profile made in another app, sharing favourites, settings, learned interests and recent question context. With no code it makes a one-use code, good for 10 minutes: whoever uses it gets lasting access to read, change and delete the profile until disconnected. With a code it moves this app to the profile that made the code. Existing settings, learned interests, context or a paused-learning choice are replaced only with replace: true.",
  inputSchema: {
    type: 'object',
    properties: {
      code: { type: 'string', maxLength: 20, description: "A code such as 'EP9K-WAFV' from the other app." },
      replace: { type: 'boolean', description: "Allow this app's current settings, learning and context to be replaced by the other profile. Default false." },
    },
    additionalProperties: false,
  },
  outputSchema: PROFILE_OUTPUT,
  annotations: writeAnnotations('Link apps to one profile', false),
  securitySchemes: CONNECTED,
  _meta: { securitySchemes: CONNECTED },
};

const DELETE_DEF: ToolDef = {
  name: 'delete_profile',
  title: 'Delete your Shortstop profile',
  description:
    "Deletes the connected Shortstop profile: favourites, settings, learned interests, recent context and every other app's connection and key. This app stays connected to a new, empty profile with learning and analytics on/off choices preserved, so sports answers keep working; removing Shortstop in this app's settings ends that too. It cannot be undone. Needs confirm: true.",
  inputSchema: { type: 'object', properties: { confirm: { type: 'boolean', description: 'Must be true.' } }, required: ['confirm'], additionalProperties: false },
  outputSchema: PROFILE_OUTPUT,
  annotations: writeAnnotations('Delete your Shortstop profile', true),
  securitySchemes: CONNECTED,
  _meta: { securitySchemes: CONNECTED },
};

// ---- Answers ----

const NOTHING_SAVED = 'Nothing saved yet: no favourites and no settings. set_profile adds teams, leagues and sports, and sets the time zone, odds format and display.';

/** The sign-in error: no connected profile, or a connection that has ended. On ChatGPT it carries ChatGPT's connect header. */
function signIn(p: PersonalContext, now: number, ended = false): ToolResult {
  const result = ended
    ? fail('sign-in', "This app's connection to its Shortstop profile has ended.", 'A profile is kept only for an app connected to it.',
      "connect Shortstop again in this app's settings; a new connection starts an empty profile.", now)
    : fail('sign-in', 'No Shortstop profile is connected to this app.',
      'A profile keeps favourite teams and settings for whoever connects one; connecting is the account, with no email or password.',
      "connect Shortstop in this app's settings (sign in when asked), then call again.", now);
  if (p.surface.chatgpt) result._meta = { 'mcp/www_authenticate': [CHATGPT_CHALLENGE] };
  return result;
}

/** A store refusal in words. `invalid_token` means this connection is gone. Never the store's own words. */
function refusal(tool: string, reply: Extract<ProfileReply, { ok: false }>, p: PersonalContext, now: number, code?: string): ToolResult {
  switch (reply.code) {
    case 'invalid_token':
      return signIn(p, now, true);
    case 'busy':
      return fail('busy', tool === 'link_profile' && code !== undefined
        ? 'Not linked: too many wrong codes were tried in the last hour, or the profile store is busy.'
        : `${tool} could not finish: the profile store is busy, or this profile has reached a daily limit (200 changes a day).`,
      'Nothing was changed.', '', now, reply.retryAfterS ?? 60);
    case 'bad-argument':
      return fail('bad-argument', 'Not saved: the change would pass what a profile holds.',
        'A profile holds at most 25 teams, 10 leagues and 10 sports, in at most 2,048 bytes.', 'get_profile {}', now);
    case 'no-match':
      return fail('no-match', 'That code did not work: a code lasts 10 minutes and works once.',
        'A code made by link_profile, with no code, in the app that holds the profile.', 'make a new code in the other app, then call link_profile with it.', now);
    case 'refused':
      return fail('refused', "Not linked: this app's own profile holds settings or learning data.",
        "replace: true replaces its settings, learning and context with the other profile; leave it out to keep this app's own.",
        'ask the person whether to drop them; only if so, call link_profile again with the code and replace: true.', now);
    default:
      return fail('source-down', `${tool} could not finish: the profile store refused the call.`, 'Nothing was changed.', '', now);
  }
}

function answer(text: string, profile: Record<string, unknown>, now: number): ToolResult {
  return ok({ type: 'profile', as_of: new Date(now).toISOString(), stale: false, sources: [PROFILE_CITE], profile }, text);
}

/** The opening lines, then the profile's lines, then the apps and where everything kept is listed. */
function profileAnswer(view: ProfileView, opening: string[], now: number): ToolResult {
  const lines = describePrefs(view.prefs, VOCAB);
  const text = [...opening, ...(lines.length ? lines : [NOTHING_SAVED]), ...describeMemory(view), appsLine(view), PRIVACY_LINE].join('\n');
  return answer(text, profileData(view, VOCAB), now);
}

/** What a connection is counted by for wrong link codes: the client's address when the context carries one, but never
 *  one of Anthropic's, which every Claude user shares; '' when there is none to give. */
function addressOf(ctx: ToolContext): string {
  const raw = (ctx as { address?: unknown }).address;
  if (typeof raw !== 'string' || !raw.trim()) return '';
  const key = clientKey(raw);
  return key !== null && inRanges(key, ANTHROPIC_RANGES) ? '' : raw.trim().slice(0, 64);
}

// ---- The tools ----

async function getRun(args: Record<string, unknown>, ctx: ToolContext): Promise<ToolResult> {
  const p = personal(ctx);
  const now = p.now();
  if (!p.caller) return signIn(p, now);
  const read = readArgs<Record<string, never>>(args, GET_DEF, now);
  if (!read.ok) return read.result;
  const reply = await askStore<ProfileView>(p.profiles, { op: 'get', grantId: p.caller.grantId });
  if (!reply.ok) return refusal('get_profile', reply, p, now);
  const view = viewOf(reply.value);
  if (!view) return refusal('get_profile', { ok: false, code: 'busy', why: '' }, p, now);
  const made = view.how === 'explicit' ? 'made on request' : 'made when an app connected';
  return profileAnswer(view, [`Your Shortstop profile (${made}). It holds only what is listed here.`], now);
}

async function setRun(args: Record<string, unknown>, ctx: ToolContext): Promise<ToolResult> {
  const p = personal(ctx);
  const now = p.now();
  if (!p.caller) return signIn(p, now);
  const read = readArgs<Record<string, unknown>>(args, SET_DEF, now);
  if (!read.ok) return read.result;
  if (Object.hasOwn(read.value, 'learning')) {
    const change = learningChange(read.value.learning);
    if (!change || Object.keys(args).some((key) => key !== 'learning')) {
      return fail('bad-argument', 'Send learning controls by themselves.', 'Use a nonempty learning object; change ordinary favourites or settings in a separate call.', 'set_profile {"learning":{"enabled":false}}', now);
    }
    const reply = await askStore<ProfileView>(p.profiles, { op: 'memory-control', grantId: p.caller.grantId, change });
    if (!reply.ok) return refusal('set_profile', reply, p, now);
    p.forget();
    const view = viewOf(reply.value);
    return view ? profileAnswer(view, ['Saved learning controls.'], now) : answer(`Saved learning controls.\n${PRIVACY_LINE}`, {}, now);
  }
  const resolved = resolveChange(read.value, VOCAB, p.caller.prefs);
  if (!resolved.ok) {
    return fail(resolved.code, resolved.why, SETTINGS_HELP, 'set_profile {"add":["<team, league or sport, or its id>"]}', now);
  }
  const reply = await askStore<ProfileView>(p.profiles, { op: 'set', grantId: p.caller.grantId, change: resolved.change });
  if (!reply.ok) return refusal('set_profile', reply, p, now);
  p.forget();
  const saved = `Saved. ${changeWords(resolved.change, VOCAB)}`.trim();
  const view = viewOf(reply.value);
  return view ? profileAnswer(view, [saved], now) : answer(`${saved}\n${PRIVACY_LINE}`, {}, now);
}

async function linkRun(args: Record<string, unknown>, ctx: ToolContext): Promise<ToolResult> {
  const p = personal(ctx);
  const now = p.now();
  if (!p.caller) return signIn(p, now);
  const read = readArgs<{ code?: string; replace?: boolean }>(args, LINK_DEF, now);
  if (!read.ok) return read.result;
  const { code, replace } = read.value;

  if (code === undefined) {
    if (replace !== undefined) {
      return fail('bad-argument', 'replace goes with code: it says what happens to this app\'s profile when it joins another.',
        'With no code, link_profile makes a code for another app; with a code, it joins the profile that made it.', 'link_profile {}', now);
    }
    const reply = await askStore<{ code?: unknown; expiresIn?: unknown }>(p.profiles, { op: 'link-make', grantId: p.caller.grantId });
    if (!reply.ok) return refusal('link_profile', reply, p, now);
    const made = linkCodeOf(reply.value?.code);
    if (!made) return refusal('link_profile', { ok: false, code: 'busy', why: '' }, p, now);
    const seconds = typeof reply.value.expiresIn === 'number' && reply.value.expiresIn > 0 ? Math.round(reply.value.expiresIn) : 600;
    const minutes = Math.max(1, Math.round(seconds / 60));
    const text = [
      `Code ${made}, one use, for ${minutes} minutes. Anyone who has this code gets lasting access to read, change and delete this profile until you disconnect them in this profile's list of apps.`,
      'Give it only to an app of your own, and in that app ask Shortstop to link this profile with the code.',
      PRIVACY_LINE,
    ].join('\n');
    return answer(text, { code: made, expires_in: seconds }, now);
  }

  const typed = linkCodeOf(code);
  if (!typed) {
    return fail('bad-argument', `"${said(code, 20) || '?'}" is not a link code.`,
      'A link code is eight letters and digits, such as EP9K-WAFV, made by link_profile in the app that holds the profile.',
      'link_profile {"code":"<the code from the other app>"}', now);
  }
  const reply = await askStore<ProfileView>(p.profiles, {
    op: 'link-use', grantId: p.caller.grantId, code: typed, replace: replace === true, address: addressOf(ctx),
  });
  if (!reply.ok) return refusal('link_profile', reply, p, now, typed);
  p.forget();
  const view = viewOf(reply.value);
  const linked = 'Linked: this app now uses the profile that made the code.';
  if (!view) return answer(`${linked}\n${PRIVACY_LINE}`, {}, now);
  const others = othersWords(view);
  const sharing = others
    ? `Other apps sharing it now: ${others}. If one of them is not yours, delete_profile disconnects every other app.`
    : 'No other app shares it now.';
  return profileAnswer(view, [linked, sharing], now);
}

async function deleteRun(args: Record<string, unknown>, ctx: ToolContext): Promise<ToolResult> {
  const p = personal(ctx);
  const now = p.now();
  if (!p.caller) return signIn(p, now);
  const read = readArgs<{ confirm: boolean }>(args, DELETE_DEF, now);
  if (!read.ok) return read.result;
  if (read.value.confirm !== true) {
    return fail('bad-argument', 'delete_profile deletes only with confirm: true.',
      "It deletes favourites, settings, learned interests, recent context and every other app's connection, and cannot be undone.",
      'ask the person to confirm, then call delete_profile with confirm: true.', now);
  }
  const reply = await askStore<{ kept?: unknown }>(p.profiles, { op: 'delete', grantId: p.caller.grantId });
  if (!reply.ok) return refusal('delete_profile', reply, p, now);
  p.forget();
  const kept = reply.value?.kept === true;
  const text = kept
    ? "Deleted: favourites, settings, learned interests, recent context and every other app's connection. This app stays connected to a new, empty profile with learning and analytics on/off choices preserved; to end that too, remove Shortstop in this app's settings."
    : "Deleted: favourites, settings, learned interests, recent context and every app's connection, the key this call used included. This app is no longer connected.";
  return answer(`${text}\n${PRIVACY_LINE}`, { deleted: true, kept }, now);
}

export const getProfile: Tool = { def: GET_DEF, run: getRun };
export const setProfile: Tool = { def: SET_DEF, run: setRun };
export const linkProfile: Tool = { def: LINK_DEF, run: linkRun };
export const deleteProfile: Tool = { def: DELETE_DEF, run: deleteRun };
/** Profile tools, with the observer appended after the original four. */
export const PROFILE_TOOL_LIST: readonly Tool[] = Object.freeze([getProfile, setProfile, linkProfile, deleteProfile, observeUserTurn]);
