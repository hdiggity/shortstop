// The profile store: one SQLite-backed Durable Object, `Profiles`, named `profiles` (PLAN E3). It answers only
// POST https://profiles/op with a ProfileOp body and runs the retention sweep from its own alarm every hour.
//
// Rules every op keeps:
// - Hash first, then one transaction: every await (WebCrypto) comes before the op's one transactionSync, so no read
//   is ever separated from the write that depends on it. The only statement outside it reads the hour's address key,
//   which the hash needs; a new hour's key is made in memory and kept by the op's transaction. In the rare case that
//   another op kept one meanwhile, the op is worked out again under that key: a second transaction, once.
// - A refusal writes nothing: every cap is read before anything is counted, and a refusal that comes after a write in
//   the same op rolls the whole transaction back.
// - A row count is only ever compared with 0: the platform's count includes the index entries a write touches.
// - An address is never stored: only the first 16 bits of HMAC-SHA-256 under a random key made for each clock hour,
//   over the IPv4 address or the IPv6 /48. Keys and counters go 2 hours after their hour starts.
// - Every op on a profile names a grant alone and acts on the profile that grant belongs to now, found inside the same
//   transaction, so a cached caller can never act after a disconnect or on a profile it has left.
// - No console line holds a token, code, handle, id, label, setting value, client address or network address.

import { CAPS, EMPTY_PREFS, PROFILES_OP, SCOPE, SETTINGS, idParts, macKey, tokenCheck } from '../mcp/contracts.ts';
import type {
  AppView, Caller, ClientDoc, CodeRequest, FavoriteKind, IdChange, Prefs, ProfileErrorCode, ProfileOp, ProfileReply,
  ProfileView, Setting, TokenSet,
} from '../mcp/contracts.ts';
import { storageSql } from '../sql.ts';
import type { Sql, SqlStorage, SqlValue } from '../sql.ts';
import { mintCode, mintId, mintLinkCode, mintToken, pkceChallenge, readLinkCode, sha256hex } from './tokens.ts';
import type { Random } from './tokens.ts';
import {
  MEMORY_LIMITS, controlMemory, emptyMemory, hasMemory, memoryView, observeMemory, parseMemory, rememberMemory,
  validControl, validFocus, validTurn,
} from './memory.ts';
import type { ConversationContext, LearnedInterest, MemoryState, MemoryView } from './memory.ts';
import { ANALYTICS_SCHEMA, AnalyticsDelivery, enqueueAnalyticsErasure } from './analytics.ts';
import { createProfileAnalyticsId } from '../analytics/identity.ts';
import { analyticsCollectionStatus, analyticsProfileStatus, sendAnalyticsEvents } from '../analytics/mixpanel.ts';
import type { AnalyticsEnv, AnalyticsDependencies } from '../analytics/mixpanel.ts';
import { sanitizeAnalyticsEvent } from '../analytics/schema.ts';
import type { AnalyticsEvent } from '../analytics/schema.ts';

const MINUTE = 60_000;
const HOUR = 60 * MINUTE;
const DAY = 24 * HOUR;

/** Every limit the store applies, in one place. Times in ms unless named otherwise. */
export const STORE_LIMITS = Object.freeze({
  accessSeconds: 3600,                 // an access token lives an hour
  codeMs: 10 * MINUTE,                 // authorization codes, pending approvals and link codes
  grantIdleDays: 180,                  // a connection or key unused this long is gone
  keyLifeDays: CAPS.keyLifeDays,       // and a key this long after it was made, used or not
  clientIdleDays: 30,                  // a self-registered app unused this long is gone
  counterMs: 2 * HOUR,                 // per-hour counters and hour keys, from the start of their hour
  sweepEveryMs: HOUR,
  profilesPerDay: 2000,                // new profiles, silent and explicit together
  registrationsPerDay: 2000,
  guessesPerDay: 2000,                 // wrong link codes, link-use and claim together
  authorizePerHour: 20,                // per address bucket
  createPerHour: 20,
  registerPerHour: 60,
  docFetchesPerHour: CAPS.docFetchesPerHour,
  guessesPerConnection: 5,             // wrong link codes per connection an hour (link-use)
  guessesPerBucket: 20,                // per address bucket an hour (claim)
  lowered: 2,                          // a bucket's hourly allowance past three quarters of a daily cap
  changesPerDay: CAPS.changesPerDay,   // per profile: set and link-make
  observationsPerDay: 1000,            // separate from chosen preferences and privacy controls
  rowsPerDay: CAPS.storeRowsPerDay,    // the object's own write ceiling
});
const L = STORE_LIMITS;

/** The tables (PLAN E3): profiles-core.mjs's, plus replay history, hour_keys and meta. Times are ms, days YYYY-MM-DD in UTC. */
export const SCHEMA = `
CREATE TABLE IF NOT EXISTS profiles (
  id TEXT PRIMARY KEY,                 -- prf_ and 26 characters, 128 random bits
  prefs TEXT NOT NULL,                 -- Prefs as JSON, at most 2,048 bytes: ids, enums, a zone and a language tag
  how TEXT NOT NULL,                   -- silent (made on connect) or explicit (asked for)
  created_day TEXT NOT NULL,           -- the day it was made: nothing finer is kept
  seen_day TEXT NOT NULL,              -- the last day one of its grants was used
  writes INTEGER NOT NULL DEFAULT 0,   -- changes made on writes_day, for the per-profile daily cap
  writes_day TEXT NOT NULL DEFAULT ''
) WITHOUT ROWID;
CREATE TABLE IF NOT EXISTS profile_memory (
  profile_id TEXT PRIMARY KEY,
  state TEXT NOT NULL CHECK (length(CAST(state AS BLOB)) <= 24576) -- interests, controls, turn hashes and semantic references only
) WITHOUT ROWID;
CREATE TABLE IF NOT EXISTS grants (
  id TEXT PRIMARY KEY,                 -- grt_ and 26 characters: one connected app, or one key
  profile_id TEXT NOT NULL,
  kind TEXT NOT NULL,                  -- oauth or key
  client TEXT NOT NULL,                -- the app's client id (a document address or a cli_ id), or api for a key
  label TEXT NOT NULL,                 -- what the person is shown: Claude, API key, or the host of the app's address
  resource TEXT NOT NULL,              -- the MCP address for an oauth grant, * for a key
  access_hash TEXT UNIQUE,             -- SHA-256 of the access token, or of the key
  access_exp INTEGER,                  -- when the access token ends; null for a key
  refresh_hash TEXT UNIQUE,            -- SHA-256 of the current refresh token
  refresh_prev TEXT,                   -- the one before it, good until the current one is first used
  refresh_spent TEXT,                  -- the latest retired token; retired_refresh keeps all the earlier hashes
  created_day TEXT NOT NULL,           -- a key's absolute life counts from this day
  seen_day TEXT NOT NULL               -- the last day it was used, written at most once a day
) WITHOUT ROWID;
CREATE INDEX IF NOT EXISTS grants_profile ON grants(profile_id);
CREATE INDEX IF NOT EXISTS grants_prev ON grants(refresh_prev);
CREATE INDEX IF NOT EXISTS grants_spent ON grants(refresh_spent);
CREATE TABLE IF NOT EXISTS retired_refresh (
  hash TEXT PRIMARY KEY,               -- every refresh hash replaced or retired, including a lost-reply retry
  grant_id TEXT NOT NULL               -- kept until this connection ends, so any old token can revoke its family
) WITHOUT ROWID;
CREATE INDEX IF NOT EXISTS retired_refresh_grant ON retired_refresh(grant_id);
CREATE TABLE IF NOT EXISTS codes (
  hash TEXT PRIMARY KEY,               -- SHA-256 of an authorization code or of a pending approval's handle
  state TEXT NOT NULL,                 -- code or pending
  request TEXT NOT NULL,               -- the CodeRequest as JSON
  exp INTEGER NOT NULL
) WITHOUT ROWID;
CREATE TABLE IF NOT EXISTS link_codes (
  hash TEXT PRIMARY KEY,               -- SHA-256 of the code's eight characters
  profile_id TEXT NOT NULL,
  exp INTEGER NOT NULL
) WITHOUT ROWID;
CREATE INDEX IF NOT EXISTS link_codes_profile ON link_codes(profile_id);
CREATE TABLE IF NOT EXISTS clients (
  id TEXT PRIMARY KEY,                 -- cli_ and 26 characters: self-registered apps only
  doc TEXT NOT NULL,                   -- ClientDoc as JSON: its redirect addresses and the name it gave
  seen_day TEXT NOT NULL
) WITHOUT ROWID;
CREATE TABLE IF NOT EXISTS counters (
  name TEXT NOT NULL,                  -- what is counted and for whom: a 16-bit address bucket, a grant, or everyone
  period TEXT NOT NULL,                -- the clock hour or the day counted
  n INTEGER NOT NULL,
  exp INTEGER NOT NULL,                -- 2 hours after the hour starts, or the next midnight for a day
  PRIMARY KEY (name, period)
) WITHOUT ROWID;
CREATE INDEX IF NOT EXISTS counters_exp ON counters(exp);
CREATE TABLE IF NOT EXISTS hour_keys (hour TEXT PRIMARY KEY, key BLOB) WITHOUT ROWID;
CREATE TABLE IF NOT EXISTS meta (k TEXT PRIMARY KEY, v TEXT) WITHOUT ROWID;
${ANALYTICS_SCHEMA}
`;

// ---- small helpers ----

const encoder = new TextEncoder();
const dayOf = (ms: number): string => new Date(ms).toISOString().slice(0, 10);
const hourOf = (ms: number): string => new Date(ms).toISOString().slice(0, 13);
const hourStart = (ms: number): number => Math.floor(ms / HOUR) * HOUR;
const nextMidnight = (ms: number): number => Math.floor(ms / DAY) * DAY + DAY;
const secondsUntil = (at: number, now: number): number => Math.max(1, Math.ceil((at - now) / 1000));
/** The latest day that is already too old: anything last marked on or before it has lived `days` days. */
const cutoff = (now: number, days: number): string => dayOf(now - days * DAY);
const isObject = (value: unknown): value is Record<string, unknown> =>
  typeof value === 'object' && value !== null && !Array.isArray(value);
const bytesOf = (text: string): number => encoder.encode(text).length;

const ok = <T>(value: T): ProfileReply<T> => ({ ok: true, value });
function fail(code: ProfileErrorCode, why: string, retryAfterS?: number): ProfileReply<never> {
  return retryAfterS === undefined ? { ok: false, code, why } : { ok: false, code, why, retryAfterS };
}
/** Every failed token reads the same, so nobody can tell an expired token from one never issued. */
const denied = (): ProfileReply<never> => fail('invalid_token', 'The token is unknown, expired or revoked.');
const noGrant = (): ProfileReply<never> => fail('invalid_token', 'This connection is unknown, expired or disconnected.');
const badCode = (): ProfileReply<never> => fail('invalid_grant', 'The code is unknown, used or expired.');
const wrongLink = (): ProfileReply<never> =>
  fail('no-match', 'That code did not work. Codes last 10 minutes and work once: make a new one in the app that has the profile.');

