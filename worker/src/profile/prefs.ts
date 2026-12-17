// What the profile tools and the HTTP API share: a requested change turned into ids and checked values
// (resolveChange), a profile as the lines an answer prints (describePrefs), the connected apps as words, and the one
// way both ask the Profiles store. Name resolution happens here; the store checks only shapes, enums and caps (WP14).
// Every word printed is Shortstop's own: vocabulary names, setting values, dates, and an app's label only as quoted
// data. Nothing here logs.

import { CAPS, ID_SHAPE, PROFILES_OP, SETTINGS, TOKEN_ANYWHERE } from '../mcp/contracts.ts';
import type { AppView, DoStub, IdChange, Prefs, ProfileErrorCode, ProfileOp, ProfileReply, ProfileView, Setting } from '../mcp/contracts.ts';
import type { SourceCite } from '../mcp/types.ts';
import { MEMORY_LIMITS, interestName, validFocus } from './memory.ts';
import { entryName, NAME_MAX } from './vocab.ts';
import type { Vocabulary } from './vocab.ts';

export const PRIVACY_URL = 'https://shortstop.sh/privacy';
/** The source a profile answer cites: the profile store itself, described on the privacy page. */
export const PROFILE_CITE: SourceCite = Object.freeze({ id: 'shortstop-profile', name: 'Your Shortstop profile', url: PRIVACY_URL });
export const PRIVACY_LINE = `Everything Shortstop keeps: ${PRIVACY_URL}`;

const isObject = (value: unknown): value is Record<string, unknown> =>
  typeof value === 'object' && value !== null && !Array.isArray(value);

/** The settings in the order an answer prints them, each with the word it prints and, when no answer reads it yet, the mark. */
const ENUM_KEYS = Object.keys(SETTINGS) as Setting[];
const LABEL: Record<Setting | 'timezone' | 'locale', string> = {
  timezone: 'Time zone', locale: 'Language', odds: 'Odds', units: 'Units', spoilers: 'Spoilers', charts: 'Charts',
  card: 'Card', width: 'Width', charset: 'Charset', color: 'Colour', analytics: 'Usage analytics',
};
/** Settings kept but read by no answer in this build (second pass A18). */
export const UNUSED: Readonly<Partial<Record<Setting, string>>> = Object.freeze({
  units: 'kept; no answer converts units yet',
  color: 'answers carry no colour yet',
});
const TAKES = ['add', 'remove', 'timezone', 'locale', ...ENUM_KEYS];

// ---- Values ----

/** An IANA time zone in its canonical name ('america/chicago' is America/Chicago), or null. */
export function zoneOf(value: unknown): string | null {
  if (typeof value !== 'string' || !/^[A-Za-z][A-Za-z0-9_+\-/]{0,39}$/.test(value)) return null;
  try {
    const zone = new Intl.DateTimeFormat('en-US', { timeZone: value }).resolvedOptions().timeZone;
    return typeof zone === 'string' && zone.length <= 40 ? zone : null;
  } catch {
    return null;
  }
}

// language[-Script][-REGION]: no variant, extension or private-use subtag (Part E review S12).
const TAG = /^[A-Za-z]{2,3}(?:-[A-Za-z]{4})?(?:-(?:[A-Za-z]{2}|[0-9]{3}))?$/;

/** A language tag in Intl's canonical form ('en-gb' is en-GB), at most 35 characters and only language, script and region; else null. */
export function localeOf(value: unknown): string | null {
  if (typeof value !== 'string' || value.length > 35 || !TAG.test(value)) return null;
  let tag: string | undefined;
  try {
    [tag] = Intl.getCanonicalLocales(value);
  } catch {
    return null;
  }
  if (!tag || tag.length > 35 || !TAG.test(tag)) return null;
  return Intl.DateTimeFormat.supportedLocalesOf([tag]).length > 0 ? tag : null;
}

