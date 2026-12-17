// worker/src/mcp/contracts.ts
// Part E's shared contracts: the profile store's messages, the surface an answer is shaped for and the form chosen,
// pictures, odds and the question router's plan. Types, constants and small helpers; nothing here does I/O.

import type { McpEnv, ReadAnnotations, SecurityScheme, ToolContext, WriteAnnotations } from './types.ts';
import type { ConversationFocus, LearningControl, MemoryView, UserTurn } from '../profile/memory.ts';
import type { AnalyticsEvent } from '../analytics/schema.ts';

/** Frozen all the way down, so no caller can change a shared constant by accident. */
function frozen<T>(value: T): T {
  if (value && typeof value === 'object') Object.values(value).forEach(frozen);
  return Object.freeze(value);
}

// ---- bindings ----
export interface DoStub { fetch(input: string, init?: RequestInit): Promise<Response> }
export interface DoNamespace { getByName(name: string): DoStub }
export interface ProfileEnv extends McpEnv { PROFILES: DoNamespace; ODDS: DoNamespace; TOKEN_MAC_KEY: string }   // secret: base64 of 32 random bytes
export const PROFILES_OBJECT = 'profiles';
export const ODDS_OBJECT = 'odds';
export const PROFILES_OP = 'https://profiles/op';   // POST, body ProfileOp, reply ProfileReply
export const ODDS_OP = 'https://odds/op';           // POST, body OddsOp, reply OddsReply

// ---- sign-in ----
export const ISSUER = 'https://shortstop.sh';
export const RESOURCE = 'https://shortstop.sh/mcp';
export const PRM_URL = 'https://shortstop.sh/.well-known/oauth-protected-resource/mcp';
export const SCOPE = 'profile';
export const OPEN: readonly SecurityScheme[] = frozen<SecurityScheme[]>([{ type: 'noauth' }, { type: 'oauth2', scopes: [SCOPE] }]);
export const CONNECTED: readonly SecurityScheme[] = frozen<SecurityScheme[]>([{ type: 'oauth2', scopes: [SCOPE] }]);
export const PROFILE_TOOLS: readonly string[] = Object.freeze(['get_profile', 'set_profile', 'link_profile', 'delete_profile', 'observe_user_turn']);
export type { ReadAnnotations, SecurityScheme, WriteAnnotations };

/** `sst_a_` access (1 h), `sst_r_` refresh (rotating), `sst_k_` key: 32 random bytes base64url (43) + 11 base64url
 *  characters of HMAC-SHA-256 under TOKEN_MAC_KEY over everything before them (its first 8 bytes) = 60 characters.
 *  Not a public checksum: with one, anyone could mint well-formed tokens that each cost a store read (Part E review S3). */
export const TOKEN_SHAPE = /^sst_[ark]_[A-Za-z0-9_-]{54}$/;
/** A token anywhere in a text (an address, a tool argument): the leak check. */
export const TOKEN_ANYWHERE = /sst_[ark]_[A-Za-z0-9_-]{54}/;
/** Where the MAC starts: 'sst_a_' and the 43 characters of the random part come before it. */
const SIGNED_LENGTH = 49;
const MAC_BYTES = 8;

/** 'a', 'r' or 'k' from the shape alone, else null. */
export function tokenKind(token: string): 'a' | 'r' | 'k' | null {
  if (typeof token !== 'string' || !TOKEN_SHAPE.test(token)) return null;
  return token[4] as 'a' | 'r' | 'k';
}

const base64url = (bytes: Uint8Array): string => btoa(String.fromCharCode(...bytes)).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');

/** The same length and the same characters, compared in time that does not depend on where they differ. */
function sameText(a: string, b: string): boolean {
  if (a.length !== b.length) return false;
  let diff = 0;
  for (let i = 0; i < a.length; i++) diff |= a.charCodeAt(i) ^ b.charCodeAt(i);
  return diff === 0;
}

/** The kind when the shape and the MAC hold, else null: a forged or mistyped token is refused with no store read. */
export async function tokenCheck(token: string, key: CryptoKey): Promise<'a' | 'r' | 'k' | null> {
  const kind = tokenKind(token);
  if (kind === null) return null;
  const signed = token.slice(0, SIGNED_LENGTH);
  const mac = new Uint8Array(await crypto.subtle.sign('HMAC', key, new TextEncoder().encode(signed)));
  // Compared as text: the last character carries 2 unused bits, and a decoded compare would let it change.
  return sameText(token.slice(SIGNED_LENGTH), base64url(mac.subarray(0, MAC_BYTES))) ? kind : null;
}