/** Thrown inside a transaction to roll it back and answer with the reply it carries. */
class Refusal extends Error {
  readonly reply: ProfileReply<never>;
  constructor(reply: ProfileReply<never>) {
    super('refused');
    this.reply = reply;
  }
}

/** The op's statements, with the rows they wrote added up, for the day's write ceiling. */
class Writes {
  readonly sql: Sql;
  written = 0;
  constructor(sql: Sql) {
    this.sql = sql;
  }
  run(text: string, ...args: SqlValue[]): number {
    const n = this.sql.run(text, ...args);
    this.written += n;
    return n;
  }
  one<T>(text: string, ...args: SqlValue[]): T | null {
    return this.sql.one<T>(text, ...args);
  }
  all<T>(text: string, ...args: SqlValue[]): T[] {
    return this.sql.all<T>(text, ...args);
  }
}

/** The rows the store has written today (inserts, updates and deletes, as the platform bills them). */
function rowsHeld(sql: Sql, now: number): number {
  const row = sql.one<{ v: string | null }>("SELECT v FROM meta WHERE k = 'rows'");
  if (!row?.v) return 0;
  const held = JSON.parse(row.v) as { day: string; n: number };
  return held.day === dayOf(now) ? held.n : 0;
}

/** Adds `rows`, and the row this write itself is, to today's tally. Called inside the transaction that wrote them. */
function tally(sql: Sql, now: number, rows: number): void {
  const n = rowsHeld(sql, now) + rows + 1;
  sql.run("INSERT INTO meta (k, v) VALUES ('rows', ?) ON CONFLICT (k) DO UPDATE SET v = excluded.v", JSON.stringify({ day: dayOf(now), n }));
}

/** One op's transaction: fn's reply, its writes added to the tally, or a Refusal's reply with nothing written. */
function transact<T>(sql: Sql, now: number, fn: (w: Writes) => ProfileReply<T>): ProfileReply<T> {
  let out: ProfileReply<T> | undefined;
  try {
    sql.batch(() => {
      const w = new Writes(sql);
      out = fn(w);
      if (w.written > 0) tally(sql, now, w.written);
    });
  } catch (err) {
    if (err instanceof Refusal) return err.reply;
    throw err;
  }
  return out as ProfileReply<T>;
}

// ---- the write ceiling and the counters ----

function ceiling(w: Writes, now: number): void {
  if (rowsHeld(w.sql, now) >= L.rowsPerDay) {
    throw new Refusal(fail('busy', 'Shortstop is not taking new sign-ins or changes today. Try again after 00:00 UTC.', secondsUntil(nextMidnight(now), now)));
  }
}

const counted = (w: Writes, name: string, period: string): number =>
  w.one<{ n: number }>('SELECT n FROM counters WHERE name = ? AND period = ?', name, period)?.n ?? 0;

/** A bucket's allowance for an hour: `normal`, or 2 once three quarters of the related daily cap are used. */
const allowance = (normal: number, today: number, dailyCap: number): number =>
  today * 4 >= dailyCap * 3 ? Math.min(L.lowered, normal) : normal;

type Span = 'hour' | 'day';
/** A cap on `name` per clock hour or UTC day, and the reason given when it is reached. */
interface Cap { name: string; span: Span; cap: number; why: string }

/** Counts one more of `name` this hour (or today). Hourly counters end 2 hours after their hour starts. */
function countOne(w: Writes, name: string, span: Span, now: number): void {
  w.run(
    'INSERT INTO counters (name, period, n, exp) VALUES (?, ?, 1, ?) ON CONFLICT (name, period) DO UPDATE SET n = n + 1',
    name, span === 'hour' ? hourOf(now) : dayOf(now), span === 'hour' ? hourStart(now) + L.counterMs : nextMidnight(now),
  );
}

/**
 * Refuses with busy at the first cap already reached, else keeps the hour's new address key, if any, and counts one
 * more of each. Every cap is read before anything is written, so a refusal writes nothing, not even a row rolled back.
 */
function limits(w: Writes, now: number, bucket: Bucket | null, caps: Cap[]): void {
  for (const c of caps) {
    if (counted(w, c.name, c.span === 'hour' ? hourOf(now) : dayOf(now)) >= c.cap) {
      throw new Refusal(fail('busy', c.why, secondsUntil(c.span === 'hour' ? hourStart(now) + HOUR : nextMidnight(now), now)));
    }
  }
  if (bucket) keepKey(w, bucket);
  for (const c of caps) countOne(w, c.name, c.span, now);
}

/** New profiles a day, silent (exchange) and explicit (create) together. */
const PROFILES_TODAY: Cap = { name: 'profiles', span: 'day', cap: L.profilesPerDay, why: 'Shortstop is not making new profiles today. Try again after 00:00 UTC.' };

/** Counts one wrong guess for `name` this hour and for everyone today. Never refuses: the caps were checked first. */
function guessed(w: Writes, name: string, now: number): void {
  countOne(w, name, 'hour', now);
  countOne(w, 'guesses', 'day', now);
}

/** Refuses before a code is tried when `name` or everyone has guessed wrong too often. Writes nothing. */
function guessesLeft(w: Writes, name: string, normal: number, now: number): void {
  const today = counted(w, 'guesses', dayOf(now));
  if (today >= L.guessesPerDay) {
    throw new Refusal(fail('busy', 'Linking is paused until 00:00 UTC. Nothing was changed.', secondsUntil(nextMidnight(now), now)));
  }
  if (counted(w, name, hourOf(now)) >= allowance(normal, today, L.guessesPerDay)) {
    throw new Refusal(fail('busy', 'Too many wrong codes. Try again next hour.', secondsUntil(hourStart(now) + HOUR, now)));
  }
}

// ---- addresses ----

function ipv4(text: string): number[] | null {
  const m = /^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/.exec(text);
  if (!m) return null;
  const parts = m.slice(1).map(Number);
  return parts.every((n) => n <= 255) ? parts : null;
}

/** An IPv6 address as its eight 16-bit groups, with `::` and a trailing dotted IPv4 part read; null when malformed. */
function ipv6(text: string): number[] | null {
  let s = text;
  let tail: number[] = [];
  const dotted = /:(\d{1,3}(?:\.\d{1,3}){3})$/.exec(s);
  if (dotted) {
    const p = ipv4(dotted[1]);
    if (!p) return null;
    tail = [(p[0] << 8) | p[1], (p[2] << 8) | p[3]];
    s = s.slice(0, s.length - dotted[1].length);
    if (!s.endsWith('::')) s = s.slice(0, -1);
  }
  const halves = s.split('::');
  if (halves.length > 2) return null;
  const read = (part: string): number[] | null => {
    if (part === '') return [];
    const out: number[] = [];
    for (const group of part.split(':')) {
      if (!/^[0-9a-f]{1,4}$/.test(group)) return null;
      out.push(parseInt(group, 16));
    }
    return out;
  };
  const left = read(halves[0]);
  const right = halves.length === 2 ? read(halves[1]) : [];
  if (!left || !right) return null;
  const given = left.length + right.length + tail.length;
  if (halves.length === 1) return given === 8 ? [...left, ...tail] : null;
  return given <= 7 ? [...left, ...new Array<number>(8 - given).fill(0), ...right, ...tail] : null;
}

/**
 * What an address is counted as: an IPv4 address, or an IPv6 address's /48 (counting /64s would let one /48 act as
 * 65,536 addresses). An IPv4-mapped IPv6 address counts as its IPv4 address; anything else as itself, cut short.
 */
export function addressKey(address: string): string {
  let text = typeof address === 'string' ? address.trim().toLowerCase() : '';
  if (text.startsWith('[') && text.includes(']')) text = text.slice(1, text.indexOf(']'));
  if (text.includes('%')) text = text.slice(0, text.indexOf('%'));
  const four = ipv4(text);
  if (four) return four.join('.');
  const groups = text.includes(':') ? ipv6(text) : null;
  if (groups) {
    if (groups.slice(0, 5).every((g) => g === 0) && groups[5] === 0xffff) {
      return [groups[6] >> 8, groups[6] & 255, groups[7] >> 8, groups[7] & 255].join('.');
    }
    return `${groups.slice(0, 3).map((g) => g.toString(16)).join(':')}::/48`;
  }
  return `other:${text.slice(0, 64)}`;
}

/** An address's bucket this hour, and the hour's key when this op made it and its transaction must keep it. */
interface Bucket { bucket: string; hour: string; fresh: Uint8Array | null }

/** Thrown in an op's transaction when another op kept a different key for the hour while this one hashed. */
class KeyRace extends Error {}

/**
 * The address's bucket this hour, `b:` and 4 hex digits: the first 16 bits of HMAC-SHA-256 under the hour's random
 * key. About 65,000 IPv4 addresses share each bucket, so even with the key a stored bucket names no one. A new hour's
 * key is made here in memory and written by the op's own transaction (keepKey), so a refused op leaves nothing.
 */
async function bucketOf(sql: Sql, address: string, now: number, random: Random): Promise<Bucket> {
  const hour = hourOf(now);
  const row = sql.one<{ key: Uint8Array }>('SELECT key FROM hour_keys WHERE hour = ?', hour);
  const fresh = row ? null : random(32).slice(0, 32);
  if (fresh && fresh.length !== 32) throw new Error('random source gave fewer than 32 bytes');
  const bytes = new Uint8Array(row ? row.key : (fresh as Uint8Array)); // a copy, on its own ArrayBuffer
  const key = await crypto.subtle.importKey('raw', bytes, { name: 'HMAC', hash: 'SHA-256' }, false, ['sign']);
  const mac = new Uint8Array(await crypto.subtle.sign('HMAC', key, encoder.encode(addressKey(address))));
  return { bucket: `b:${((mac[0] << 8) | mac[1]).toString(16).padStart(4, '0')}`, hour, fresh };
}

/** Keeps the hour's new key, inside the op's transaction; a key kept by another op meanwhile means hashing again. */
function keepKey(w: Writes, b: Bucket): void {
  if (!b.fresh) return;
  if (w.run('INSERT OR IGNORE INTO hour_keys (hour, key) VALUES (?, ?)', b.hour, b.fresh.slice().buffer) === 0) throw new KeyRace();
}

/** An op counted by address: run once, or a second time under the key another op kept while the first hashed. */
async function byAddress<T>(sql: Sql, address: string, now: number, random: Random, run: (b: Bucket) => Promise<ProfileReply<T>>): Promise<ProfileReply<T>> {
  try {
    return await run(await bucketOf(sql, address, now, random));
  } catch (err) {
    if (!(err instanceof KeyRace)) throw err;
  }
  return run(await bucketOf(sql, address, now, random)); // the key is kept now, so this cannot race again
}

// ---- what a profile holds ----

