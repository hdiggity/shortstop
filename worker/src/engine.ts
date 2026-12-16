// The engine's answers as data, for code that runs inside this Worker. The HTTP routes in index.ts
// and any other caller (an MCP server) go through the same checks and the same Durable Objects. A
// Durable Object stub's fetch goes straight to the object: nothing here makes an HTTP request to the
// Worker itself, and nothing here reads a source but the board and the rooms.

import { adapters } from './adapters/index.ts';
import { badDate, badFormat, findGame, notFound, slateDateOk } from './http.ts';
import type { GameEvent, GameRef, GameState } from './model.ts';
import { guardFreshResponse } from './freshness.ts';

/** A Durable Object namespace, as far as the engine uses one: an object by name, asked by address. */
export interface Objects {
  getByName(name: string): Stub;
}

export interface Stub {
  fetch(url: string): Promise<Response>;
}

export interface Env {
  ASSETS: { fetch(request: Request): Promise<Response> };
  BOARD: Objects;
  ROOM: Objects;
}

/** The plain-text renders of a game: one line, a 72-column block, Markdown. */
export type Format = 'line' | 'text' | 'md';
export const FORMATS: ReadonlySet<string> = new Set<Format>(['line', 'text', 'md']);

/** The board for one slate date, as GET /api/board answers it. */
export interface Slate {
  observed: string;
  freshUntil?: string;
  date: string;
  games: GameRef[];
  /** Adapters with no list to show this time. */
  missing: string[];
  /** Retained for compatibility; expired adapters are omitted and named in missing. */
  stale: string[];
}

/**
 * What the engine refused or could not do, in the same fixed words as the HTTP API's error answers:
 * status 404 not_found, 400 bad_date or bad_format, 502 source_down, 503 busy or unavailable.
 * Nothing from a source is ever in one.
 */
export class EngineError extends Error {
  readonly status: number;
  readonly code: string;
  constructor(status: number, code: string, message: string) {
    super(message);
    this.name = 'EngineError';
    this.status = status;
    this.code = code;
  }
}

const MAX_CONFIRMED = 5_000;
// Keys the board has confirmed. A listed key stays listed, so asking once per isolate is enough.
const confirmed = new Set<string>();

/** The one board object. */
export const boardOf = (env: Env): Stub => env.BOARD.getByName('board');

/**
 * The room of a game, or null when the key is not a game Shortstop serves: a bad shape, an unknown
 * adapter or league, an id the adapter refuses, or a key no board has listed. A refused key never
 * gets a room, and no source is asked about it.
 */
export async function roomOf(env: Env, key: string): Promise<Stub | null> {
  if (!findGame(key, adapters)) return null;
  if (!(await listed(key, boardOf(env)))) return null;
  return env.ROOM.getByName(key);
}

async function listed(key: string, board: Stub): Promise<boolean> {
  if (confirmed.has(key)) return true;
  const res = await board.fetch(`https://board/listed?key=${encodeURIComponent(key)}`);
  await res.body?.cancel();
  if (res.status !== 204) return false;
  if (confirmed.size >= MAX_CONFIRMED) confirmed.clear();
  confirmed.add(key);
  return true;
}

/** The slate: the current one, or the one for `date` (YYYY-MM-DD, within seven days of it). */
export async function getBoard(env: Env, date?: string): Promise<Slate> {
  if (date === undefined) return answer(await guardFreshResponse(await boardOf(env).fetch('https://board/slate')));
  if (!slateDateOk(date, Date.now())) return answer(badDate());
  return answer(await guardFreshResponse(await boardOf(env).fetch(`https://board/slate?date=${date}`)));
}

/** A game right now, with its newest 80 events. */
export async function getGame(env: Env, key: string): Promise<GameState> {
  return answer(await ask(env, key, 'state'));
}

/** The same moment as plain text for an AI. */
export async function getGameText(env: Env, key: string, format: Format): Promise<string> {
  if (!FORMATS.has(format)) return answer(badFormat());
  return answer(await ask(env, key, 'state', format), 'text');
}

/** Every event of a game so far, in seq order. */
export async function getEvents(env: Env, key: string): Promise<{ key: string; observed: string; freshUntil?: string; events: GameEvent[] }> {
  return answer(await ask(env, key, 'events'));
}

/** Whether each source answered its last read, as GET /api/health answers it. */
export async function getHealth(env: Env): Promise<{ ok: boolean; time: string; adapters: Array<{ id: string; ok: boolean; checked: string | null }> }> {
  return answer(await boardOf(env).fetch('https://board/health'));
}

/**
 * One view of a game's room: 'state' (with an optional format), 'events' or 'stream'. `client` (clientTag in
 * mcp/limit.ts) lets the room count one client's streams; without it only the room's own cap applies.
 */
export async function ask(env: Env, key: string, view: 'state' | 'events' | 'stream', format?: string, client?: string | null): Promise<Response> {
  const room = await roomOf(env, key);
  if (!room) return notFound();
  const query = new URLSearchParams(format === undefined ? { key } : { key, format });
  if (client) query.set('client', client);
  return guardFreshResponse(await room.fetch(`https://room/${view}?${query}`));
}

/** The body of a good answer, or the answer's error as an EngineError. */
async function answer<T>(res: Response, as: 'json' | 'text' = 'json'): Promise<T> {
  if (res.ok) return (as === 'json' ? await res.json() : await res.text()) as T;
  const body = (await res.json().catch(() => null)) as { error?: unknown; message?: unknown } | null;
  const code = typeof body?.error === 'string' ? body.error : 'unavailable';
  const message = typeof body?.message === 'string' ? body.message : 'Shortstop cannot answer right now. Try again shortly.';
  throw new EngineError(res.status, code, message);
}
