// Bounded sports interests and resumable references, never a transcript or a cache of current facts.
import sportsFile from '../../../sources/sports.json' with { type: 'json' };
import { TOKEN_ANYWHERE } from '../mcp/contracts.ts';
import { TEAMS, TEAM_LEAGUES, teamsNamed } from '../teams.ts';
import { entryName, foldName, VOCAB } from './vocab.ts';

export const MEMORY_LIMITS = Object.freeze({
  inputChars: 2000, hints: 12, interests: 64, suppressed: 64, recentTurns: 96,
  turnIdChars: 128, turnBytes: 3500, bytes: 24_576, contextMs: 24 * 60 * 60_000, halfLifeMs: 30 * 24 * 60 * 60_000,
});
export const CONTENT_TOPICS = Object.freeze(['scores', 'plays', 'schedules', 'stats', 'standings', 'news', 'trades', 'injuries', 'odds', 'fantasy', 'history', 'analysis'] as const);
export type InterestBasis = 'stated' | 'inferred';
export interface InterestHint { id: string; evidence: string; direction?: 'interested' | 'avoid' }
export interface UserTurn { turnId: string; text: string; inferences?: InterestHint[] }
export interface LearnedInterest {
  id: string; score: number; basis: InterestBasis; mentions: number; firstAt: number; lastAt: number;
}
export interface LearningState {
  enabled: boolean; interests: LearnedInterest[]; suppressed: string[];
  recentTurns: Array<{ key: string; at: number }>;
}
export interface ConversationFocus {
  kind: 'game' | 'slate' | 'odds' | 'source' | 'topic';
  game?: string; team?: string; league?: string; sport?: string;
  topic?: string;
  source?: string; endpoint?: string; cursor?: string; readAt?: string;
}
export interface ConversationContext extends ConversationFocus { updatedAt: number; expiresAt: number }
export interface MemoryState { v: 1; learning: LearningState; context: ConversationContext | null; activeTurn: string | null; controlAt: number | null }
export interface LearningView {
  enabled: boolean;
  interests: Array<{ id: string; name: string; kind: 'team' | 'league' | 'sport' | 'topic'; direction: 'interested' | 'avoid'; basis: InterestBasis; strength: 'tentative' | 'established'; mentions: number; lastAt: string }>;
  suppressed: string[];
}
export interface MemoryView { learning: LearningView; context: ConversationContext | null }
export interface LearningControl { enabled?: boolean; reset?: boolean; remove?: string[]; suppress?: string[]; clearContext?: boolean }
export interface ObservationResult { state: MemoryState; changed: boolean; duplicate: boolean; learned: number }