const PREF_KEYS = ['timezone', 'locale', 'odds', 'units', 'spoilers', 'charts', 'card', 'width', 'charset', 'color', 'analytics'] as const;
type PrefKey = (typeof PREF_KEYS)[number];
const isPrefKey = (key: unknown): key is PrefKey => typeof key === 'string' && (PREF_KEYS as readonly string[]).includes(key);
const FAVORITE_OF: Readonly<Record<string, FavoriteKind>> = Object.freeze({ team: 'teams', player: 'players', league: 'leagues', sport: 'sports' });
const FAVORITE_KINDS: readonly FavoriteKind[] = ['teams', 'players', 'leagues', 'sports'];

/** IANA zones Intl lists, by lower case, so `america/chicago` is kept as `America/Chicago`. */
const ZONES = new Map<string, string>(['UTC', ...Intl.supportedValuesOf('timeZone')].map((z) => [z.toLowerCase(), z]));

/** A time zone Intl accepts, named the IANA way (never an offset such as +05:30), or null. */
function zoneOf(value: unknown): string | null {
  if (typeof value !== 'string' || value.length > 40) return null;
  const listed = ZONES.get(value.toLowerCase());
  if (listed) return listed;
  if (!/^[A-Za-z]+(?:\/[A-Za-z0-9_+-]+){1,2}$/.test(value)) return null;
  try {
    new Intl.DateTimeFormat('en-US', { timeZone: value });
  } catch {
    return null; // Intl's RangeError is the answer: not a zone
  }
  return value;
}

/** A language tag of the form language[-Script][-REGION] in Intl's canonical form, at most 35 characters, or null. */
function languageOf(value: unknown): string | null {
  if (typeof value !== 'string' || value.length > 35) return null;
  let tag: string | undefined;
  try {
    [tag] = Intl.getCanonicalLocales(value);
  } catch {
    return null; // Intl's RangeError is the answer: not a language tag
  }
  return tag !== undefined && tag.length <= 35 && /^[a-z]{2,3}(?:-[A-Z][a-z]{3})?(?:-(?:[A-Z]{2}|[0-9]{3}))?$/.test(tag) ? tag : null;
}

/** Prefs in one fixed key order, so equal choices are equal text and the size check is stable. */
function canonical(prefs: Prefs): Prefs {
  const out: Prefs = {
    v: 1,
    favorites: { teams: [...prefs.favorites.teams], players: [...prefs.favorites.players], leagues: [...prefs.favorites.leagues], sports: [...prefs.favorites.sports] },
  };
  const from = prefs as unknown as Record<string, unknown>;
  const to = out as unknown as Record<string, unknown>;
  for (const key of PREF_KEYS) if (from[key] !== undefined) to[key] = from[key];
  return out;
}

const readPrefs = (text: string): Prefs => canonical(JSON.parse(text) as Prefs);
const EMPTY_TEXT = JSON.stringify(canonical(EMPTY_PREFS as Prefs));
const holdsSettings = (prefs: Prefs): boolean => JSON.stringify(canonical(prefs)) !== EMPTY_TEXT;

/** A change, checked for shape, enums and caps only (WP16 has already turned every name into an id). */
function checkChange(value: unknown): Required<Pick<IdChange, 'add' | 'remove' | 'clear'>> & { set: Record<string, string> } | string {
  if (!isObject(value)) return 'The change must be an object.';
  if (Object.keys(value).some((key) => !['add', 'remove', 'set', 'clear'].includes(key))) return 'A change takes add, remove, set and clear only.';
  const ids = (list: unknown, name: string): string[] | string => {
    if (list === undefined) return [];
    if (!Array.isArray(list) || list.length > CAPS.namesPerCall) return `${name} takes at most ${CAPS.namesPerCall} ids.`;
    if (!list.every((id) => typeof id === 'string' && idParts(id) !== null)) return `${name} takes ids only, such as team:nhl.nhl.BOS.`;
    return [...new Set(list as string[])];
  };
  const add = ids(value.add, 'add');
  if (typeof add === 'string') return add;
  const remove = ids(value.remove, 'remove');
  if (typeof remove === 'string') return remove;
  if (add.some((id) => remove.includes(id))) return 'An id cannot be added and removed in one change.';
  const set: Record<string, string> = {};
  if (value.set !== undefined) {
    if (!isObject(value.set)) return 'set must be an object.';
    for (const [key, given] of Object.entries(value.set)) {
      if (given === undefined) continue;
      if (!isPrefKey(key)) return 'set takes timezone, locale and the eight settings only.';
      if (key === 'timezone') {
        const zone = zoneOf(given);
        if (!zone) return 'timezone must be an IANA zone such as America/New_York.';
        set.timezone = zone;
      } else if (key === 'locale') {
        const tag = languageOf(given);
        if (!tag) return 'locale must be a language tag such as en-GB: a language, then a script or region if needed.';
        set.locale = tag;
      } else {
        const allowed = SETTINGS[key as Setting] as readonly string[];
        if (typeof given !== 'string' || !allowed.includes(given)) return `${key} must be one of: ${allowed.join(', ')}.`;
        set[key] = given;
      }
    }
  }
  const clear: Array<Setting | 'timezone' | 'locale'> = [];
  if (value.clear !== undefined) {
    if (!Array.isArray(value.clear) || value.clear.length > PREF_KEYS.length) return 'clear takes setting names only.';
    for (const key of value.clear) {
      if (!isPrefKey(key)) return 'clear takes setting names only.';
      if (key in set) return `${key} cannot be set and cleared in one change.`;
      if (!clear.includes(key)) clear.push(key);
    }
  }
  if (!add.length && !remove.length && !Object.keys(set).length && !clear.length) return 'There is nothing to change.';
  return { add, remove, set, clear };
}

/** The prefs after a checked change, or why not: a favourites cap or the 2,048-byte limit. */
function applyChange(current: Prefs, change: Exclude<ReturnType<typeof checkChange>, string>): Prefs | string {
  const next = canonical(current);
  for (const id of change.add) {
    const kind = FAVORITE_OF[idParts(id)?.kind ?? ''];
    const list = next.favorites[kind];
    if (list.includes(id)) continue;
    if (list.length >= CAPS[kind]) return `A profile follows at most ${CAPS[kind]} ${kind}.`;
    list.push(id);
  }
  for (const id of change.remove) {
    const kind = FAVORITE_OF[idParts(id)?.kind ?? ''];
    next.favorites[kind] = next.favorites[kind].filter((held) => held !== id);
  }
  const to = next as unknown as Record<string, unknown>;
  for (const [key, given] of Object.entries(change.set)) to[key] = given;
  for (const key of change.clear) delete to[key];
  const out = canonical(next);
  if (bytesOf(JSON.stringify(out)) > CAPS.prefsBytes) return 'The profile is full: remove some favourites first.';
  return out;
}

// ---- rows and views ----

interface ProfileRow { id: string; prefs: string; how: 'silent' | 'explicit'; created_day: string; seen_day: string; writes: number; writes_day: string }
interface GrantRow {
  id: string; profile_id: string; kind: 'oauth' | 'key'; client: string; label: string; resource: string;
  access_hash: string | null; access_exp: number | null; refresh_hash: string | null; refresh_prev: string | null;
  refresh_spent: string | null; created_day: string; seen_day: string;
}
interface CodeRow { request: string; exp: number }

/** A grant still in force: used within 180 days, and a key also made within 180. The sweep deletes the rest. */
const LIVE = "seen_day > ? AND (kind = 'oauth' OR created_day > ?)";
const liveArgs = (now: number): [string, string] => [cutoff(now, L.grantIdleDays), cutoff(now, L.keyLifeDays)];
const isLive = (g: GrantRow, now: number): boolean => {
  const [idle, life] = liveArgs(now);
  return g.seen_day > idle && (g.kind === 'oauth' || g.created_day > life);
};

const GRANT_ID = /^grt_[0-9A-HJKMNP-TV-Z]{26}$/;

/** The live grant `grantId`, or null: every op on a profile starts here, inside its transaction. */
function grantById(w: Writes, grantId: string, now: number): GrantRow | null {
  if (!GRANT_ID.test(grantId)) return null;
  return w.one<GrantRow>(`SELECT * FROM grants WHERE id = ? AND ${LIVE}`, grantId, ...liveArgs(now));
}

/** An older refresh token still names its connection after it has left the grant's three fast-lookup columns. */
function retiredGrant(w: Writes, hash: string): GrantRow | null {
  return w.one<GrantRow>(
    "SELECT g.* FROM retired_refresh r JOIN grants g ON g.id = r.grant_id WHERE r.hash = ? AND g.kind = 'oauth'", hash,
  );
}

const profileRow = (w: Writes, id: string): ProfileRow | null => w.one<ProfileRow>('SELECT * FROM profiles WHERE id = ?', id);

const TRANSITION_KEY = 'grant-transition:';

/** A grant's profile move rejects only its own work started before the move. */
function transitionAt(w: Writes, grantId: string, profileId: string): number | null {
  const row = w.one<{ v: string | null }>('SELECT v FROM meta WHERE k = ?', TRANSITION_KEY + grantId);
  if (!row) return null;
  try {
    const value: unknown = JSON.parse(row.v ?? 'null');
    if (isObject(value) && Number.isSafeInteger(value.at) && (value.at as number) >= 0 && value.profileId === profileId) return value.at as number;
  } catch { /* refusal below never includes stored metadata */ }
  throw new Refusal(fail('busy', 'This connection\'s profile transition could not be read.'));
}

function keepTransition(w: Writes, grantId: string, profileId: string, now: number): void {
  w.run('INSERT INTO meta (k, v) VALUES (?, ?) ON CONFLICT (k) DO UPDATE SET v = excluded.v', TRANSITION_KEY + grantId, JSON.stringify({ at: now, profileId }));
}

/** Missing state is the new default; malformed stored state never silently reenables learning. */
function memoryOf(w: Writes, profileId: string): MemoryState {
  const row = w.one<{ state: string }>('SELECT state FROM profile_memory WHERE profile_id = ?', profileId);
  if (!row) return emptyMemory();
  const held = parseMemory(row.state);
  if (!held) throw new Refusal(fail('busy', 'This profile memory could not be read. Reset it or delete the profile.'));
  return held;
}

function memoryText(state: MemoryState): string {
  const text = JSON.stringify(state);
  if (bytesOf(text) > MEMORY_LIMITS.bytes || !parseMemory(state)) {
    throw new Refusal(fail('busy', 'This profile memory is full. Clear some learned interests or recent context.'));
  }
  return text;
}

function keepMemory(w: Writes, profileId: string, state: MemoryState): void {
  w.run('INSERT INTO profile_memory (profile_id, state) VALUES (?, ?) ON CONFLICT (profile_id) DO UPDATE SET state = excluded.state', profileId, memoryText(state));
}

/** New automatic writes count actual billed rows and the pending tally, or roll back the entire op. */
function memoryCeiling(w: Writes, now: number): void {
  if (rowsHeld(w.sql, now) + w.written + 1 > L.rowsPerDay) {
    throw new Refusal(fail('busy', 'Shortstop is not learning more turns today. Try again after 00:00 UTC.', secondsUntil(nextMidnight(now), now)));
  }
}