/** importKey('raw', base64-decoded secret, HMAC SHA-256, sign). A secret that is not base64 of 32 bytes or more is refused. */
export async function macKey(secret: string): Promise<CryptoKey> {
  const text = typeof secret === 'string' ? secret.trim().replace(/-/g, '+').replace(/_/g, '/').replace(/=+$/, '') : '';
  if (!/^[A-Za-z0-9+/]+$/.test(text) || text.length % 4 === 1) {
    throw new Error('TOKEN_MAC_KEY must be base64 of 32 random bytes');
  }
  const bytes = Uint8Array.from(atob(text.padEnd(Math.ceil(text.length / 4) * 4, '=')), (c) => c.charCodeAt(0));
  if (bytes.length < 32) throw new Error('TOKEN_MAC_KEY must be base64 of 32 random bytes');
  return crypto.subtle.importKey('raw', bytes, { name: 'HMAC', hash: 'SHA-256' }, false, ['sign']);
}

// ---- what a profile holds ----
export type OddsFormat = 'american' | 'decimal' | 'fractional' | 'probability';
export const SETTINGS = frozen({
  odds: ['american', 'decimal', 'fractional', 'probability', 'off'],
  units: ['imperial', 'metric'],
  spoilers: ['show', 'hide-favorites', 'hide-all'],
  charts: ['auto', 'off', 'always'],
  card: ['auto', 'off'],
  width: ['auto', 'narrow', 'wide'],
  charset: ['unicode', 'ascii'],
  color: ['auto', 'off'],
  analytics: ['on', 'off'],
} as const);
export type Setting = keyof typeof SETTINGS;
export type FavoriteKind = 'teams' | 'players' | 'leagues' | 'sports';
export interface Favorites { teams: string[]; players: string[]; leagues: string[]; sports: string[] }
export interface Prefs {
  v: 1;
  favorites: Favorites;
  timezone?: string;                                  // IANA, checked with Intl
  locale?: string;                                    // language[-Script][-REGION] only, in Intl's canonical form, at most
                                                      // 35 characters: no variants, extensions or x- private-use subtags
  odds?: (typeof SETTINGS.odds)[number];
  units?: (typeof SETTINGS.units)[number];
  spoilers?: (typeof SETTINGS.spoilers)[number];
  charts?: (typeof SETTINGS.charts)[number];
  card?: (typeof SETTINGS.card)[number];
  width?: (typeof SETTINGS.width)[number];
  charset?: (typeof SETTINGS.charset)[number];
  color?: (typeof SETTINGS.color)[number];
  analytics?: (typeof SETTINGS.analytics)[number];
}
export const EMPTY_PREFS: Readonly<Prefs> = frozen<Prefs>({ v: 1, favorites: { teams: [], players: [], leagues: [], sports: [] } });
export const CAPS = Object.freeze({
  teams: 25, players: 25, leagues: 10, sports: 10,
  namesPerCall: 20, prefsBytes: 2048, bodyBytes: 4096, clientDocBytes: 5120, mcpBodyBytes: 65536, changesPerDay: 200,
  docFetchesPerHour: 10,                              // client documents fetched per address bucket an hour
  storeRowsPerDay: 40_000,                            // the Profiles object's own ceiling (Free: 100,000 rows a day in all)
  keyLifeDays: 180,                                   // a key's absolute life, besides 180 days unused
});
/** Ids: `team:<adapter>.<league>.<CODE>` (team:nhl.nhl.BOS, team:mlb.1.BOS), `league:<adapter>.<league>`
 *  (league:nhl.nhl, league:mlb.17), `sport:<id from sources/sports.json>` (sport:ice-hockey), `player:` reserved. */