/** The odds format a language's region gives when none is set (E0, E5): GB and IE fractional, US and CA American, another region decimal, none American. */
export function oddsByRegion(locale: string | undefined): 'american' | 'decimal' | 'fractional' {
  const region = typeof locale === 'string' ? /-([A-Z]{2}|[0-9]{3})$/.exec(locale)?.[1] : undefined;
  if (!region) return 'american';
  if (region === 'GB' || region === 'IE') return 'fractional';
  if (region === 'US' || region === 'CA') return 'american';
  return 'decimal';
}

const settingOk = (key: Setting, value: unknown): value is string =>
  typeof value === 'string' && (SETTINGS[key] as readonly string[]).includes(value);

/** Text a caller sent, as it may be shown back: no token, nothing but letters, digits, spaces and . ' & -, at most `max`. */
export function said(value: unknown, max = 40): string {
  if (typeof value !== 'string') return '';
  const text = value
    .slice(0, 400)
    .replace(new RegExp(TOKEN_ANYWHERE.source, 'g'), ' ')
    .normalize('NFKC')
    .replace(/[^\p{L}\p{N} .'&-]/gu, ' ')
    .replace(/\s+/g, ' ')
    .trim();
  return [...text].slice(0, max).join('').trim();
}

// ---- A change, resolved ----

export type Resolved = { ok: true; change: IdChange } | { ok: false; code: 'bad-argument' | 'no-match'; why: string };
type Found = { ok: true; id: string } | { ok: false; code: 'bad-argument' | 'no-match'; why: string };

const bad = (why: string): { ok: false; code: 'bad-argument'; why: string } => ({ ok: false, code: 'bad-argument', why });

function heldIds(prefs: Prefs | null | undefined): Set<string> {
  const f = prefs?.favorites;
  return new Set(f ? [...(f.teams ?? []), ...(f.leagues ?? []), ...(f.sports ?? []), ...(f.players ?? [])] : []);
}

function choices(ids: string[], vocab: Vocabulary): string {
  const shown = ids.slice(0, 5).map((id) => {
    const entry = vocab.get(id);
    return entry ? `${id} (${entry.kind === 'team' && entry.league ? `${entry.name}, ${entry.league}` : entry.name})` : id;
  });
  return `${shown.join(', ')}${ids.length > 5 ? ` and ${ids.length - 5} more` : ''}`;
}

function find(item: unknown, side: 'add' | 'remove', vocab: Vocabulary, held: Set<string>): Found {
  if (typeof item !== 'string' || !item.trim()) return bad(`${side} takes names or ids as non-empty strings.`);
  if ([...item].length > NAME_MAX) return bad(`Each name or id in ${side} is at most ${NAME_MAX} characters.`);
  const text = item.trim();
  if (/^player:/i.test(text)) return bad('Player favourites come later: a profile follows teams, leagues and sports for now.');
  // A favourite already held can always be dropped by its id, even one the vocabulary no longer names.
  if (side === 'remove' && ID_SHAPE.test(text) && held.has(text)) return { ok: true, id: text };
  let ids = vocab.resolve(text);
  if (side === 'remove' && ids.length > 1) {
    const mine = ids.filter((id) => held.has(id));
    if (mine.length === 1) ids = mine;
  }
  if (ids.length === 1) return { ok: true, id: ids[0] };
  if (ids.length === 0) {
    return {
      ok: false,
      code: 'no-match',
      why: `"${said(text) || '?'}" is not a team, league or sport Shortstop knows. Teams are known for the NHL, MLB, NFL, NBA, WNBA, MLS and the Premier League; player favourites come later.`,
    };
  }
  return bad(`"${said(text) || '?'}" matches ${ids.length} entries: ${choices(ids, vocab)}. Pass the id of the one meant.`);
}

/**
 * set_profile's arguments (or PATCH /api/profile's body) as an IdChange: every name turned into one id, every setting
 * checked. A null or empty-string timezone or locale, and a null setting, clears it (back to the default). `held`, the
 * caller's current profile, only settles which of several matches a removal means. Refused before any store op: an
 * unknown argument, nothing to change, a name that matches nothing or several entries, a player, a bad value.
 */
export function resolveChange(args: Record<string, unknown>, vocab: Vocabulary, held?: Prefs | null): Resolved {
  if (!isObject(args)) return bad('A change is one JSON object.');
  const unknown = Object.keys(args).filter((key) => !TAKES.includes(key));
  if (unknown.length) {
    return bad(`There is no setting ${unknown.slice(0, 3).map((key) => `"${said(key, 20) || '?'}"`).join(', ')}. The profile takes ${TAKES.join(', ')}.`);
  }
  const change: IdChange = {};
  const set: NonNullable<IdChange['set']> = {};
  const clear: NonNullable<IdChange['clear']> = [];

  if (args.timezone !== undefined) {
    if (args.timezone === null || args.timezone === '') clear.push('timezone');
    else {
      const zone = zoneOf(args.timezone);
      if (!zone) return bad(`timezone "${said(args.timezone) || '?'}" is not an IANA time zone. A name such as "America/Chicago".`);
      set.timezone = zone;
    }
  }
  if (args.locale !== undefined) {
    if (args.locale === null || args.locale === '') clear.push('locale');
    else {
      const tag = localeOf(args.locale);
      if (!tag) return bad('locale takes a language tag of language, script and region only, such as "en-GB", "pt-BR" or "zh-Hant-TW", at most 35 characters.');
      set.locale = tag;
    }
  }
  for (const key of ENUM_KEYS) {
    const value = args[key];
    if (value === undefined) continue;
    if (value === null) {
      clear.push(key);
      continue;
    }
    if (!settingOk(key, value)) return bad(`${key} must be one of: ${SETTINGS[key].join(', ')}.`);
    (set as Record<string, string>)[key] = value;
  }

  const holding = heldIds(held);
  for (const side of ['add', 'remove'] as const) {
    const list = args[side];
    if (list === undefined || list === null) continue;
    if (!Array.isArray(list)) return bad(`${side} must be a list of names or ids.`);
    if (list.length > CAPS.namesPerCall) return bad(`${side} takes at most ${CAPS.namesPerCall} names or ids a call.`);
    const ids: string[] = [];
    for (const item of list) {
      const found = find(item, side, vocab, holding);
      if (!found.ok) return found;
      if (!ids.includes(found.id)) ids.push(found.id);
    }
    if (ids.length) change[side] = ids;
  }
  const both = (change.add ?? []).filter((id) => (change.remove ?? []).includes(id));
  if (both.length) return bad(`${choices(both, vocab)} is both added and removed; pass it in one of them.`);
  if (Object.keys(set).length) change.set = set;
  if (clear.length) change.clear = clear;
  if (!change.add && !change.remove && !change.set && !change.clear) {
    return bad('Nothing to change was given: add, remove or a setting such as timezone or odds.');
  }
  return { ok: true, change };
}

// ---- A profile in words ----

const names = (ids: unknown, vocab: Vocabulary): string[] =>
  (Array.isArray(ids) ? ids : []).flatMap((id) => {
    const entry = typeof id === 'string' ? vocab.get(id) : null;
    return entry ? [entryName(entry)] : []; // an id the vocabulary does not know prints nothing
  });

function settingLine(key: Setting | 'timezone' | 'locale', prefs: Prefs): string | null {
  if (key === 'timezone') {
    const zone = zoneOf(prefs.timezone);
    return zone ? `${LABEL.timezone}: ${zone}.` : null;
  }
  if (key === 'locale') {
    const tag = localeOf(prefs.locale);
    return tag ? `${LABEL.locale}: ${tag} (sets the default odds format, ${oddsByRegion(tag)}, when odds is not set).` : null;
  }
  const value = prefs[key];
  if (!settingOk(key, value)) return null; // a value no setting takes prints nothing
  if (key === 'odds' && value === 'off') return `${LABEL.odds}: off (answers Shortstop writes for other questions leave prices out; get_odds still answers).`;
  const mark = UNUSED[key];
  return mark ? `${LABEL[key]}: ${value} (${mark}).` : `${LABEL[key]}: ${value}.`;
}

/** The profile as an answer prints it, one line each: favourites by their names, then each setting it holds. [] when empty. */
export function describePrefs(prefs: Prefs, vocab: Vocabulary): string[] {
  const lines: string[] = [];
  const f = isObject(prefs?.favorites) ? prefs.favorites : null;
  for (const [kind, label] of [['teams', 'Teams'], ['leagues', 'Leagues'], ['sports', 'Sports']] as const) {
    const n = names(f?.[kind], vocab);
    if (n.length) lines.push(`${label}: ${n.join(', ')}.`);
  }
  if (!isObject(prefs)) return lines;
  for (const key of ['timezone', 'locale', ...ENUM_KEYS] as const) {
    const line = settingLine(key, prefs);
    if (line) lines.push(line);
  }
  return lines;
}

/** Learned labels come from the catalogue, never saved user or source prose. */
export function describeMemory(view: ProfileView): string[] {
  const memory = view.memory;
  if (!memory) return [];
  const interests = memory.learning.interests.flatMap((item) => {
    const name = interestName(item.id);
    return name ? [`${name} (${item.direction === 'avoid' ? 'avoid' : 'interested'}, ${item.basis}, ${item.strength})`] : [];
  });
  const lines = [memory.learning.enabled ? 'Learning: on.' : 'Learning: paused; new turns do not update interests or recent context.',
    interests.length ? `Learned interests, separate from chosen favourites: ${interests.join('; ')}.` : 'No learned interests saved.'];
  const suppressed = memory.learning.suppressed.map(interestName).filter(Boolean);
  if (suppressed.length) lines.push(`Not learning: ${suppressed.join(', ')}.`);
  if (memory.context) {
    const focus = memory.context;
    const refs = [focus.game, ...[focus.team, focus.league, focus.sport, focus.topic].flatMap(id => id ? [interestName(id) ?? id] : []), focus.source, focus.endpoint].filter(Boolean);
    lines.push(`Recent context: ${refs.join(', ') || focus.kind}${focus.cursor ? `, ${focus.cursor}` : ''}. Only a reference is saved; follow-ups recheck the source.`);
  }
  lines.push('set_profile learning can pause, remove or suppress interests, reset learning, or clear_context. Full question text is not stored.');
  return lines;
}

/** The settings a profile holds that no answer reads yet: what the API reply lists as kept but unused. */
export function unusedOf(prefs: Prefs): string[] {
  return (Object.keys(UNUSED) as Setting[]).filter((key) => isObject(prefs) && settingOk(key, prefs[key]));
}

/** What one change did, in words: 'Following: Boston Bruins (NHL). Times in America/New_York. Odds: decimal.' */
export function changeWords(change: IdChange, vocab: Vocabulary): string {
  const parts: string[] = [];
  const added = names(change.add, vocab);
  if (added.length) parts.push(`Following: ${added.join(', ')}.`);
  if (change.remove?.length) {
    const removed = names(change.remove, vocab);
    parts.push(removed.length ? `No longer following: ${removed.join(', ')}.` : 'Removed a favourite Shortstop no longer names.');
  }
  const set = change.set ?? {};
  for (const key of ['timezone', 'locale', ...ENUM_KEYS] as const) {
    const value = (set as Record<string, unknown>)[key];
    if (typeof value !== 'string') continue;
    parts.push(key === 'timezone' ? `Times in ${value}.` : `${LABEL[key]}: ${value}.`);
  }
  if (change.clear?.length) parts.push(`Back to the default: ${change.clear.map((key) => LABEL[key].toLowerCase()).join(', ')}.`);
  return parts.join(' ');
}

// ---- Connected apps ----

// The labels Shortstop itself gives (E0); any other label is the host an app chose, shown only as quoted data.
const KNOWN_APPS = new Set(['Claude', 'ChatGPT', 'Claude Code', 'API key']);
const HOST = /^(?=.{1,253}$)[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?(?:\.[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?)*(?::\d{1,5})?$/;

/** An app as an answer names it: a label Shortstop gives as it is, a host as `an app at "<host>"`, anything else unnamed. */
export function appName(label: unknown): string {
  if (typeof label !== 'string') return 'an app';
  const text = label.trim();
  if (KNOWN_APPS.has(text)) return text;
  const host = text.toLowerCase();
  if (HOST.test(host)) return `an app at "${host}"`;
  if (/^an app on this computer\b/i.test(text)) return 'an app on this computer';
  return 'an app (its name is not shown)';
}

/** A day as YYYY-MM-DD from what the store gave, or null. */
export const dayOf = (value: unknown): string | null =>
  typeof value === 'string' && /^\d{4}-\d\d-\d\d/.test(value) ? value.slice(0, 10) : null;

function appWords(app: AppView): string {
  const name = appName(app.label);
  const since = dayOf(app.created);
  if (app.self) return `${name} (this app${since ? `, since ${since}` : ''})`;
  const seen = dayOf(app.seen);
  const when = [since && `since ${since}`, seen && `last used ${seen}`].filter(Boolean).join(', ');
  return when ? `${name} (${when})` : name;
}

const appsIn = (view: ProfileView): AppView[] => (Array.isArray(view.apps) ? view.apps.filter(isObject) as unknown as AppView[] : []);

/** 'Connected: Claude (this app, since 2026-12-15); ChatGPT (since 2026-12-10, last used 2026-12-14).' This app first. */
export function appsLine(view: ProfileView): string {
  const apps = appsIn(view);
  const ordered = [...apps.filter((a) => a.self), ...apps.filter((a) => !a.self)];
  return `Connected: ${ordered.length ? ordered.map(appWords).join('; ') : 'no app'}.`;
}

/** Every app but this one, in words, or null when there is none. */
export function othersWords(view: ProfileView): string | null {
  const others = appsIn(view).filter((a) => !a.self);
  return others.length ? others.map(appWords).join('; ') : null;
}

/** The apps as data, the same words as the text, with no id and no label as stored. */
export function appsData(view: ProfileView): Array<Record<string, unknown>> {
  return appsIn(view).map((app) => ({
    app: appName(app.label),
    via: app.via === 'key' ? 'key' : 'oauth',
    since: dayOf(app.created),
    last_used: dayOf(app.seen),
    this_app: app.self === true,
  }));
}

/** The profile as data: favourites with their names, the settings it holds, which of them no answer reads yet, and the apps. */
export function profileData(view: ProfileView, vocab: Vocabulary): Record<string, unknown> {
  const prefs = isObject(view.prefs) ? (view.prefs as Prefs) : ({ v: 1, favorites: { teams: [], players: [], leagues: [], sports: [] } } as Prefs);
  const listed = (ids: unknown) => (Array.isArray(ids) ? ids : []).flatMap((id) => {
    const entry = typeof id === 'string' ? vocab.get(id) : null;
    return entry ? [{ id: entry.id, name: entryName(entry) }] : [];
  });
  const settings: Record<string, string> = {};
  const zone = zoneOf(prefs.timezone);
  if (zone) settings.timezone = zone;
  const tag = localeOf(prefs.locale);
  if (tag) settings.locale = tag;
  for (const key of ENUM_KEYS) if (settingOk(key, prefs[key])) settings[key] = prefs[key] as string;
  return {
    how: view.how === 'explicit' ? 'explicit' : 'silent',
    created: dayOf(view.created),
    following: { teams: listed(prefs.favorites?.teams), leagues: listed(prefs.favorites?.leagues), sports: listed(prefs.favorites?.sports) },
    settings,
    unused: unusedOf(prefs),
    apps: appsData(view),
    ...(view.memory ? { learning: view.memory.learning, context: view.memory.context } : {}),
  };
}

/** A ProfileView as the store sent it, when it has the parts an answer reads; else null. */
export function viewOf(value: unknown): ProfileView | null {
  if (!isObject(value) || !isObject(value.prefs) || !Array.isArray(value.apps)) return null;
  if (value.memory !== undefined) {
    const memory = value.memory;
    if (!isObject(memory) || !isObject(memory.learning)) return null;
    const learning = memory.learning;
    if (typeof learning.enabled !== 'boolean' || !Array.isArray(learning.interests) || learning.interests.length > MEMORY_LIMITS.interests
      || !Array.isArray(learning.suppressed) || learning.suppressed.length > MEMORY_LIMITS.suppressed
      || !learning.suppressed.every(id => typeof id === 'string' && interestName(id) !== null)
      || !learning.interests.every(item => isObject(item) && typeof item.id === 'string' && interestName(item.id) !== null
        && item.name === interestName(item.id) && ['team', 'league', 'sport', 'topic'].includes(item.kind as string)
        && ['interested', 'avoid'].includes(item.direction as string) && ['stated', 'inferred'].includes(item.basis as string)
        && ['tentative', 'established'].includes(item.strength as string) && Number.isSafeInteger(item.mentions) && (item.mentions as number) > 0
        && typeof item.lastAt === 'string' && Number.isFinite(Date.parse(item.lastAt)))) return null;
    if (memory.context !== null) {
      if (!isObject(memory.context)) return null;
      const { updatedAt, expiresAt, ...focus } = memory.context;
      if (!Number.isSafeInteger(updatedAt) || !Number.isSafeInteger(expiresAt) || (expiresAt as number) - (updatedAt as number) !== MEMORY_LIMITS.contextMs || !validFocus(focus)) return null;
    }
  }
  return value as unknown as ProfileView;
}

// ---- The store ----

const CODES: ReadonlySet<string> = new Set<ProfileErrorCode>(['invalid_token', 'invalid_grant', 'invalid_client', 'bad-argument', 'no-match', 'busy', 'refused']);

/**
 * One op to the Profiles store (POST https://profiles/op), its reply read whatever the status. A store that cannot be
 * reached, or answers with something that is not a reply, is `busy`.
 */
export async function askStore<T>(stub: DoStub, op: ProfileOp): Promise<ProfileReply<T>> {
  try {
    const res = await stub.fetch(PROFILES_OP, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(op) });
    const body: unknown = await res.json();
    if (isObject(body) && body.ok === true && 'value' in body) return { ok: true, value: body.value as T };
    if (isObject(body) && body.ok === false && typeof body.code === 'string' && CODES.has(body.code)) {
      const retry = typeof body.retryAfterS === 'number' && Number.isFinite(body.retryAfterS) ? Math.max(0, Math.ceil(body.retryAfterS)) : undefined;
      return { ok: false, code: body.code as ProfileErrorCode, why: typeof body.why === 'string' ? body.why : '', ...(retry !== undefined ? { retryAfterS: retry } : {}) };
    }
  } catch {
    // the store could not be reached or did not answer JSON
  }
  return { ok: false, code: 'busy', why: 'the profile store did not answer' };
}

// ---- Link codes ----

/** A link code as typed, read forgivingly (O is 0, I and L are 1, spaces and dashes dropped), as XXXX-XXXX; else null. */
export function linkCodeOf(input: unknown): string | null {
  if (typeof input !== 'string' || input.length > 20) return null;
  const s = input.toUpperCase().replace(/[\s-]/g, '').replace(/O/g, '0').replace(/[IL]/g, '1');
  return /^[0-9A-HJKMNP-TV-Z]{8}$/.test(s) ? `${s.slice(0, 4)}-${s.slice(4)}` : null;
}