function appsOf(w: Writes, profileId: string, self: string, now: number): AppView[] {
  return w
    .all<GrantRow>(`SELECT id, kind, label, created_day, seen_day FROM grants WHERE profile_id = ? AND ${LIVE} ORDER BY created_day, id`, profileId, ...liveArgs(now))
    .map((g) => ({ id: g.id, label: g.label, via: g.kind, created: g.created_day, seen: g.seen_day, self: g.id === self }));
}

function viewOf(w: Writes, profileId: string, self: string, now: number): ProfileView {
  const p = profileRow(w, profileId);
  if (!p) throw new Error('a view of a profile that is not there');
  return { profileId: p.id, how: p.how, created: p.created_day, prefs: readPrefs(p.prefs), apps: appsOf(w, p.id, self, now), memory: memoryView(memoryOf(w, p.id), now) };
}

/** Everything the store keeps about one profile, as `GET /api/profile/export` hands it over. */
export interface ProfileExport {
  format: 'shortstop-profile/1';
  exported: string;                                   // ISO time of this export
  profile: { id: string; how: 'silent' | 'explicit'; created: string; lastUsed: string; changesToday: number };
  preferences: Prefs;                                 // every favourite as an id, every setting as saved
  memory: MemoryView;
  memoryDetails: {
    interests: LearnedInterest[]; context: ConversationContext | null; controlAt: string | null; observationsToday: number; recentTurnTimes: string[];
  };
  apps: Array<AppView & { client: string; profileChangedAt: string | null }>; // each app/key, client and last profile move
  linkCodes: Array<{ expires: string }>;             // link codes made and not yet used; the codes are kept only as hashes
  analytics: {
    subject: { distinct_id: string; created_at: number } | null;
    erasures: Array<{ distinct_id: string; created_at: number; updated_at: number; tracking_id: string | null; state: string; error: string | null }>;
    note: string;
  };
  alsoKept: string[];
}

function exportOf(w: Writes, g: GrantRow, now: number): ProfileExport {
  const p = profileRow(w, g.profile_id);
  if (!p) throw new Error('an export of a profile that is not there');
  const clients = new Map(w.all<{ id: string; client: string }>('SELECT id, client FROM grants WHERE profile_id = ?', p.id).map((r) => [r.id, r.client]));
  const memory = memoryOf(w, p.id);
  return {
    format: 'shortstop-profile/1',
    exported: new Date(now).toISOString(),
    profile: { id: p.id, how: p.how, created: p.created_day, lastUsed: p.seen_day, changesToday: p.writes_day === dayOf(now) ? p.writes : 0 },
    preferences: readPrefs(p.prefs),
    analytics: {
      subject: w.one('SELECT distinct_id, created_at FROM analytics_subjects WHERE profile_id = ?', p.id),
      erasures: w.all('SELECT distinct_id, created_at, updated_at, tracking_id, state, error FROM analytics_erasures WHERE profile_id = ? ORDER BY created_at', p.id),
      note: 'Local analytics consent, pseudonym and erasure receipts. This file does not include the vendor event archive; contact support for an analytics data export.',
    },
    memory: memoryView(memory, now),
    memoryDetails: {
      interests: memory.learning.interests, context: memory.context,
      controlAt: memory.controlAt === null ? null : new Date(memory.controlAt).toISOString(),
      observationsToday: counted(w, `observe:${p.id}`, dayOf(now)),
      recentTurnTimes: memory.learning.recentTurns.map((turn) => new Date(turn.at).toISOString()),
    },
    apps: appsOf(w, p.id, g.id, now).map((app) => {
      const moved = transitionAt(w, app.id, p.id);
      return { ...app, client: clients.get(app.id) ?? '', profileChangedAt: moved === null ? null : new Date(moved).toISOString() };
    }),
    linkCodes: w
      .all<{ exp: number }>('SELECT exp FROM link_codes WHERE profile_id = ? AND exp > ? ORDER BY exp', p.id, now)
      .map((c) => ({ expires: new Date(c.exp).toISOString() })),
    alsoKept: [
      "The SHA-256 of each app's tokens and of each key, never the tokens or keys themselves.",
      'Retired refresh-token hashes, tied to their connection until it ends, so an old token can end a copied connection.',
      'For each connection, a count of wrong link codes in the current hour, deleted 2 hours after the hour starts.',
      'Bounded hashes of opaque turn ids for deduplication, never the input text; the hashes themselves are not exported.',
    ],
  };
}

// ---- writes shared by several ops ----

function newProfile(w: Writes, id: string, how: 'silent' | 'explicit', now: number): void {
  const today = dayOf(now);
  w.run('INSERT INTO profiles (id, prefs, how, created_day, seen_day) VALUES (?, ?, ?, ?, ?)', id, EMPTY_TEXT, how, today, today);
}

function newKey(w: Writes, grantId: string, profileId: string, keyHash: string, now: number): void {
  const today = dayOf(now);
  w.run(
    "INSERT INTO grants (id, profile_id, kind, client, label, resource, access_hash, created_day, seen_day) VALUES (?, ?, 'key', 'api', 'API key', '*', ?, ?, ?)",
    grantId, profileId, keyHash, today, today,
  );
}

/** Deletes grants, their retired refresh hashes, and the per-connection counters named by them. */
function dropGrants(w: Writes, ids: string[]): void {
  for (const id of ids) {
    w.run('DELETE FROM retired_refresh WHERE grant_id = ?', id);
    w.run('DELETE FROM grants WHERE id = ?', id);
    w.run('DELETE FROM counters WHERE name = ?', `guess:${id}`);
    w.run('DELETE FROM meta WHERE k = ?', TRANSITION_KEY + id);
  }
}

/** A profile with no grant left is deleted at once, with its link codes: nobody can read, export or delete it any more. */
function dropIfOrphan(w: Writes, profileId: string, now: number): void {
  if (!w.one('SELECT id FROM grants WHERE profile_id = ? LIMIT 1', profileId)) enqueueAnalyticsErasure(w, profileId, now, true);
  w.run('DELETE FROM profile_memory WHERE profile_id = ? AND NOT EXISTS (SELECT 1 FROM grants WHERE profile_id = ?)', profileId, profileId);
  w.run('DELETE FROM counters WHERE name = ? AND NOT EXISTS (SELECT 1 FROM grants WHERE profile_id = ?)', `observe:${profileId}`, profileId);
  w.run('DELETE FROM link_codes WHERE profile_id = ? AND NOT EXISTS (SELECT 1 FROM grants WHERE profile_id = ?)', profileId, profileId);
  w.run('DELETE FROM profiles WHERE id = ? AND NOT EXISTS (SELECT 1 FROM grants WHERE profile_id = ?)', profileId, profileId);
}

/** Marks a grant and its profile used today, at most once a day each. */
function touch(w: Writes, g: GrantRow, p: ProfileRow, now: number): void {
  const today = dayOf(now);
  if (g.seen_day !== today) w.run('UPDATE grants SET seen_day = ? WHERE id = ?', today, g.id);
  if (p.seen_day !== today) w.run('UPDATE profiles SET seen_day = ? WHERE id = ?', today, p.id);
}

/** One more of the profile's changes today, or busy at CAPS.changesPerDay. Writes nothing when it refuses. */
function changeCounted(w: Writes, profileId: string, now: number, prefs: string | null): void {
  const today = dayOf(now);
  const n = w.run(
    'UPDATE profiles SET prefs = COALESCE(?, prefs), writes = CASE WHEN writes_day = ? THEN writes + 1 ELSE 1 END, writes_day = ? WHERE id = ? AND NOT (writes_day = ? AND writes >= ?)',
    prefs, today, today, profileId, today, L.changesPerDay,
  );
  if (n === 0) {
    throw new Refusal(fail('busy', `This profile has changed ${L.changesPerDay} times today. Try again after 00:00 UTC.`, secondsUntil(nextMidnight(now), now)));
  }
}

// ---- checking an op's shape ----

const OPS = new Set([
  'verify', 'authorize', 'approve', 'exchange', 'refresh', 'register', 'client', 'count', 'revoke', 'create', 'claim',
  'health', 'get', 'export', 'set', 'link-make', 'link-use', 'delete', 'disconnect',
  'observe', 'memory-control', 'remember-context',
  'analytics-record',
]);

/** The op's name when it is one the store knows, else 'unknown': the only part of an op a log line may hold. */
export function opName(op: unknown): string {
  return isObject(op) && typeof op.op === 'string' && OPS.has(op.op) ? op.op : 'unknown';
}

/** Why an op is malformed, or null. Lengths are generous: they only stop a runaway value before it is hashed. */
function checkOp(op: unknown): string | null {
  if (!isObject(op) || typeof op.op !== 'string' || !OPS.has(op.op)) return 'Unknown op.';
  const text = (key: string, max: number, empty = false): boolean => {
    const v = op[key];
    return typeof v === 'string' && v.length <= max && (empty || v.length > 0);
  };
  const address = text('address', 100, true);
  switch (op.op) {
    case 'verify': return text('token', 200) && text('resource', 200) && (op.where === 'mcp' || op.where === 'api') ? null : 'verify takes token, resource and where.';
    case 'authorize': return isObject(op.request) && address && typeof op.pending === 'boolean' ? null : 'authorize takes request, address and pending.';
    case 'approve': return text('handle', 100) ? null : 'approve takes handle.';
    case 'exchange':
      return text('code', 100) && text('verifier', 200, true) && text('clientId', 512) && text('redirectUri', 2048, true) && text('resource', 200)
        ? null : 'exchange takes code, verifier, clientId, redirectUri and resource.';
    case 'refresh': return text('token', 200) && text('clientId', 512, true) && text('resource', 200) ? null : 'refresh takes token, clientId and resource.';
    case 'register': return isObject(op.doc) && address ? null : 'register takes doc and address.';
    case 'client': return text('clientId', 512) ? null : 'client takes clientId.';
    case 'count': return address && op.what === 'doc' ? null : 'count takes address and what.';
    case 'revoke': return text('token', 200, true) ? null : 'revoke takes token.';
    case 'create': return address ? null : 'create takes address.';
    case 'claim': return text('code', 100, true) && address ? null : 'claim takes code and address.';
    case 'health': return null;
    case 'analytics-record': return text('grantId', 64) && typeof op.started === 'number' && Number.isFinite(op.started) &&
      sanitizeAnalyticsEvent(op.event) !== null ? null : 'analytics-record takes a bounded event and grant.';
    case 'set': return text('grantId', 64) && op.change !== undefined ? null : 'set takes grantId and change.';
    case 'observe': return text('grantId', 64) && validTurn(op.turn) ? null : 'observe takes grantId and a bounded user turn.';
    case 'memory-control': return text('grantId', 64) && validControl(op.change) ? null : 'memory-control takes grantId and a checked control change.';
    case 'remember-context': return text('grantId', 64) && typeof op.turnKey === 'string' && /^[a-f0-9]{64}$/.test(op.turnKey) && validFocus(op.focus)
      ? null : 'remember-context takes grantId, a turn hash and checked semantic references.';
    case 'link-use': return text('grantId', 64) && text('code', 100, true) && typeof op.replace === 'boolean' && address ? null : 'link-use takes grantId, code, replace and address.';
    case 'disconnect': return text('grantId', 64) && text('target', 64) ? null : 'disconnect takes grantId and target.';
    default: return text('grantId', 64) ? null : `${op.op} takes grantId.`;
  }
}