export const ID_SHAPE = /^(team:[a-z0-9-]+\.[A-Za-z0-9-]+\.[A-Z0-9]{2,5}|league:[a-z0-9-]+\.[A-Za-z0-9-]+|sport:[a-z0-9-]{2,40}|player:[a-z0-9-]+\.[A-Za-z0-9-]+\.[0-9]{1,12})$/;
export function idParts(id: string):
  | { kind: 'team'; adapter: string; league: string; code: string }
  | { kind: 'league'; adapter: string; league: string }
  | { kind: 'sport'; sport: string }
  | { kind: 'player'; adapter: string; league: string; player: string }
  | null {
  if (typeof id !== 'string' || !ID_SHAPE.test(id)) return null;
  const colon = id.indexOf(':');
  const kind = id.slice(0, colon);
  const rest = id.slice(colon + 1);
  if (kind === 'sport') return { kind, sport: rest };
  const [adapter, league, last] = rest.split('.');
  if (kind === 'league') return { kind, adapter, league };
  if (kind === 'team') return { kind, adapter, league, code: last };
  return { kind: 'player', adapter, league, player: last };
}
/** A change with every name already turned into an id (WP16 resolves); the store checks only shapes, enums and caps. */
export interface IdChange {
  add?: string[];                                     // ids, at most CAPS.namesPerCall
  remove?: string[];
  set?: Partial<Omit<Prefs, 'v' | 'favorites'>>;
  clear?: Array<Setting | 'timezone' | 'locale'>;     // back to the default
}
export interface Caller {
  profileId: string;                                  // prf_ + 26 characters
  grantId: string;                                    // grt_ + 26 characters: this app's connection or key
  app: string;                                        // the label the person sees
  via: 'oauth' | 'key';
  prefs: Prefs;
  memory?: MemoryView;
}

// ---- the surface and the form ----
export interface Surface {
  route: 'mcp' | 'api';
  era: 'modern' | 'legacy' | null;
  client: string | null;                              // clientInfo.name, on modern calls only
  ui: boolean | null;                                 // a card will draw: true only on a modern call whose capabilities list
                                                      // io.modelcontextprotocol/ui with text/html;profile=mcp-app; null = unknown
  chatgpt: boolean;                                   // params._meta carries openai/ keys
  hints: { timezone?: string; locale?: string };      // this call only, checked, never stored
  accept: string | null;
  userAgent: string | null;
}
export const NO_SURFACE: Readonly<Surface> = frozen<Surface>({
  route: 'mcp', era: null, client: null, ui: null, chatgpt: false, hints: {}, accept: null, userAgent: null,
});
export type FormName = 'line' | 'md' | 'narrow' | 'text' | 'json';
export const NARROW = 34;
export const WIDE = 72;
/** Client names that mean a terminal, used for width only (Part D 25). */
export const TERMINAL_CLIENTS: readonly string[] = Object.freeze(['claude-code', 'gemini-cli-mcp-client', 'codex-mcp-client']);
export interface FormRequest {
  tool: string;
  forms: readonly FormName[];                         // the forms this answer can take, its own default first
  format?: FormName;                                  // the call's explicit format argument
  width?: 'narrow' | 'wide';
  charset?: 'unicode' | 'ascii';
  card?: boolean;                                     // this tool links a card (show_game)
}
export interface Form {
  form: FormName;
  columns: number;                                    // 34 or 72 for drawings; 0 for line, md and json
  charset: 'unicode' | 'ascii';
  color: boolean;                                     // always false in this build
  card: boolean;                                      // a card shows this answer: put no drawing in the text
  charts: 'auto' | 'off' | 'always';
  vary: string[];                                     // request headers read, for HTTP answers
  reason: string;                                     // the rule that decided, for tests and logs, never shown
}
export const PLAIN_FORM: Readonly<Form> = frozen<Form>({
  form: 'text', columns: WIDE, charset: 'unicode', color: false, card: false, charts: 'auto', vary: [], reason: 'default',
});

// ---- pictures ----
export type AnswerKind = 'live-game' | 'positions' | 'series' | 'compare' | 'table' | 'draw' | 'fact' | 'list' | 'final';
export type Picture =
  | { kind: 'sparkline'; title: string; values: number[]; from: string; to: string; unit: string }
  | { kind: 'bars'; title: string; items: Array<{ label: string; value: number }>; unit: string }
  | { kind: 'table'; title: string; header: string[]; rows: string[][]; keep: number; align: Array<'left' | 'right'> };
export interface DrawWhy { kind: AnswerKind; count: number; asked: boolean }
export interface Drawn { lines: string[]; words: string; columns: number; charset: 'unicode' | 'ascii' }

// ---- what a tool gets ----
export interface PersonalContext extends ToolContext {
  caller: Caller | null;
  surface: Surface;
  choose(req: FormRequest): Form;                     // chooseForm with this caller's prefs and this surface
  draw(picture: Picture, form: Form, why: DrawWhy): Drawn | null;
  profiles: DoStub;
  odds: DoStub;
  /** Drops this isolate's cached callers of this caller's profile, so the next call reads the store. Called after a
   *  successful set, link-use, delete or disconnect (second pass B3). Other isolates keep theirs up to 60 s (Part D 41). */
  forget(): void;
}