const topics: Readonly<Record<(typeof CONTENT_TOPICS)[number], string[]>> = Object.freeze({
  scores: ['score', 'scores', 'scoreboard', 'who won', 'winning'],
  plays: ['play by play', 'plays', 'last play', 'latest play', 'what happened', 'goal', 'goals', 'touchdown', 'home run', 'walk off'],
  schedules: ['schedule', 'schedules', 'tonight', 'tomorrow', 'when do', 'when does', 'what time'],
  stats: ['stats', 'statistics', 'splits', 'metrics', 'numbers'],
  standings: ['standings', 'rankings', 'league table'],
  news: ['news', 'headlines', 'latest news', 'updates'],
  trades: ['trades', 'trade', 'signings', 'transfer', 'transfers'],
  injuries: ['injury', 'injuries', 'injured', 'injury report'],
  odds: ['odds', 'moneyline', 'spread', 'betting', 'lines', 'props'],
  fantasy: ['fantasy', 'fantasy sports'],
  history: ['history', 'historical', 'all time', 'last season', 'past results'],
  analysis: ['analysis', 'explain', 'why did', 'compare', 'matchup'],
});
const HASH = /^[a-f0-9]{64}$/;
const TURN_ID = /^[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$/;
const GAME = /^[a-z][a-z0-9-]{0,31}\.[A-Za-z0-9-]{1,32}\.[A-Za-z0-9_-]{1,48}$/;
const SLUG = /^[a-z][a-z0-9-]{0,79}$/;
const ENDPOINT = /^[A-Za-z][A-Za-z0-9_-]{0,63}$/;
const CURSOR = /^seq:(0|[1-9][0-9]{0,15})$/;
const object = (value: unknown): value is Record<string, unknown> => typeof value === 'object' && value !== null && !Array.isArray(value);
const exact = (value: Record<string, unknown>, keys: string[]) => Object.keys(value).every(key => keys.includes(key));
const bytes = (value: unknown) => new TextEncoder().encode(JSON.stringify(value)).byteLength;
const time = (value: unknown): value is number => typeof value === 'number' && Number.isSafeInteger(value) && value >= 0 && value <= 8_640_000_000_000_000;
const iso = (value: unknown): value is string => typeof value === 'string' && value.length <= 32 && /^\d{4}-\d\d-\d\dT/.test(value) && Number.isFinite(Date.parse(value));
const copy = (state: MemoryState): MemoryState => structuredClone(state);
const equal = (a: unknown, b: unknown) => JSON.stringify(a) === JSON.stringify(b);

/** Only catalogue ids and this fixed content taxonomy are ever stored as interests. */
export function interestName(id: string): string | null {
  if (typeof id !== 'string') return null;
  if (id.startsWith('topic:')) return CONTENT_TOPICS.includes(id.slice(6) as (typeof CONTENT_TOPICS)[number]) ? id.slice(6) : null;
  const entry = VOCAB.get(id);
  return entry ? entryName(entry) : null;
}

function ids(value: unknown, cap: number): value is string[] {
  return Array.isArray(value) && value.length <= cap && new Set(value).size === value.length
    && value.every(id => typeof id === 'string' && interestName(id) !== null);
}

export function validTurn(value: unknown): value is UserTurn {
  if (!object(value) || !exact(value, ['turnId', 'text', 'inferences']) || typeof value.turnId !== 'string' || !TURN_ID.test(value.turnId)
    || TOKEN_ANYWHERE.test(value.turnId) || typeof value.text !== 'string' || !value.text.trim()
    || value.text.length > MEMORY_LIMITS.inputChars * 2 || [...value.text].length > MEMORY_LIMITS.inputChars || TOKEN_ANYWHERE.test(value.text)) return false;
  if (value.inferences !== undefined && (!Array.isArray(value.inferences) || value.inferences.length > MEMORY_LIMITS.hints || !value.inferences.every(hint =>
    object(hint) && exact(hint, ['id', 'evidence', 'direction']) && typeof hint.id === 'string' && interestName(hint.id) !== null
    && typeof hint.evidence === 'string' && hint.evidence.trim().length > 0 && hint.evidence.length <= 120
    && (hint.direction === undefined || hint.direction === 'interested' || hint.direction === 'avoid')))) return false;
  return bytes(value) <= MEMORY_LIMITS.turnBytes;
}

export function validControl(value: unknown): value is LearningControl {
  return object(value) && Object.keys(value).length > 0 && exact(value, ['enabled', 'reset', 'remove', 'suppress', 'clearContext'])
    && ['enabled', 'reset', 'clearContext'].every(key => value[key] === undefined || typeof value[key] === 'boolean')
    && (value.remove === undefined || ids(value.remove, MEMORY_LIMITS.suppressed))
    && (value.suppress === undefined || ids(value.suppress, MEMORY_LIMITS.suppressed));
}

const focusKeys = ['kind', 'game', 'team', 'league', 'sport', 'topic', 'source', 'endpoint', 'cursor', 'readAt'];
function normalizedId(value: unknown, kind: 'team' | 'league' | 'sport'): string | null {
  if (typeof value !== 'string' || value.length > 80) return null;
  const matches = VOCAB.resolve(value).filter(id => VOCAB.get(id)?.kind === kind);
  return matches.length === 1 ? matches[0] : null;
}

function normalizeFocus(value: unknown): ConversationFocus | null {
  if (!object(value) || !exact(value, focusKeys) || !['game', 'slate', 'odds', 'source', 'topic'].includes(value.kind as string)) return null;
  const focus: ConversationFocus = { kind: value.kind as ConversationFocus['kind'] };
  if (value.game !== undefined) {
    if (typeof value.game !== 'string' || !GAME.test(value.game)) return null;
    focus.game = value.game;
  }
  for (const kind of ['team', 'league', 'sport'] as const) {
    if (value[kind] === undefined) continue;
    const id = normalizedId(value[kind], kind);
    if (!id) return null;
    focus[kind] = id;
  }
  if (value.topic !== undefined) {
    if (typeof value.topic !== 'string' || !value.topic.startsWith('topic:') || !interestName(value.topic)) return null;
    focus.topic = value.topic;
  }
  for (const [key, shape] of [['source', SLUG], ['endpoint', ENDPOINT], ['cursor', CURSOR]] as const) {
    if (value[key] === undefined) continue;
    if (typeof value[key] !== 'string' || !shape.test(value[key] as string)) return null;
    if (key === 'cursor' && !Number.isSafeInteger(Number((value[key] as string).slice(4)))) return null;
    focus[key] = value[key] as string;
  }
  if (value.readAt !== undefined) {
    if (!iso(value.readAt)) return null;
    focus.readAt = value.readAt;
  }
  if (focus.kind === 'game' && !focus.game || focus.kind === 'odds' && !focus.game && !focus.team
    || focus.kind === 'source' && (!focus.source || !focus.endpoint) || focus.cursor && !focus.game
    || focus.kind === 'topic' && !focus.topic && !focus.team && !focus.league && !focus.sport) return null;
  return focus;
}

export function validFocus(value: unknown): value is ConversationFocus { return normalizeFocus(value) !== null; }

export function emptyMemory(enabled = true): MemoryState {
  return { v: 1, learning: { enabled, interests: [], suppressed: [], recentTurns: [] }, context: null, activeTurn: null, controlAt: null };
}

/** Corrupt stored state never silently enables learning or injects arbitrary saved prose. */
export function parseMemory(raw: unknown): MemoryState | null {
  try {
    const value: unknown = typeof raw === 'string' ? JSON.parse(raw) : raw;
    if (!object(value) || !exact(value, ['v', 'learning', 'context', 'activeTurn', 'controlAt']) || value.v !== 1 || bytes(value) > MEMORY_LIMITS.bytes
      || value.controlAt !== null && !time(value.controlAt)
      || !object(value.learning) || !exact(value.learning, ['enabled', 'interests', 'suppressed', 'recentTurns']) || typeof value.learning.enabled !== 'boolean') return null;
    const learning = value.learning;
    if (!ids(learning.suppressed, MEMORY_LIMITS.suppressed) || !Array.isArray(learning.interests) || learning.interests.length > MEMORY_LIMITS.interests
      || !Array.isArray(learning.recentTurns) || learning.recentTurns.length > MEMORY_LIMITS.recentTurns) return null;
    if (!learning.interests.every(item => object(item) && exact(item, ['id', 'score', 'basis', 'mentions', 'firstAt', 'lastAt'])
      && typeof item.id === 'string' && interestName(item.id) !== null && typeof item.score === 'number' && Number.isFinite(item.score) && Math.abs(item.score) <= 20
      && ['stated', 'inferred'].includes(item.basis as string) && Number.isSafeInteger(item.mentions) && (item.mentions as number) > 0 && (item.mentions as number) <= 1_000_000
      && time(item.firstAt) && time(item.lastAt) && item.lastAt >= item.firstAt)) return null;
    if (new Set(learning.interests.map(item => item.id)).size !== learning.interests.length
      || learning.interests.some(item => (learning.suppressed as string[]).includes(item.id))) return null;
    if (!learning.recentTurns.every(item => object(item) && exact(item, ['key', 'at']) && typeof item.key === 'string' && HASH.test(item.key) && time(item.at))
      || new Set(learning.recentTurns.map(item => item.key)).size !== learning.recentTurns.length) return null;
    if (value.activeTurn !== null && (typeof value.activeTurn !== 'string' || !HASH.test(value.activeTurn) || !learning.recentTurns.some(item => item.key === value.activeTurn))) return null;
    if (value.context !== null) {
      if (!object(value.context) || !exact(value.context, [...focusKeys, 'updatedAt', 'expiresAt']) || !time(value.context.updatedAt) || !time(value.context.expiresAt)
        || value.context.expiresAt - value.context.updatedAt !== MEMORY_LIMITS.contextMs) return null;
      const { updatedAt: _updatedAt, expiresAt: _expiresAt, ...focus } = value.context;
      if (!normalizeFocus(focus)) return null;
    }
    return copy(value as unknown as MemoryState);
  } catch { return null; }
}

/** Exclude quoted/code/source fragments, addresses and URLs from preference inference. */
function userWords(text: string): string {
  return text.replace(/(`{3,}|~{3,})[^]*?(?:\1|$)/g, ' ').replace(/`[^`]*(?:`|$)/g, ' ').replace(/^[\t ]*>[^\n]*$/gm, ' ')
    .replace(/"[^"]*(?:"|$)/g, ' ').replace(/“[^”]*(?:”|$)/g, ' ').replace(/«[^»]*(?:»|$)/g, ' ')
    .replace(/(^|\s)'[^']{2,}'(?=\s|[.,!?]|$)/g, ' ')
    .replace(/https?:\/\/[^\s]+/gi, ' ').replace(/\b[A-Z0-9._%+-]+@[A-Z0-9.-]+\.[A-Z]{2,}\b/gi, ' ');
}
const fold = (text: string) => text.normalize('NFKD').replace(/\p{M}+/gu, '').toLowerCase().replace(/['’]/g, '').replace(/[^\p{L}\p{N}]+/gu, ' ').trim();
interface Alias { id: string; upper?: string; sportsOnly?: boolean }
const aliases = new Map<string, Alias[]>();
function alias(text: string, id: string, upper?: string, sportsOnly = false): void {
  const key = foldName(text);if (!key) return;
  const held = aliases.get(key) ?? [];
  if (!held.some(item => item.id === id)) aliases.set(key, [...held, { id, ...(upper ? { upper } : {}), ...(sportsOnly ? { sportsOnly: true } : {}) }]);
}
for (const team of TEAMS) {
  for (const name of [team.name, team.nickname, team.city, ...team.alt]) {
    // Reuse the catalogue's everyday-word rules; learning needs sports context even for a capitalized common noun.
    const sportsOnly = !teamsNamed('about ' + name.toLowerCase() + ' please').some(match => match.id === team.id);
    alias(name, team.id, undefined, sportsOnly);
  }
  alias(team.code, team.id, team.code);
}
for (const league of Object.values(TEAM_LEAGUES)) for (const name of league.names) alias(name, league.id);
for (const [id, sport] of Object.entries(sportsFile)) {
  const data = sport as { name?: string; aliases?: string[] };
  for (const name of [id, data.name ?? id, ...(data.aliases ?? [])]) alias(name, 'sport:' + id);
}
for (const topic of CONTENT_TOPICS) for (const name of topics[topic]) alias(name, 'topic:' + topic);
const leagueOf = new Map(TEAMS.map(team => [team.id, TEAM_LEAGUES[team.league].id]));
const sportOf: Readonly<Record<string, string>> = Object.freeze({ nhl: 'ice-hockey', mlb: 'baseball', nfl: 'american-football', nba: 'basketball', wnba: 'basketball', mls: 'soccer', 'premier-league': 'soccer' });
interface Signal { id: string; score: number; basis: InterestBasis }
const BREAKS = new Set(['zzbreakzz', 'zzquestionzz']);
const SPORTS_CONTEXT = /\b(?:sports?|nba|wnba|nhl|nfl|mlb|mls|premier league|basketball|baseball|hockey|football|soccer|team|teams|game|games|score|scores|standings|playoffs?|roster|coach|points|quarter|inning|goals?|match|matches)\b/;
const REPORTED = /\b(?:says|said|tells|told|writes|wrote|claims|claimed|according to)\b|\b(?:they|people|sources|friends|articles) say\b/;
const POSITIVE = /^(?:(?:actually|yes|now|for me) )?(?:i (?:really |mostly |always |now )?(?:love|like|follow|support|prefer)|my (?:favorite|favourite)(?: team| sport| league)?(?: is| are)?|im a fan of|i am a fan of|im interested in|i am interested in)\s*(?:the\s*)?$/;
const NEGATIVE = /^(?:(?:actually|no|now|for me) )?(?:i (?:really |now )?(?:(?:dont|do not|never) (?:want|like|follow|care about)|(?:no longer) (?:like|follow|support)|hate|dislike|stopped following)|im not (?:a fan of|interested in)|i am not (?:a fan of|interested in)|avoid|exclude|skip|no|without)\s*(?:the\s*)?$/;
const HINT_CONCEPTS: Readonly<Record<string, RegExp>> = Object.freeze({
  'topic:analysis': /\b(?:rally|comeback|strategy|tactics|impact|performance|difference|change things)\b/,
  'topic:plays': /\b(?:rally|comeback|scored|homer|strikeout|penalty|overtime)\b/,
  'topic:injuries': /\b(?:hurt|sidelined|concussion|hamstring|ankle)\b/,
});

function extractedSignals(text: string): Signal[] {
  const normalized = fold(text.replace(/\bSt\.\s+/g, 'St ').replace(/\?/g, ' zzquestionzz ')
    .replace(/[.!;,\n]+(?=\s|$)/g, ' zzbreakzz ').replace(/\b(?:but|however|instead)\b/gi, ' zzbreakzz '));
  const words = normalized.split(/\s+/).filter(Boolean);
  const candidates: Array<{ entries: Alias[]; at: number; length: number; phrase: string; before: string; after: string; question: boolean }> = [];
  for (let at = 0; at < words.length; at++) for (let length = 1; length <= Math.min(8, words.length - at); length++) {
    const phrase = words.slice(at, at + length).join(' '), held = aliases.get(phrase);
    if (!held) continue;
    let start = at, end = at + length;
    while (start > 0 && !BREAKS.has(words[start - 1])) start--;
    while (end < words.length && !BREAKS.has(words[end])) end++;
    const before = words.slice(start, at).join(' '), after = words.slice(at + length, end).join(' ');
    const clause = words.slice(start, end).join(' ');
    const entries = held.filter(item => (!item.upper || new RegExp('\\b' + item.upper + '\\b').test(text))
      && (!item.sportsOnly || SPORTS_CONTEXT.test(clause)));
    if (entries.length) candidates.push({ entries, at, length, phrase, before, after, question: words[end] === 'zzquestionzz' });
  }
  const leagues = new Set(candidates.flatMap(match => match.entries.filter(item => item.id.startsWith('league:')).map(item => item.id)));
  const result = new Map<string, Signal>();
  for (const match of candidates) {
    let entries = match.entries;
    if (new Set(entries.map(item => item.id)).size > 1) entries = entries.filter(item => leagues.has(leagueOf.get(item.id) ?? ''));
    if (new Set(entries.map(item => item.id)).size !== 1) continue;
    const id = entries[0].id;
    // A shorter city/name inside another club's full name is not evidence for the other club.
    if (id.startsWith('team:') && candidates.some(other => other.at <= match.at && other.at + other.length >= match.at + match.length
      && other.length > match.length && other.entries.some(entry => entry.id.startsWith('team:') && entry.id !== id))) continue;
    if (REPORTED.test(match.before)) continue;
    const interrogative = match.question || /^(?:do|did|does|can|could|would|should|am|are|is|why|what|who|where|when|how|whether)\b/.test(match.before);
    const usedTo = /^i used to (?:follow|like|support)\s*(?:the\s*)?$/.test(match.before)
      && /^(?:zzbreakzz )?(?:not anymore|no longer)\b/.test(words.slice(match.at + match.length, match.at + match.length + 5).join(' '));
    const negative = !interrogative && (NEGATIVE.test(match.before) || usedTo);
    const stated = negative || !interrogative && POSITIVE.test(match.before);
    const signal: Signal = { id, score: (negative ? -1 : 1) * (stated ? 4 : 1), basis: stated ? 'stated' : 'inferred' };
    // Last direct correction wins, even if an earlier mention was merely a question.
    if (stated || result.get(id)?.basis !== 'stated') result.set(id, signal);
  }
  return [...result.values()];
}

function signalsFor(turn: UserTurn): Signal[] {
  const text = userWords(turn.text);
  if (/\b(?:dont|do not|never) (?:learn|remember|save|store) (?:this|that|it)\b/.test(fold(text))) return [];
  const result = new Map(extractedSignals(text).map(signal => [signal.id, signal]));
  for (const hint of turn.inferences ?? []) {
    if (!text.includes(hint.evidence) || result.has(hint.id)) continue;
    const evidence = userWords(hint.evidence), normalized = fold(evidence);
    const supported = extractedSignals(evidence).some(signal => signal.id === hint.id) || HINT_CONCEPTS[hint.id]?.test(normalized);
    if (!supported || hint.direction === 'avoid' && !/\b(?:not|dont|avoid|exclude|skip|without|hate|dislike|no)\b/.test(normalized)) continue;
    result.set(hint.id, { id: hint.id, score: hint.direction === 'avoid' ? -0.5 : 0.5, basis: 'inferred' });
  }
  // A named club also implies a weaker interest in its league/sport, never a declared favourite.
  for (const signal of [...result.values()]) {
    if (!signal.id.startsWith('team:') || signal.score <= 0) continue;
    const team = TEAMS.find(item => item.id === signal.id);
    if (!team) continue;
    for (const id of [TEAM_LEAGUES[team.league].id, 'sport:' + sportOf[team.league]]) {
      if (interestName(id) && !result.has(id)) result.set(id, { id, score: 0.5, basis: 'inferred' });
    }
  }
  return [...result.values()];
}

function continuationKind(question: string): 'plays' | 'game' | 'drawing' | 'odds' | null {
  const text = fold(userWords(question));
  if (text.length > 140) return null;
  if (/^(?:and |so )?(?:then what|what then|what happened(?: next| since(?: then)?)?|what happened in the last (?:few )?seconds|whats happened(?: since(?: then)?)?|any updates|anything (?:new|changed)|what changed|and then|continue|go on)(?: now| next| please)?$/.test(text)) return 'plays';
  if (/^(?:and )?(?:whats|what is) (?:the )?(?:score|score now|score now please|situation|situation now)$/.test(text) || /^(?:and )?what about now$/.test(text)) return 'game';
  if (/^(?:and |so )?(?:the score|score|score now|current score|whos winning|who is winning|is it over|how about now|now)(?: please)?$/.test(text)) return 'game';
  if (/^(?:and )?(?:the odds|odds now|what about the odds|what are the odds|whats the line|what is the line)$/.test(text)) return 'odds';
  if (/^(?:and )?(?:show me|show it|show the game|draw it|show it now)$/.test(text)) return 'drawing';
  return null;
}

const effectiveScore = (interest: LearnedInterest, now: number) => interest.basis === 'stated' ? interest.score
  : interest.score * Math.pow(0.5, Math.max(0, now - interest.lastAt) / MEMORY_LIMITS.halfLifeMs);

export function observeMemory(state: MemoryState, turn: UserTurn, key: string, now: number): ObservationResult {
  if (!validTurn(turn) || !HASH.test(key) || !time(now)) throw new Error('Invalid observation');
  if (state.learning.recentTurns.some(item => item.key === key)) return { state, changed: false, duplicate: true, learned: 0 };
  if (!state.learning.enabled || state.controlAt !== null && now <= state.controlAt) return { state, changed: false, duplicate: false, learned: 0 };
  const signals = signalsFor(turn).filter(signal => !state.learning.suppressed.includes(signal.id));
  const continuation = continuationKind(turn.text) !== null;
  if (!signals.length && !continuation) return { state, changed: false, duplicate: false, learned: 0 };
  const next = copy(state);
  const latestAt = Math.max(-1, ...state.learning.recentTurns.map(item => item.at));
  if (now >= latestAt) {
    next.activeTurn = key;
    if (!continuation) {
      const focus: ConversationFocus = { kind: 'topic' };
      for (const kind of ['team', 'league', 'sport', 'topic'] as const) {
        const matches = signals.filter(signal => signal.id.startsWith(kind + ':'));
        if (matches.length === 1 || kind === 'topic' && matches.length) focus[kind] = matches.at(-1)!.id;
      }
      next.context = validFocus(focus) ? { ...focus, updatedAt: now, expiresAt: now + MEMORY_LIMITS.contextMs } : null;
    }
  }
  next.learning.recentTurns = [...next.learning.recentTurns, { key, at: now }].sort((a, b) => a.at - b.at).slice(-MEMORY_LIMITS.recentTurns);
  let learned = 0;
  for (const signal of signals) {
    const existing = next.learning.interests.find(item => item.id === signal.id);
    if (existing && (existing.lastAt > now || existing.basis === 'stated' && signal.basis !== 'stated')) continue;
    if (existing) {
      existing.score = signal.basis === 'stated' ? signal.score : Math.round(Math.max(-20, Math.min(20, effectiveScore(existing, now) + signal.score)) * 1000) / 1000;
      existing.basis = signal.basis;
      existing.mentions = Math.min(1_000_000, existing.mentions + 1);
      existing.lastAt = Math.max(existing.lastAt, now);
    } else next.learning.interests.push({ ...signal, mentions: 1, firstAt: now, lastAt: now });
    learned++;
  }
  next.learning.interests.sort((a, b) => Number(b.basis === 'stated') - Number(a.basis === 'stated') || Math.abs(effectiveScore(b, now)) - Math.abs(effectiveScore(a, now)) || b.lastAt - a.lastAt || a.id.localeCompare(b.id));
  next.learning.interests = next.learning.interests.slice(0, MEMORY_LIMITS.interests);
  while (bytes(next) > MEMORY_LIMITS.bytes && next.learning.recentTurns.length > 1) next.learning.recentTurns.shift();
  if (bytes(next) > MEMORY_LIMITS.bytes) throw new Error('Memory capacity reached');
  return { state: next, changed: !equal(state, next), duplicate: false, learned };
}

export function controlMemory(state: MemoryState, change: LearningControl, now: number): { state: MemoryState; changed: boolean } {
  if (!validControl(change) || !time(now)) throw new Error('Invalid memory control');
  const next = copy(state);
  // A reset or correction wins over turns already queued before its transaction.
  if (change.enabled !== undefined || change.reset || change.clearContext || change.remove?.length || change.suppress?.length) {
    next.controlAt = Math.max(state.controlAt ?? 0, now);
  }
  if (change.enabled !== undefined) next.learning.enabled = change.enabled;
  if (change.reset) { next.learning.interests = []; next.learning.suppressed = []; next.context = null; }
  if (change.remove?.length) {
    next.learning.interests = next.learning.interests.filter(item => !change.remove!.includes(item.id));
    next.learning.suppressed = next.learning.suppressed.filter(id => !change.remove!.includes(id));
  }
  if (change.suppress?.length) {
    next.learning.interests = next.learning.interests.filter(item => !change.suppress!.includes(item.id));
    next.learning.suppressed = [...new Set([...next.learning.suppressed, ...change.suppress])];
    if (next.learning.suppressed.length > MEMORY_LIMITS.suppressed) throw new Error('Suppression capacity reached');
  }
  if (change.clearContext) next.context = null;
  // Keep replay fingerprints across a reset so an old delivery cannot immediately undo the user's correction.
  if (change.reset || change.clearContext || change.enabled !== undefined) next.activeTurn = null;
  if (bytes(next) > MEMORY_LIMITS.bytes) throw new Error('Memory capacity reached');
  return { state: next, changed: !equal(state, next) };
}

export function rememberMemory(state: MemoryState, value: ConversationFocus, key: string, now: number): { state: MemoryState; changed: boolean; remembered: boolean } {
  const focus = normalizeFocus(value);
  if (!focus || !HASH.test(key) || !time(now)) throw new Error('Invalid conversation focus');
  if (!state.learning.enabled || state.activeTurn !== key || focus.readAt && Date.parse(focus.readAt) > now) return { state, changed: false, remembered: false };
  const held = state.context;
  if (held && (held.updatedAt > now || held.game === focus.game && held.kind === focus.kind && held.source === focus.source && held.endpoint === focus.endpoint
    && held.readAt && (!focus.readAt || Date.parse(held.readAt) > Date.parse(focus.readAt)
      || Date.parse(held.readAt) === Date.parse(focus.readAt) && held.cursor && (!focus.cursor || Number(held.cursor.slice(4)) > Number(focus.cursor.slice(4)))))) {
    return { state, changed: false, remembered: false };
  }
  const next = copy(state);
  next.context = { ...(held?.topic ? { topic: held.topic } : {}), ...focus, updatedAt: now, expiresAt: now + MEMORY_LIMITS.contextMs };
  return { state: next, changed: !equal(state, next), remembered: true };
}

export function memoryView(state: MemoryState, now: number): MemoryView {
  const interests: LearningView['interests'] = state.learning.interests.flatMap(item => {
    const score = effectiveScore(item, now), name = interestName(item.id);
    if (!name || Math.abs(score) < 0.1) return [];
    const kind = item.id.startsWith('topic:') ? 'topic' : VOCAB.get(item.id)!.kind;
    return [{ id: item.id, name, kind, direction: score < 0 ? 'avoid' as const : 'interested' as const, basis: item.basis,
      strength: item.basis === 'stated' || Math.abs(score) >= 3 && item.mentions >= 3 ? 'established' as const : 'tentative' as const,
      mentions: item.mentions, lastAt: new Date(item.lastAt).toISOString() }];
  });
  return { learning: { enabled: state.learning.enabled, interests, suppressed: [...state.learning.suppressed] },
    context: state.context && state.context.updatedAt <= now && state.context.expiresAt > now ? structuredClone(state.context) : null };
}

/** Linking may not discard inferred-only state, retained focus or an explicit paused choice silently. */
export function hasMemory(state: MemoryState): boolean {
  return !state.learning.enabled || state.learning.interests.length > 0 || state.learning.suppressed.length > 0 || state.context !== null;
}

export function continuationOf(question: string, context: ConversationContext | null | undefined, now: number): { tool: 'get_game' | 'get_plays' | 'show_game' | 'get_odds'; arguments: Record<string, unknown> } | null {
  if (!context || !time(now) || context.updatedAt > now || context.expiresAt <= now) return null;
  const kind = continuationKind(question);
  if (!kind || !['game', 'odds'].includes(context.kind) || !context.game) return null;
  const args: Record<string, unknown> = { game: context.game };
  if (kind === 'plays') {
    const sequence = context.cursor && CURSOR.exec(context.cursor);
    if (sequence) args.after_seq = Number(sequence[1]);
    return { tool: 'get_plays', arguments: args };
  }
  return { tool: kind === 'odds' ? 'get_odds' : kind === 'drawing' ? 'show_game' : 'get_game', arguments: args };
}