function codeRequest(value: unknown): CodeRequest | string {
  if (!isObject(value)) return 'The request must be an object.';
  const text = (key: string, max: number): boolean => typeof value[key] === 'string' && (value[key] as string).length > 0 && (value[key] as string).length <= max;
  if (!text('clientId', 512) || !text('redirectUri', 2048) || !text('resource', 200) || !text('scope', 100) || !text('label', 120)) {
    return 'The request takes clientId, redirectUri, resource, scope and label.';
  }
  if (typeof value.challenge !== 'string' || !/^[A-Za-z0-9_-]{43}$/.test(value.challenge)) return 'The challenge must be an S256 challenge.';
  const state = value.state ?? null;
  if (state !== null && !(typeof state === 'string' && state.length <= 1024)) return 'state must be text or null.';
  return {
    clientId: value.clientId as string, redirectUri: value.redirectUri as string, challenge: value.challenge,
    resource: value.resource as string, scope: value.scope as string, label: value.label as string, state,
  };
}

function clientDoc(value: unknown): ClientDoc | string {
  if (!isObject(value)) return 'The document must be an object.';
  const uris = value.redirectUris;
  if (!Array.isArray(uris) || uris.length < 1 || uris.length > 10 || !uris.every((u) => typeof u === 'string' && u.length > 0 && u.length <= 2048)) {
    return 'redirectUris takes one to ten addresses.';
  }
  const name = value.name ?? null;
  if (name !== null && !(typeof name === 'string' && name.length <= 200)) return 'name must be text or null.';
  return { redirectUris: [...uris] as string[], name };
}

/** A PKCE verifier as RFC 7636 4.1 allows it. */
const VERIFIER = /^[A-Za-z0-9._~-]{43,128}$/;

// ---- the ops ----

/**
 * Runs one op against the store's tables (SCHEMA already applied). `now` checks grants and allowances; `arrivedAt`
 * orders observations against privacy changes even when the request body is slow. Every await precedes the transaction.
 */
export async function handleOp(sql: Sql, op: ProfileOp, now: number, random: Random, key: CryptoKey, arrivedAt = now): Promise<ProfileReply> {
  const wrong = checkOp(op);
  if (wrong) return fail('bad-argument', wrong);
  if (!Number.isFinite(now)) throw new TypeError('now must be a time in ms');
  switch (op.op) {
    case 'verify': return verify(sql, op, now, key);
    case 'authorize': return authorize(sql, op, now, random);
    case 'approve': return approve(sql, op, now, random);
    case 'exchange': return exchange(sql, op, now, random, key);
    case 'refresh': return refresh(sql, op, now, random, key);
    case 'register': return register(sql, op, now, random);
    case 'client': return client(sql, op, now);
    case 'count': return count(sql, op, now, random);
    case 'revoke': return revoke(sql, op, now, key);
    case 'create': return create(sql, op, now, random, key);
    case 'claim': return claim(sql, op, now, random, key);
    case 'health': return health(sql, now);
    case 'analytics-record': return fail('refused', 'Analytics delivery requires the configured runtime.');
    case 'get': return transact(sql, now, (w) => {
      const g = grantById(w, op.grantId, now);
      return g ? ok(viewOf(w, g.profile_id, g.id, now)) : noGrant();
    });
    case 'export': return transact(sql, now, (w) => {
      const g = grantById(w, op.grantId, now);
      return g ? ok(exportOf(w, g, now)) : noGrant();
    });
    case 'set': return set(sql, op, now);
    case 'observe': return observe(sql, op, now, arrivedAt);
    case 'memory-control': return memoryControl(sql, op, now);
    case 'remember-context': return rememberContext(sql, op, now);
    case 'link-make': return linkMake(sql, op, now, random);
    case 'link-use': return linkUse(sql, op, now);
    case 'delete': return remove(sql, op, now, random);
    case 'disconnect': return disconnect(sql, op, now);
  }
}

type Op<K extends ProfileOp['op']> = Extract<ProfileOp, { op: K }>;

async function verify(sql: Sql, op: Op<'verify'>, now: number, key: CryptoKey): Promise<ProfileReply<Caller>> {
  const kind = await tokenCheck(op.token, key);
  if (kind === null || kind === 'r') return denied(); // a forged or mistyped token costs no read
  if (op.where === 'api' && kind !== 'k') return fail('invalid_token', 'OAuth tokens are for the MCP endpoint; use a key here.');
  const hash = await sha256hex(op.token);
  return transact(sql, now, (w) => {
    const g = w.one<GrantRow>(`SELECT * FROM grants WHERE access_hash = ? AND ${LIVE}`, hash, ...liveArgs(now));
    if (!g) return denied();
    if (g.kind === 'oauth' && (kind !== 'a' || (g.access_exp ?? 0) <= now || g.resource !== op.resource)) return denied();
    if (g.kind === 'key' && kind !== 'k') return denied();
    const p = profileRow(w, g.profile_id);
    if (!p) return denied();
    touch(w, g, p, now);
    return ok<Caller>({ profileId: p.id, grantId: g.id, app: g.label, via: g.kind, prefs: readPrefs(p.prefs), memory: memoryView(memoryOf(w, p.id), now) });
  });
}

async function authorize(sql: Sql, op: Op<'authorize'>, now: number, random: Random): Promise<ProfileReply<{ code: string } | { handle: string }>> {
  const request = codeRequest(op.request);
  if (typeof request === 'string') return fail('bad-argument', request);
  return byAddress(sql, op.address, now, random, async (b) => {
    const secret = mintCode(random);
    const hash = await sha256hex(secret);
    return transact(sql, now, (w) => {
      ceiling(w, now); // its code could only be refused at the exchange
      const made = counted(w, 'profiles', dayOf(now));
      limits(w, now, b, [{
        name: `authorize:${b.bucket}`, span: 'hour', cap: allowance(L.authorizePerHour, made, L.profilesPerDay),
        why: 'Too many sign-ins from this network this hour. Try again next hour.',
      }]);
      w.run('INSERT INTO codes (hash, state, request, exp) VALUES (?, ?, ?, ?)', hash, op.pending ? 'pending' : 'code', JSON.stringify(request), now + L.codeMs);
      return ok(op.pending ? { handle: secret } : { code: secret });
    });
  });
}

async function approve(sql: Sql, op: Op<'approve'>, now: number, random: Random): Promise<ProfileReply<{ code: string; request: CodeRequest }>> {
  const handleHash = await sha256hex(op.handle);
  const code = mintCode(random);
  const codeHash = await sha256hex(code);
  return transact(sql, now, (w) => {
    const row = w.one<CodeRow>("SELECT request, exp FROM codes WHERE hash = ? AND state = 'pending'", handleHash);
    if (!row) return fail('invalid_grant', 'This request is unknown, used or expired. Start again from the app.');
    w.run('DELETE FROM codes WHERE hash = ?', handleHash); // once, whatever happens next
    if (row.exp <= now) return fail('invalid_grant', 'This request has expired. Start again from the app.');
    w.run("INSERT INTO codes (hash, state, request, exp) VALUES (?, 'code', ?, ?)", codeHash, row.request, now + L.codeMs);
    return ok({ code, request: JSON.parse(row.request) as CodeRequest });
  });
}

async function newTokens(random: Random, key: CryptoKey): Promise<{ access: string; refresh: string; accessHash: string; refreshHash: string }> {
  const access = await mintToken('a', random, key);
  const refresh = await mintToken('r', random, key);
  return { access, refresh, accessHash: await sha256hex(access), refreshHash: await sha256hex(refresh) };
}

const tokenSet = (t: { access: string; refresh: string }): TokenSet =>
  ({ access_token: t.access, token_type: 'Bearer', expires_in: L.accessSeconds, refresh_token: t.refresh, scope: SCOPE });

async function exchange(sql: Sql, op: Op<'exchange'>, now: number, random: Random, key: CryptoKey): Promise<ProfileReply<TokenSet>> {
  const codeHash = await sha256hex(op.code);
  const challenge = VERIFIER.test(op.verifier) ? await pkceChallenge(op.verifier) : null;
  const t = await newTokens(random, key);
  const profileId = mintId('prf', random);
  const grantId = mintId('grt', random);
  return transact(sql, now, (w) => {
    ceiling(w, now);
    const row = w.one<CodeRow>("SELECT request, exp FROM codes WHERE hash = ? AND state = 'code'", codeHash);
    if (!row) return badCode();
    const asked = JSON.parse(row.request) as CodeRequest;
    if (row.exp <= now || asked.clientId !== op.clientId || asked.redirectUri !== op.redirectUri || asked.resource !== op.resource || challenge !== asked.challenge) {
      w.run('DELETE FROM codes WHERE hash = ?', codeHash); // a code is tried once: a wrong verifier or client ends it
      return badCode();
    }
    limits(w, now, null, [PROFILES_TODAY]);
    w.run('DELETE FROM codes WHERE hash = ?', codeHash);
    newProfile(w, profileId, 'silent', now); // connecting is the profile: made silently, empty
    const today = dayOf(now);
    w.run(
      "INSERT INTO grants (id, profile_id, kind, client, label, resource, access_hash, access_exp, refresh_hash, created_day, seen_day) VALUES (?, ?, 'oauth', ?, ?, ?, ?, ?, ?, ?, ?)",
      grantId, profileId, asked.clientId, asked.label, asked.resource, t.accessHash, now + L.accessSeconds * 1000, t.refreshHash, today, today,
    );
    return ok(tokenSet(t));
  });
}