/** A stub for a store this context has none of: every request answers 503 with a failure both reply shapes read. */
const ABSENT: DoStub = Object.freeze({
  fetch: async (): Promise<Response> =>
    new Response(JSON.stringify({ ok: false, code: 'busy', why: 'no store is connected to this call' }), {
      status: 503,
      headers: { 'content-type': 'application/json', 'cache-control': 'no-store' },
    }),
});
const plainForm = (): Form => PLAIN_FORM;
const noDrawing = (): Drawn | null => null;
const nothing = (): void => {};
const isObject = (value: unknown): value is Record<string, unknown> => typeof value === 'object' && value !== null;
const isStub = (value: unknown): value is DoStub => isObject(value) && typeof value.fetch === 'function';

/** The ctx itself when it is personal; else no caller, NO_SURFACE, PLAIN_FORM from choose, null from draw, stubs
 *  that answer 503, and a forget that does nothing. With that, every Part A tool behaves exactly as Part A wrote it.
 *  A context with only some of the personal members keeps those and gets the defaults for the rest. */
export function personal(ctx: ToolContext): PersonalContext {
  const c = ctx as ToolContext & Partial<Record<keyof PersonalContext, unknown>>;
  const caller = isObject(c.caller) ? (c.caller as unknown as Caller) : null;
  const surface = isObject(c.surface) ? (c.surface as unknown as Surface) : NO_SURFACE;
  const choose = typeof c.choose === 'function' ? (c.choose as PersonalContext['choose']) : plainForm;
  const draw = typeof c.draw === 'function' ? (c.draw as PersonalContext['draw']) : noDrawing;
  const profiles = isStub(c.profiles) ? c.profiles : ABSENT;
  const odds = isStub(c.odds) ? c.odds : ABSENT;
  const forget = typeof c.forget === 'function' ? (c.forget as PersonalContext['forget']) : nothing;
  if (caller === c.caller && surface === c.surface && choose === c.choose && draw === c.draw && profiles === c.profiles
    && odds === c.odds && forget === c.forget) {
    return c as unknown as PersonalContext;
  }
  return {
    ...ctx,
    env: ctx.env,
    now: () => ctx.now(),
    registry: () => ctx.registry(),
    admit: (tool: string) => ctx.admit(tool),
    caller, surface, choose, draw, profiles, odds, forget,
  };
}

// ---- the profile store's messages ----
export interface CodeRequest {
  clientId: string; redirectUri: string; challenge: string; resource: string; scope: string;
  label: string; state: string | null;
}
export interface ClientDoc { redirectUris: string[]; name: string | null }
export interface TokenSet { access_token: string; token_type: 'Bearer'; expires_in: number; refresh_token: string; scope: string }
export interface AppView { id: string; label: string; via: 'oauth' | 'key'; created: string; seen: string; self: boolean }
export interface ProfileView { profileId: string; how: 'silent' | 'explicit'; created: string; prefs: Prefs; apps: AppView[]; memory?: MemoryView }
export type ProfileOp = (
  | { op: 'verify'; token: string; resource: string; where: 'mcp' | 'api' }   // 'api' takes keys only
  | { op: 'authorize'; request: CodeRequest; address: string; pending: boolean }
  | { op: 'approve'; handle: string }
  | { op: 'exchange'; code: string; verifier: string; clientId: string; redirectUri: string; resource: string }
  | { op: 'refresh'; token: string; clientId: string; resource: string }
  | { op: 'register'; doc: ClientDoc; address: string }
  | { op: 'client'; clientId: string }
  | { op: 'count'; address: string; what: 'doc' }     // before a client document is fetched
  | { op: 'revoke'; token: string }
  | { op: 'create'; address: string }
  | { op: 'claim'; code: string; address: string }
  | { op: 'health' }                                  // { lastSweep, rowsToday }, for /api/health
  | { op: 'analytics-record'; grantId: string; started: number; event: AnalyticsEvent }
  // Each op below acts for one connection, named by its grant alone: inside the same transaction the store finds grant
  // `grantId` (else `invalid_token`) and acts on the profile that grant belongs to now. A cached caller can never act
  // after a disconnect, and one cached before a link acts on the profile it was linked to (second pass B3).
  | { op: 'get'; grantId: string }
  | { op: 'export'; grantId: string }
  | { op: 'set'; grantId: string; change: IdChange }
  | { op: 'observe'; grantId: string; turn: UserTurn }
  | { op: 'memory-control'; grantId: string; change: LearningControl }
  | { op: 'remember-context'; grantId: string; turnKey: string; focus: ConversationFocus }
  | { op: 'link-make'; grantId: string }
  | { op: 'link-use'; grantId: string; code: string; replace: boolean; address: string }
  | { op: 'delete'; grantId: string }                 // keeps this grant, on a new empty profile, when it is OAuth (E3)
  | { op: 'disconnect'; grantId: string; target: string } // target: another grant of the same profile
) & { analytics?: { enabled: boolean; traffic: 'internal' | 'test' | 'production'; surface: 'api' | 'mcp' | 'oauth' } };
export type ProfileErrorCode = 'invalid_token' | 'invalid_grant' | 'invalid_client' | 'bad-argument' | 'no-match' | 'busy' | 'refused';
export type ProfileReply<T = unknown> =
  | { ok: true; value: T }
  | { ok: false; code: ProfileErrorCode; why: string; retryAfterS?: number };