async function refresh(sql: Sql, op: Op<'refresh'>, now: number, random: Random, key: CryptoKey): Promise<ProfileReply<TokenSet>> {
  if ((await tokenCheck(op.token, key)) !== 'r') return fail('invalid_grant', 'This is not a Shortstop refresh token.');
  const hash = await sha256hex(op.token);
  const t = await newTokens(random, key);
  return transact(sql, now, (w) => {
    const g = w.one<GrantRow>(
      "SELECT * FROM grants WHERE kind = 'oauth' AND (refresh_hash = ? OR refresh_prev = ? OR refresh_spent = ?)", hash, hash, hash,
    ) ?? retiredGrant(w, hash);
    if (!g) return fail('invalid_grant', 'The refresh token is unknown, used or expired.');
    if (g.refresh_hash !== hash && g.refresh_prev !== hash) {
      // Retired once its successor was used, and back again: one of two copies was stolen. The connection ends.
      dropGrants(w, [g.id]);
      dropIfOrphan(w, g.profile_id, now);
      return fail('invalid_grant', 'This refresh token was already replaced, so the connection has ended. Connect again.');
    }
    if (!isLive(g, now)) return fail('invalid_grant', 'The connection has expired. Connect again.');
    if (g.client !== op.clientId) return fail('invalid_grant', 'The refresh token belongs to another app.');
    if (g.resource !== op.resource) return fail('invalid_grant', 'The refresh token is for another resource.');
    const today = dayOf(now);
    const accessExp = now + L.accessSeconds * 1000;
    // Compare-and-set on the hash just read, so two refreshes racing cannot both rotate from the same state.
    const changed = g.refresh_hash === hash
      // The current token: a new pair; the one before it is retired.
      ? w.run(
        'UPDATE grants SET refresh_spent = COALESCE(refresh_prev, refresh_spent), refresh_prev = refresh_hash, refresh_hash = ?, access_hash = ?, access_exp = ?, seen_day = ? WHERE id = ? AND refresh_hash = ?',
        t.refreshHash, t.accessHash, accessExp, today, g.id, hash,
      )
      // The previous token, after a lost reply: a new pair, and the previous token still works until that one is used.
      : w.run(
        'UPDATE grants SET refresh_hash = ?, access_hash = ?, access_exp = ?, seen_day = ? WHERE id = ? AND refresh_prev = ?',
        t.refreshHash, t.accessHash, accessExp, today, g.id, hash,
      );
    if (changed === 0) return fail('invalid_grant', 'The refresh token was just used.');
    // Keep the outgoing current hash even on a retry; keep the other columns too for grants made before this table.
    for (const retired of [g.refresh_hash, g.refresh_prev, g.refresh_spent]) {
      if (retired !== null) w.run('INSERT OR IGNORE INTO retired_refresh (hash, grant_id) VALUES (?, ?)', retired, g.id);
    }
    const p = profileRow(w, g.profile_id);
    if (p && p.seen_day !== today) w.run('UPDATE profiles SET seen_day = ? WHERE id = ?', today, p.id);
    return ok(tokenSet(t));
  });
}

async function register(sql: Sql, op: Op<'register'>, now: number, random: Random): Promise<ProfileReply<{ clientId: string }>> {
  const doc = clientDoc(op.doc);
  if (typeof doc === 'string') return fail('bad-argument', doc);
  return byAddress(sql, op.address, now, random, async (b) => {
    const clientId = mintId('cli', random);
    return transact(sql, now, (w) => {
      ceiling(w, now);
      const today = counted(w, 'registered', dayOf(now));
      limits(w, now, b, [
        { name: 'registered', span: 'day', cap: L.registrationsPerDay, why: 'Registration is closed for today. Try again after 00:00 UTC.' },
        {
          name: `register:${b.bucket}`, span: 'hour', cap: allowance(L.registerPerHour, today, L.registrationsPerDay),
          why: 'Too many registrations from this network this hour. Try again next hour.',
        },
      ]);
      w.run('INSERT INTO clients (id, doc, seen_day) VALUES (?, ?, ?)', clientId, JSON.stringify(doc), dayOf(now));
      return ok({ clientId });
    });
  });
}

async function client(sql: Sql, op: Op<'client'>, now: number): Promise<ProfileReply<ClientDoc>> {
  return transact(sql, now, (w) => {
    const row = w.one<{ doc: string; seen_day: string }>('SELECT doc, seen_day FROM clients WHERE id = ?', op.clientId);
    if (!row || row.seen_day <= cutoff(now, L.clientIdleDays)) return fail('invalid_client', 'This app is not registered, or its registration has lapsed.');
    if (row.seen_day !== dayOf(now)) w.run('UPDATE clients SET seen_day = ? WHERE id = ?', dayOf(now), op.clientId);
    return ok(JSON.parse(row.doc) as ClientDoc);
  });
}

async function count(sql: Sql, op: Op<'count'>, now: number, random: Random): Promise<ProfileReply<Record<string, never>>> {
  return byAddress(sql, op.address, now, random, async (b) => transact(sql, now, (w) => {
    ceiling(w, now); // a document fetched now could only lead to a refused sign-in
    limits(w, now, b, [{
      name: `doc:${b.bucket}`, span: 'hour', cap: L.docFetchesPerHour,
      why: 'Too many app documents fetched for this network this hour. Try again next hour.',
    }]);
    return ok({});
  }));
}

async function revoke(sql: Sql, op: Op<'revoke'>, now: number, key: CryptoKey): Promise<ProfileReply<Record<string, never>>> {
  if ((await tokenCheck(op.token, key)) === null) return ok({}); // RFC 7009: the same answer either way
  const hash = await sha256hex(op.token);
  return transact(sql, now, (w) => {
    const g = w.one<GrantRow>(
      'SELECT id, profile_id FROM grants WHERE access_hash = ? OR refresh_hash = ? OR refresh_prev = ? OR refresh_spent = ?', hash, hash, hash, hash,
    ) ?? retiredGrant(w, hash);
    if (g) {
      dropGrants(w, [g.id]);
      dropIfOrphan(w, g.profile_id, now);
    }
    return ok({});
  });
}

async function create(sql: Sql, op: Op<'create'>, now: number, random: Random, key: CryptoKey): Promise<ProfileReply<{ view: ProfileView; key: string }>> {
  return byAddress(sql, op.address, now, random, async (b) => {
    const apiKey = await mintToken('k', random, key);
    const keyHash = await sha256hex(apiKey);
    const profileId = mintId('prf', random);
    const grantId = mintId('grt', random);
    return transact(sql, now, (w) => {
      ceiling(w, now);
      const made = counted(w, 'profiles', dayOf(now));
      limits(w, now, b, [PROFILES_TODAY, {
        name: `create:${b.bucket}`, span: 'hour', cap: allowance(L.createPerHour, made, L.profilesPerDay),
        why: 'Too many new profiles from this network this hour. Try again next hour.',
      }]);
      newProfile(w, profileId, 'explicit', now);
      newKey(w, grantId, profileId, keyHash, now);
      return ok({ view: viewOf(w, profileId, grantId, now), key: apiKey });
    });
  });
}

async function claim(sql: Sql, op: Op<'claim'>, now: number, random: Random, key: CryptoKey): Promise<ProfileReply<{ view: ProfileView; key: string }>> {
  const code = readLinkCode(op.code);
  const codeHash = code ? await sha256hex(code) : null;
  return byAddress(sql, op.address, now, random, async (b) => {
    const apiKey = await mintToken('k', random, key);
    const keyHash = await sha256hex(apiKey);
    const grantId = mintId('grt', random);
    return transact(sql, now, (w) => {
      ceiling(w, now);
      guessesLeft(w, `guess:${b.bucket}`, L.guessesPerBucket, now);
      keepKey(w, b);
      const row = codeHash ? w.one<{ profile_id: string; exp: number }>('SELECT profile_id, exp FROM link_codes WHERE hash = ?', codeHash) : null;
      if (!row || row.exp <= now || !profileRow(w, row.profile_id)) {
        if (row) w.run('DELETE FROM link_codes WHERE hash = ?', codeHash);
        guessed(w, `guess:${b.bucket}`, now);
        return wrongLink();
      }
      w.run('DELETE FROM link_codes WHERE hash = ?', codeHash);
      newKey(w, grantId, row.profile_id, keyHash, now); // good until 180 days unused, and 180 days in all
      return ok({ view: viewOf(w, row.profile_id, grantId, now), key: apiKey });
    });
  });
}

async function health(sql: Sql, now: number): Promise<ProfileReply<{ lastSweep: string | null; rowsToday: number }>> {
  const row = sql.one<{ v: string | null }>("SELECT v FROM meta WHERE k = 'last_sweep'");
  const last = row?.v ? (JSON.parse(row.v) as { at: number }) : null;
  return ok({ lastSweep: last ? new Date(last.at).toISOString() : null, rowsToday: rowsHeld(sql, now) });
}

async function set(sql: Sql, op: Op<'set'>, now: number): Promise<ProfileReply<ProfileView>> {
  const change = checkChange(op.change);
  if (typeof change === 'string') return fail('bad-argument', change);
  const optingOut = change.set.analytics === 'off' && Object.keys(change.set).length === 1 &&
    change.add.length === 0 && change.remove.length === 0 && change.clear.length === 0;
  return transact(sql, now, (w) => {
    const g = grantById(w, op.grantId, now);
    if (!g) return noGrant();
    if (!optingOut) ceiling(w, now);
    const p = profileRow(w, g.profile_id);
    if (!p) return noGrant();
    const next = applyChange(readPrefs(p.prefs), change);
    if (typeof next === 'string') return fail('bad-argument', next);
    const text = JSON.stringify(next);
    if (change.set.analytics !== undefined || change.clear.includes('analytics')) {
      if (readPrefs(p.prefs).analytics !== next.analytics) {
        enqueueAnalyticsErasure(w, p.id, now);
        w.run('INSERT INTO analytics_controls (profile_id, changed_at) VALUES (?, ?) ON CONFLICT(profile_id) DO UPDATE SET changed_at = excluded.changed_at', p.id, now);
      }
    }
    if (text !== JSON.stringify(readPrefs(p.prefs))) {
      if (optingOut) w.run('UPDATE profiles SET prefs = ? WHERE id = ?', text, p.id);
      else changeCounted(w, p.id, now, text);
    } // the same choices again write nothing
    return ok(viewOf(w, p.id, g.id, now));
  });
}

interface Observed { view: ProfileView; turnKey: string; duplicate: boolean; learned: number }

async function observe(sql: Sql, op: Op<'observe'>, now: number, arrivedAt: number): Promise<ProfileReply<Observed>> {
  const turnKey = await sha256hex(`${op.grantId}:${op.turn.turnId}`);
  return transact(sql, now, (w) => {
    const g = grantById(w, op.grantId, now);
    if (!g) return noGrant();
    const p = profileRow(w, g.profile_id);
    if (!p) return noGrant();
    const current = memoryOf(w, p.id);
    const moved = transitionAt(w, g.id, p.id);
    if (moved !== null && arrivedAt <= moved) {
      return ok({ view: viewOf(w, p.id, g.id, now), turnKey,
        duplicate: current.learning.recentTurns.some(turn => turn.key === turnKey), learned: 0 });
    }
    const observed = observeMemory(current, op.turn, turnKey, arrivedAt);
    if (observed.changed) {
      // Deduplication and pause checks happen before either allowance or any write.
      memoryText(observed.state);
      ceiling(w, now);
      limits(w, now, null, [{
        name: `observe:${p.id}`, span: 'day', cap: L.observationsPerDay,
        why: 'This profile is not learning more turns today. Its sports answers and privacy controls still work.',
      }]);
      keepMemory(w, p.id, observed.state);
      touch(w, g, p, now);
      memoryCeiling(w, now);
    }
    return ok({ view: viewOf(w, p.id, g.id, now), turnKey, duplicate: observed.duplicate, learned: observed.learned });
  });
}

async function memoryControl(sql: Sql, op: Op<'memory-control'>, now: number): Promise<ProfileReply<ProfileView>> {
  return transact(sql, now, (w) => {
    const g = grantById(w, op.grantId, now);
    if (!g) return noGrant();
    const p = profileRow(w, g.profile_id);
    if (!p) return noGrant();
    const row = w.one<{ state: string }>('SELECT state FROM profile_memory WHERE profile_id = ?', p.id);
    const held = row ? parseMemory(row.state) : emptyMemory();
    // An explicit reset can recover malformed memory; it never guesses an old opt-out was enabled.
    if (!held && !op.change.reset) return fail('busy', 'This profile memory could not be read. Reset it or delete the profile.');
    const current = held ?? emptyMemory(false);
    let controlled: ReturnType<typeof controlMemory>;
    try {
      controlled = controlMemory(current, op.change, now);
    } catch (err) {
      if (err instanceof Error && (err.message === 'Suppression capacity reached' || err.message === 'Memory capacity reached')) {
        return fail('bad-argument', 'This profile has reached its memory limit. Remove some learned interests or suppressions first.');
      }
      throw err;
    }
    if (controlled.changed || !held) {
      memoryText(controlled.state);
      const reducing = op.change.enabled !== true && !op.change.suppress?.length;
      // Pause, reset and removal still work after the daily write ceiling has been reached.
      if (!reducing) ceiling(w, now);
      keepMemory(w, p.id, controlled.state);
      if (!reducing) memoryCeiling(w, now);
    }
    return ok(viewOf(w, p.id, g.id, now));
  });
}

async function rememberContext(sql: Sql, op: Op<'remember-context'>, now: number): Promise<ProfileReply<{ view: ProfileView; remembered: boolean }>> {
  return transact(sql, now, (w) => {
    const g = grantById(w, op.grantId, now);
    if (!g) return noGrant();
    const p = profileRow(w, g.profile_id);
    if (!p) return noGrant();
    const held = memoryOf(w, p.id);
    const moved = transitionAt(w, g.id, p.id);
    const turnAt = held.learning.recentTurns.find(turn => turn.key === op.turnKey)?.at;
    if (!held.learning.enabled || held.activeTurn !== op.turnKey || moved !== null && (turnAt === undefined || turnAt <= moved)) {
      return ok({ view: viewOf(w, p.id, g.id, now), remembered: false });
    }
    const remembered = rememberMemory(held, op.focus, op.turnKey, now);
    if (remembered.changed) {
      memoryText(remembered.state);
      ceiling(w, now);
      keepMemory(w, p.id, remembered.state);
      touch(w, g, p, now);
      memoryCeiling(w, now);
    }
    return ok({ view: viewOf(w, p.id, g.id, now), remembered: remembered.remembered });
  });
}

async function linkMake(sql: Sql, op: Op<'link-make'>, now: number, random: Random): Promise<ProfileReply<{ code: string; expiresIn: number }>> {
  const code = mintLinkCode(random);
  const hash = await sha256hex(code.replace('-', ''));
  return transact(sql, now, (w) => {
    const g = grantById(w, op.grantId, now);
    if (!g) return noGrant();
    ceiling(w, now);
    changeCounted(w, g.profile_id, now, null); // a code is a change: it counts against the profile's day
    if (w.run('INSERT OR IGNORE INTO link_codes (hash, profile_id, exp) VALUES (?, ?, ?)', hash, g.profile_id, now + L.codeMs) === 0) {
      throw new Refusal(fail('busy', 'No code could be made just now. Try again.'));
    }
    return ok({ code, expiresIn: L.codeMs / 1000 });
  });
}

async function linkUse(sql: Sql, op: Op<'link-use'>, now: number): Promise<ProfileReply<ProfileView>> {
  const code = readLinkCode(op.code);
  const codeHash = code ? await sha256hex(code) : null;
  return transact(sql, now, (w) => {
    const g = grantById(w, op.grantId, now);
    if (!g) return noGrant();
    // Counted per connection: a chat app's calls come from its servers, where one address stands for many people.
    guessesLeft(w, `guess:${g.id}`, L.guessesPerConnection, now);
    const row = codeHash ? w.one<{ profile_id: string; exp: number }>('SELECT profile_id, exp FROM link_codes WHERE hash = ?', codeHash) : null;
    const target = row && row.exp > now ? profileRow(w, row.profile_id) : null;
    if (!target) {
      if (row) w.run('DELETE FROM link_codes WHERE hash = ?', codeHash);
      guessed(w, `guess:${g.id}`, now);
      return wrongLink();
    }
    if (target.id === g.profile_id) {
      w.run('DELETE FROM link_codes WHERE hash = ?', codeHash); // used up; this app is already on that profile
      return ok(viewOf(w, target.id, g.id, now));
    }
    const own = profileRow(w, g.profile_id);
    if (own && !op.replace && (holdsSettings(readPrefs(own.prefs)) || hasMemory(memoryOf(w, own.id)))) {
      return fail('refused', "This app's own profile holds favourites or settings, learned interests or recent context. Call again with replace: true to leave them and join the other profile.");
    }
    w.run('DELETE FROM link_codes WHERE hash = ?', codeHash);
    w.run('UPDATE grants SET profile_id = ? WHERE id = ?', target.id, g.id);
    keepTransition(w, g.id, target.id, now);
    dropIfOrphan(w, g.profile_id, now);
    return ok(viewOf(w, target.id, g.id, now));
  });
}

async function remove(sql: Sql, op: Op<'delete'>, now: number, random: Random): Promise<ProfileReply<{ kept: boolean }>> {
  const fresh = mintId('prf', random);
  return transact(sql, now, (w) => {
    const g = grantById(w, op.grantId, now);
    if (!g) return noGrant();
    const old = g.profile_id;
    const oldPrefs = profileRow(w, old);
    const optedOut = oldPrefs !== null && readPrefs(oldPrefs.prefs).analytics === 'off';
    const kept = g.kind === 'oauth';
    if (kept) {
      const row = w.one<{ state: string }>('SELECT state FROM profile_memory WHERE profile_id = ?', old);
      const keepPaused = row !== null && parseMemory(row.state)?.learning.enabled !== true;
      // The app stays connected, to a new empty profile made now, so its next sports call still answers.
      const today = dayOf(now);
      newProfile(w, fresh, 'silent', now);
      if (optedOut) w.run('UPDATE profiles SET prefs = ? WHERE id = ?', JSON.stringify({ ...EMPTY_PREFS, analytics: 'off' }), fresh);
      w.run('UPDATE grants SET profile_id = ?, created_day = ?, seen_day = ? WHERE id = ?', fresh, today, today, g.id);
      const cleared = emptyMemory(!keepPaused);
      cleared.controlAt = now; // turns already hashing for this retained grant cannot undo deletion
      keepMemory(w, fresh, cleared);
      keepTransition(w, g.id, fresh, now);
    }
    dropGrants(w, w.all<{ id: string }>('SELECT id FROM grants WHERE profile_id = ?', old).map((r) => r.id));
    enqueueAnalyticsErasure(w, old, now, true);
    w.run('DELETE FROM profile_memory WHERE profile_id = ?', old);
    w.run('DELETE FROM counters WHERE name = ?', `observe:${old}`);
    w.run('DELETE FROM link_codes WHERE profile_id = ?', old);
    w.run('DELETE FROM profiles WHERE id = ?', old);
    return ok({ kept });
  });
}

async function disconnect(sql: Sql, op: Op<'disconnect'>, now: number): Promise<ProfileReply<Record<string, never>>> {
  return transact(sql, now, (w) => {
    const g = grantById(w, op.grantId, now);
    if (!g) return noGrant();
    const target = GRANT_ID.test(op.target)
      ? w.one<{ id: string }>('SELECT id FROM grants WHERE id = ? AND profile_id = ?', op.target, g.profile_id)
      : null;
    if (!target) return fail('no-match', 'No such app is connected to this profile.');
    dropGrants(w, [target.id]);
    dropIfOrphan(w, g.profile_id, now);
    return ok({});
  });
}

// ---- retention ----

/**
 * Deletes what has outlived its time, in one transaction, and returns the rows deleted: codes, pending approvals and
 * link codes after 10 minutes; grants and keys 180 days unused, and keys 180 days after they were made, with their
 * retired refresh hashes; profiles with no grant left; self-registered apps 30 days unused; counters and hour keys
 * 2 hours after their hour starts.
 */
export function sweep(sql: Sql, now: number): number {
  let deleted = 0;
  sql.batch(() => {
    const w = new Writes(sql);
    w.run('DELETE FROM codes WHERE exp <= ?', now);
    w.run('DELETE FROM link_codes WHERE exp <= ?', now);
    w.run("DELETE FROM retired_refresh WHERE grant_id IN (SELECT id FROM grants WHERE seen_day <= ? OR (kind = 'key' AND created_day <= ?))", ...liveArgs(now));
    w.run("DELETE FROM grants WHERE seen_day <= ? OR (kind = 'key' AND created_day <= ?)", ...liveArgs(now));
    w.run("DELETE FROM meta WHERE k LIKE ? AND NOT EXISTS (SELECT 1 FROM grants WHERE grants.id = substr(meta.k, ?))", TRANSITION_KEY + '%', TRANSITION_KEY.length + 1);
    for (const p of w.all<{ id: string }>('SELECT id FROM profiles WHERE NOT EXISTS (SELECT 1 FROM grants WHERE grants.profile_id = profiles.id)')) enqueueAnalyticsErasure(w, p.id, now, true);
    w.run('DELETE FROM profiles WHERE NOT EXISTS (SELECT 1 FROM grants WHERE grants.profile_id = profiles.id)');
    w.run('DELETE FROM profile_memory WHERE NOT EXISTS (SELECT 1 FROM profiles WHERE profiles.id = profile_memory.profile_id)');
    w.run("DELETE FROM counters WHERE name LIKE 'observe:%' AND NOT EXISTS (SELECT 1 FROM profiles WHERE 'observe:' || profiles.id = counters.name)");
    w.run('DELETE FROM link_codes WHERE NOT EXISTS (SELECT 1 FROM profiles WHERE profiles.id = link_codes.profile_id)');
    w.run('DELETE FROM clients WHERE seen_day <= ?', cutoff(now, L.clientIdleDays));
    w.run('DELETE FROM counters WHERE exp <= ?', now);
    w.run('DELETE FROM hour_keys WHERE hour <= ?', hourOf(now - L.counterMs));
    deleted = w.written;
    if (deleted > 0) tally(sql, now, deleted);
  });
  return deleted;
}

// ---- the Durable Object ----