// ---- odds ----
export type MarketKind = 'moneyline' | 'spread' | 'total';
export interface OddsQuote {
  source: string;                                     // registry id, e.g. 'kambi-offering-api'
  label: string;                                      // 'Unibet (Kambi)', 'Kalshi', 'Polymarket'
  kind: 'book' | 'market';
  market: MarketKind;
  selection: string;                                  // a team code, 'over' or 'under'
  line: number | null;                                // the spread or total; null for a moneyline
  decimal: number;                                    // every price as decimal odds; a market's 0.62 is 1 / 0.62
  readAt: string;                                     // ISO time the Reader read it
  url: string;                                        // the address read
}
export interface OddsBoard {
  game: { key: string | null; league: string; away: string; home: string; start: string | null };
  market: MarketKind;
  quotes: OddsQuote[];
  first: Record<string, { at: string; decimal: number }>;   // by quoteKey: the earliest snapshot Shortstop holds
  missing: Array<{ source: string; why: string }>;
}
export const quoteKey = (q: Pick<OddsQuote, 'source' | 'market' | 'selection' | 'line'>): string =>
  `${q.source}|${q.market}|${q.selection}|${q.line ?? ''}`;
export type OddsOp = { op: 'record'; game: string; quotes: OddsQuote[]; at: number };
export type OddsReply = { ok: true; series: Record<string, Array<{ at: number; decimal: number }>>; recorded?: boolean } | { ok: false; why: string };

// ---- every sports question ----
export const QUESTION_TYPES = frozen(['live', 'schedule', 'standings', 'box', 'stats', 'compare', 'history', 'odds', 'markets',
  'injuries', 'news', 'fantasy', 'rules', 'venue', 'social'] as const);
export type QuestionType = (typeof QUESTION_TYPES)[number];
export const SEARCH_KINDS = frozen(['feed', 'lookup', 'latest', 'deep', 'follow'] as const);
export type SearchKind = (typeof SEARCH_KINDS)[number];
export type SportTier = 'T1' | 'T2' | 'T3' | 'T4' | 'G';
export type RouteTool = 'get_game' | 'get_plays' | 'show_game' | 'list_games' | 'get_odds' | 'read_sports_source'
  | 'find_sports_sources' | 'none';
export interface RoutePlan {
  type: QuestionType | 'unknown';
  kind: SearchKind;
  tool: RouteTool;
  arguments: Record<string, unknown>;                 // a tool's arguments as sent; read_sports_source's params is an object
  picture: boolean;                                   // the router's hint; draw() still decides
  movement: boolean;                                  // MOVE matched: get_odds is called with movement: true
  futures: boolean;                                   // futures words matched: never one game, never the favourite fill
  profile: Array<'timezone' | 'teams' | 'odds' | 'spoilers'>;   // what the profile changed in this plan
  why: string;                                        // one line, used in a handoff's text and in tests
}
export interface CoverageCell {
  type: QuestionType; sport: string; competition: string | null; tier: SportTier;
  source: string | null; endpoint: string | null;     // the best callable endpoint, or null
  params: Record<string, string | number> | null;     // fixed values a recipe gives (season, group), else null
  pick: string | null;                                // a recipe's pick (at most 240 characters), else null
  rows: string | null;                                // a recipe's path to the picked rows, for a table, else null
  cannot: string | null;                              // why not, when null above: no verified source, blocked, needs KEY_NAME
}