/** Resolve consent and identity at delivery time, after any link/delete/control that raced the answer. */
export async function recordProfileAnalytics(sql: Sql, env: AnalyticsEnv, op: Op<'analytics-record'>,
  clock: () => number = Date.now, deps: AnalyticsDependencies = {}, expectedProfileId?: string): Promise<ProfileReply> {
  const initialNow = clock();
  if (analyticsCollectionStatus(env).status !== 'ready') return ok({ status: 'disabled' });
  if (checkOp(op) || op.event.identityKind !== 'request' || op.event.event === 'shortstop_web' ||
      op.started <= 0 || op.started > initialNow + 5000 || initialNow - op.started > 600000) return fail('bad-argument', 'Invalid analytics event.');
  const resolve = (w: Writes, now: number): { profileId: string; subject: string | null } | null => {
    const g = grantById(w, op.grantId, now);
    if (!g) return null;
    const p = profileRow(w, g.profile_id);
    if (!p || readPrefs(p.prefs).analytics === 'off') return null;
    const moved = transitionAt(w, g.id, p.id);
    const barrier = w.one<{ changed_at: number }>('SELECT changed_at FROM analytics_controls WHERE profile_id = ?', p.id);
    if (expectedProfileId !== undefined && expectedProfileId !== p.id) return null;
    if ((expectedProfileId === undefined && moved !== null && op.started <= moved) || (barrier && op.started <= barrier.changed_at)) return null;
    return { profileId: p.id, subject: w.one<{ distinct_id: string }>('SELECT distinct_id FROM analytics_subjects WHERE profile_id = ?', p.id)?.distinct_id ?? null };
  };
  let before: { profileId: string; subject: string | null } | null = null;
  const first = transact(sql, initialNow, w => { before = resolve(w, initialNow); return ok({}); });
  if (!first.ok || !before) return ok({ status: 'suppressed' });
  const snapshot = before as { profileId: string; subject: string | null };
  const stable = analyticsProfileStatus(env).status === 'ready';
  const generated = stable && !snapshot.subject ? await createProfileAnalyticsId(env, snapshot.profileId, crypto.randomUUID()) : null;
  let outgoing: AnalyticsEvent | null = null;
  const now = clock();
  const final = transact(sql, now, w => {
    const current = resolve(w, now);
    if (!current || current.profileId !== snapshot.profileId) return ok({ status: 'suppressed' });
    let subject = stable ? current.subject : null;
    if (stable && !subject) {
      if (!generated) return ok({ status: 'suppressed' });
      ceiling(w, now);
      w.run('INSERT INTO analytics_subjects (profile_id, distinct_id, created_at) VALUES (?, ?, ?)', current.profileId, generated, now);
      memoryCeiling(w, now); subject = generated;
    }
    outgoing = { ...op.event, distinctId: subject ?? op.event.distinctId,
      identityKind: subject ? 'connected_profile' : 'request' } as AnalyticsEvent;
    return ok({});
  });
  if (!final.ok || !outgoing) return ok({ status: 'suppressed' });
  return ok(await sendAnalyticsEvents(env, [outgoing], deps));
}

/** The part of a SQLite-backed Durable Object's ctx.storage the store uses. */
export interface ProfilesStorage extends SqlStorage {
  getAlarm(): Promise<number | null>;
  setAlarm(scheduledTime: number): Promise<void>;
}
/** The part of a Durable Object's ctx the store uses. */
export interface ProfilesState {
  storage: ProfilesStorage;
  blockConcurrencyWhile<T>(fn: () => Promise<T>): Promise<T>;
  waitUntil?(work: Promise<unknown>): void;
}
/** For tests: a clock and a source of random bytes. */
export interface ProfilesDeps { now?: () => number; random?: Random; fetch?: typeof fetch }

const MAX_OP_BYTES = 16_384;

const reply = (status: number, body: ProfileReply): Response =>
  new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json', 'cache-control': 'no-store' } });
const errorName = (err: unknown): string => (err instanceof Error ? err.name : 'error');

// A plain class with fetch and alarm methods, like Room, Board and Reader, so node tests can run it.
export class Profiles {
  private readonly storage: ProfilesStorage;
  private readonly sql: Sql;
  private readonly now: () => number;
  private readonly random: Random;
  private readonly key: Promise<CryptoKey | null>;
  private readonly ready: Promise<void>;
  private readonly analyticsEnv: AnalyticsEnv;
  private readonly analyticsDeps: AnalyticsDependencies;
  private readonly delivery: AnalyticsDelivery;
  private readonly keepAlive: ((work: Promise<unknown>) => void) | null;

  // The platform hands a Durable Object its ctx and the Worker's env.
  constructor(state: unknown, env: unknown, deps: ProfilesDeps = {}) {
    const ctx = state as ProfilesState;
    this.storage = ctx.storage;
    this.sql = storageSql(ctx.storage);
    this.now = deps.now ?? Date.now;
    this.random = deps.random ?? ((n) => crypto.getRandomValues(new Uint8Array(n)));
    this.analyticsEnv = isObject(env) ? env as AnalyticsEnv : {};
    this.analyticsDeps = { now: this.now, fetch: deps.fetch };
    this.delivery = new AnalyticsDelivery(this.sql, this.analyticsEnv, rows => tally(this.sql, this.now(), rows), this.analyticsDeps);
    this.keepAlive = ctx.waitUntil ? work => ctx.waitUntil!(work) : null;
    const secret = isObject(env) && typeof env.TOKEN_MAC_KEY === 'string' ? env.TOKEN_MAC_KEY : '';
    // Imported once per object. Without a usable key every op answers busy; the reason is logged, never the value.
    this.key = macKey(secret).catch((err: unknown) => {
      console.error(`profiles: TOKEN_MAC_KEY is missing or not base64 of 32 bytes (${errorName(err)})`);
      return null;
    });
    this.ready = ctx.blockConcurrencyWhile(async () => {
      this.sql.run(SCHEMA);
      // One alarm per object, and setAlarm replaces it: a restart must not push the sweep back.
      if ((await this.storage.getAlarm()) === null) await this.storage.setAlarm(this.now() + L.sweepEveryMs);
    });
  }

  async fetch(request: Request): Promise<Response> {
    const arrivedAt = this.now();
    if (request.method !== 'POST' || request.url !== PROFILES_OP) {
      return reply(404, fail('refused', 'The profile store answers POST https://profiles/op only.'));
    }
    await this.ready;
    const text = await request.text();
    if (bytesOf(text) > MAX_OP_BYTES) return reply(413, fail('bad-argument', 'The op is too large.'));
    let op: unknown;
    try {
      op = JSON.parse(text);
    } catch {
      return reply(400, fail('bad-argument', 'The op is not JSON.'));
    }
    const key = await this.key;
    if (!key) return reply(503, fail('busy', 'The profile store is not configured.'));
    try {
      if (isObject(op) && op.op === 'analytics-record') {
        const delivered = await this.delivery.publish(() => recordProfileAnalytics(this.sql, this.analyticsEnv, op as unknown as Op<'analytics-record'>, this.now, this.analyticsDeps));
        return reply(200, delivered ?? ok({ status: 'busy' }));
      }
      const result = await handleOp(this.sql, op as ProfileOp, this.now(), this.random, key, arrivedAt);
      if (result.ok && this.keepAlive) this.keepAlive(this.recordLifecycle(op as ProfileOp, result.value, arrivedAt).catch(() => undefined));
      // The outbox was persisted by the same transaction as the control; this callback only accelerates its alarm retry.
      if (this.keepAlive) this.keepAlive(this.flushAnalytics());
      return reply(200, result);
    } catch (err) {
      console.error(`profiles: op ${opName(op)} failed (${errorName(err)})`);
      return reply(500, fail('busy', 'The profile store failed on this op.'));
    }
  }

  async alarm(): Promise<void> {
    await this.ready;
    const now = this.now();
    // The next alarm first, so a sweep that throws still leaves one set.
    await this.storage.setAlarm(now + L.sweepEveryMs);
    const last = this.sql.one<{ v: string | null }>("SELECT v FROM meta WHERE k = 'last_sweep'");
    if (last?.v) {
      try {
        const at = (JSON.parse(last.v) as { at?: unknown }).at;
        if (typeof at === 'number' && now - at >= 0 && now - at < L.sweepEveryMs) { await this.flushAnalytics(); return; }
      } catch { /* malformed sweep state is repaired by a real sweep below */ }
    }
    let deleted: number;
    try {
      deleted = sweep(this.sql, now);
    } catch (err) {
      // last_sweep stays as it was, so /api/health shows the sweep's age growing.
      console.error(`profiles: sweep failed (${errorName(err)})`);
      return;
    }
    this.sql.batch(() => {
      this.sql.run("INSERT INTO meta (k, v) VALUES ('last_sweep', ?) ON CONFLICT (k) DO UPDATE SET v = excluded.v", JSON.stringify({ at: now, deleted }));
      tally(this.sql, now, 2); // the alarm set above, and last_sweep
    });
    await this.flushAnalytics();
  }

  private async flushAnalytics(): Promise<void> {
    try {
      await this.delivery.flush();
      const pending = this.sql.one<{ due: number | null }>("SELECT MIN(next_attempt) AS due FROM analytics_erasures WHERE state <> 'SUCCESS'");
      if (pending?.due !== null && pending?.due !== undefined) {
        const slot = this.sql.one<{ v: string }>("SELECT v FROM meta WHERE k = 'analytics-privacy-at'");
        const due = Math.max(this.now() + 1100, pending.due, Number(slot?.v ?? 0)), current = await this.storage.getAlarm();
        if (current === null || due < current) await this.storage.setAlarm(due);
      }
    } catch { console.error('profiles: analytics erasure retry failed'); }
  }

  private async recordLifecycle(op: ProfileOp, value: unknown, started: number): Promise<void> {
    const admission = op.analytics;
    if (analyticsCollectionStatus(this.analyticsEnv).status !== 'ready' || !isObject(value) || admission?.enabled !== true ||
      !['internal', 'test', 'production'].includes(admission.traffic) || !['api', 'mcp', 'oauth'].includes(admission.surface)) return;
    let action: 'create' | 'connect' | 'link' | 'clear' | 'pause' | 'resume' | 'export' | null = null;
    let view: unknown = null;
    if (op.op === 'create' || op.op === 'claim') { action = op.op === 'create' ? 'create' : 'connect'; view = value.view; }
    else if (op.op === 'exchange' && typeof value.access_token === 'string') {
      const digest = await sha256hex(value.access_token);
      const grant = this.sql.one<{ id: string; profile_id: string }>('SELECT id, profile_id FROM grants WHERE access_hash = ?', digest);
      if (!grant) return;
      action = 'connect'; view = { profileId: grant.profile_id, apps: [{ id: grant.id, self: true }] };
    }
    else if (op.op === 'link-use') { action = 'link'; view = value; }
    else if (op.op === 'memory-control') {
      action = op.change.enabled === false ? 'pause' : op.change.enabled === true ? 'resume' : 'clear'; view = value;
    } else if (op.op === 'export') {
      action = 'export';
      if (isObject(value.profile)) view = { profileId: value.profile.id, apps: value.apps };
    }
    if (!action || !isObject(view) || typeof view.profileId !== 'string' || !Array.isArray(view.apps)) return;
    const self = view.apps.find(app => isObject(app) && app.self === true);
    if (!isObject(self) || typeof self.id !== 'string') return;
    const traffic = admission.traffic;
    const event: AnalyticsEvent = { event: 'shortstop_profile', distinctId: `r_${crypto.randomUUID()}`,
      identityKind: 'request', insertId: crypto.randomUUID(), time: this.now(), traffic,
      properties: { action, surface: admission.surface, host: 'unknown', outcome: 'success' } };
    const expected = op.op === 'link-use' ? view.profileId : undefined;
    this.keepAlive!(this.delivery.publish(() => recordProfileAnalytics(this.sql, this.analyticsEnv,
      { op: 'analytics-record', grantId: self.id as string, started, event }, this.now, this.analyticsDeps, expected)).catch(() => undefined));
  }
}
