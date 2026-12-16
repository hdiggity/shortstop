// One room per game. It reads the source only while someone is listening, or when a snapshot is
// asked for and the one it holds is older than the source's pace allows, and it tells every
// listener the same thing at the same moment. After the source first calls the game final it is
// read for ten minutes more, because a score or a play can still be corrected; then the game is
// stored once and never read again.

import type { SyncKvStorage } from '@cloudflare/workers-types';
import { adapters } from './adapters/index.ts';
import { makeFetcher } from './fetcher.ts';
import { readerRobots } from './robots.ts';
import type { RobotsKeeper } from './robots.ts';
import { CACHE, SSE_HEADERS, busy, findGame, json, notFound, sourceDown, sse, text } from './http.ts';
import { NotFound } from './model.ts';
import type { AdapterGame, GameEvent, GameState, Patch } from './model.ts';
import { RoomCore } from './roomcore.ts';
import { requestSigner } from './sign.ts';
import type { Sign } from './sign.ts';
import { renderLine, renderMarkdown, renderText } from './text.ts';

const MAX_LISTENERS = 200; // streams per game; the next one is told to come back
const RETRY_SECONDS = 30;
const PING_MS = 15_000; // a stream is never silent for longer than this
// `end` closes the stream at once and asks a browser's EventSource to wait this long before it connects
// again. An open stream keeps the room awake, and an awake room is billed by the second, so nothing is
// held open once there is nothing left to say.
const END_RETRY_MS = 3_600_000;
const BACKLOG = 32; // messages a listener may fall behind before it is sent away
const ROW = 200; // events per stored row, far below the size limit of one stored value

const RENDER: Record<string, (state: GameState) => string> = { line: renderLine, text: renderText, md: renderMarkdown };
const encoder = new TextEncoder();

type Timer = ReturnType<typeof setTimeout>;

interface Game {
  core: RoomCore;
  pull: () => Promise<AdapterGame>;
}

interface Listener {
  controller: ReadableStreamDefaultController<Uint8Array>;
}

interface Final {
  state: GameState;
  rows: number;
}

// A plain class with a fetch method is all the platform asks of a Durable Object that is only
// reached by fetch, and it lets this file run under node in tests.
export class Room {
  private readonly store: SyncKvStorage;
  private game: Game | null = null;
  private final: Final | null;
  private finalEvents: GameEvent[] | null = null;
  private readonly listeners = new Set<Listener>();
  private reading: Promise<void> | null = null;
  /** Time in ms before which the source is not read. */
  private nextAt = 0;
  /** The source said it has no such game. */
  private missing = false;
  private readTimer: Timer | null = null;
  private pingTimer: Timer | null = null;
  /** Signs each read of the source when the Worker has a signing key (sign.ts). */
  private readonly sign: Sign | undefined;
  /** The Reader, which keeps every origin's robots.txt outcome for the whole Worker. None: the room reads its own. */
  private readonly keeper: RobotsKeeper | undefined;

  // The platform hands a Durable Object the Worker's env as its second argument. Without one nothing is signed.
  constructor(ctx: { storage: { kv: SyncKvStorage } }, env?: { BOT_SIGNING_JWK?: string; READER?: RobotsKeeper }) {
    this.store = ctx.storage.kv;
    this.final = this.store.get<Final>('final') ?? null;
    this.sign = requestSigner(env?.BOT_SIGNING_JWK);
    this.keeper = env?.READER;
  }

  async fetch(request: Request): Promise<Response> {
    const url = new URL(request.url);
    const key = url.searchParams.get('key') ?? '';
    const game = this.bind(key);
    if (!game) return notFound();
    if (url.pathname === '/stream') return this.listen(game);

    const state = await this.current(game);
    if (state instanceof Response) return state;
    // Only a stored game is kept for a day. A final that may still be corrected is kept as briefly as a live one.
    const cache = this.final ? CACHE.final : CACHE.live;
    if (url.pathname === '/events') return json({ key, events: this.everyEvent(game) }, cache);
    if (url.pathname !== '/state') return notFound();
    const format = url.searchParams.get('format');
    if (format === null) return json(state, cache);
    const render = Object.hasOwn(RENDER, format) ? RENDER[format] : undefined;
    return render ? text(render(state), cache) : notFound();
  }

  /** Ties the room to its game the first time it is asked for. The key is checked again here. */
  private bind(key: string): Game | null {
    if (this.game) return this.game;
    const found = findGame(key, adapters);
    if (!found) return null;
    const { adapter, league, id } = found;
    const fetcher = makeFetcher(adapter.hosts, { sign: this.sign, sharedRobots: readerRobots(this.keeper, adapter.hosts) });
    this.game = { core: new RoomCore((phase) => adapter.cadence(phase)), pull: () => adapter.game(league, id, fetcher) };
    return this.game;
  }

  /** The state to answer with, after one more read when the source's pace allows it. */
  private async current(game: Game): Promise<GameState | Response> {
    if (!this.final && Date.now() >= this.nextAt) await this.read(game);
    const state = this.final?.state ?? game.core.state(Date.now());
    if (state) return state;
    return this.missing ? notFound() : sourceDown();
  }

  /** One read of the source, shared by everyone waiting on it. It never throws. */
  private read(game: Game): Promise<void> {
    this.reading ??= this.readOnce(game).finally(() => {
      this.reading = null;
    });
    return this.reading;
  }

  private async readOnce({ core, pull }: Game): Promise<void> {
    let patch: Patch | null;
    try {
      const got = await pull();
      this.missing = false;
      patch = core.ok(got, Date.now());
    } catch (err) {
      // Why it failed goes to the log. Listeners and callers only learn that the source is behind.
      console.warn('read failed:', err instanceof Error ? err.message : 'unknown error');
      this.missing = err instanceof NotFound;
      patch = core.fail(Date.now());
    }
    this.nextAt = Date.now() + core.wait() * 1000;
    if (patch) this.send('patch', patch);
    if (core.done) this.finish(core);
  }

  /** The game is over: keep it for good, say so, and let the listeners go. */
  private finish(core: RoomCore): void {
    const state = core.state(Date.now());
    if (!state || this.final) return;
    const events = core.events;
    this.final = { state, rows: Math.ceil(events.length / ROW) };
    this.finalEvents = events;
    try {
      for (let row = 0; row < this.final.rows; row++) {
        this.store.put(`events:${row}`, events.slice(row * ROW, (row + 1) * ROW));
      }
      this.store.put('final', this.final);
    } catch {
      // Storage refused. The game is still served from memory, and read once more after a restart.
      console.warn('final state not stored');
    }
    const end = frame('end', { observed: state.observed }, END_RETRY_MS);
    for (const listener of [...this.listeners]) {
      try {
        listener.controller.enqueue(end);
      } catch {
        // Already closed or failed: it is let go below all the same.
      }
      this.drop(listener, true);
    }
    this.readTimer = stop(this.readTimer);
  }

  private everyEvent(game: Game): GameEvent[] {
    if (!this.final) return game.core.events;
    if (!this.finalEvents) {
      this.finalEvents = [];
      for (let row = 0; row < this.final.rows; row++) {
        this.finalEvents.push(...(this.store.get<GameEvent[]>(`events:${row}`) ?? []));
      }
    }
    return this.finalEvents;
  }

  /**
   * Opens a stream: the whole state first, then whatever every other listener is told. A stored game has
   * nothing more to say, so its stream is the state and the end, closed at once, and never held.
   */
  private async listen(game: Game): Promise<Response> {
    if (!this.final && this.listeners.size >= MAX_LISTENERS) return busy(RETRY_SECONDS);
    const state = await this.current(game);
    if (state instanceof Response) return state;
    const over = this.final !== null;
    if (!over && this.listeners.size >= MAX_LISTENERS) return busy(RETRY_SECONDS);

    let listener: Listener | undefined;
    const body = new ReadableStream<Uint8Array>({
      start: (controller) => {
        controller.enqueue(frame('state', state));
        if (over) {
          controller.enqueue(frame('end', { observed: state.observed }, END_RETRY_MS));
          controller.close();
          return;
        }
        listener = { controller };
        this.listeners.add(listener);
      },
      cancel: () => {
        if (listener) this.drop(listener);
      },
    });
    if (!over) {
      // The new listener's state is not news to the others: their ping keeps its time.
      if (this.pingTimer === null) this.armPing();
      this.armRead(game);
    }
    return new Response(body, { headers: SSE_HEADERS });
  }

  private send(event: string, data: unknown): void {
    const chunk = frame(event, data);
    for (const listener of this.listeners) {
      // A listener that has stopped reading is sent away, not buffered for. It can connect again.
      const room = listener.controller.desiredSize;
      if (room === null || room <= -BACKLOG) this.drop(listener, true);
      else listener.controller.enqueue(chunk);
    }
    this.armPing();
  }

  /** A listener left, or is sent away. When the last one goes the reads stop. */
  private drop(listener: Listener, close = false): void {
    if (!this.listeners.delete(listener)) return;
    if (close) {
      try {
        listener.controller.close();
      } catch {
        // Already closed or failed: there is nothing left to close.
      }
    }
    if (this.listeners.size === 0) {
      this.readTimer = stop(this.readTimer);
      this.pingTimer = stop(this.pingTimer);
    }
  }

  /** Reads go on for as long as someone listens, each one waiting out the source's pace. */
  private armRead(game: Game): void {
    if (this.readTimer !== null || this.final || this.listeners.size === 0) return;
    this.readTimer = setTimeout(async () => {
      this.readTimer = null;
      // A snapshot may have read in the meantime and moved the time on: then only wait again.
      if (this.listeners.size > 0 && !this.final && Date.now() >= this.nextAt) await this.read(game);
      this.armRead(game);
    }, Math.max(0, this.nextAt - Date.now()));
  }

  /** After fifteen quiet seconds listeners are told the room is still there. A message to all of them starts the wait again. */
  private armPing(): void {
    stop(this.pingTimer);
    this.pingTimer =
      this.listeners.size === 0
        ? null
        : setTimeout(() => {
            this.pingTimer = null;
            const state = this.final?.state ?? this.game?.core.state(Date.now());
            if (state) this.send('ping', { observed: state.observed });
          }, PING_MS);
  }
}

function frame(event: string, data: unknown, retry?: number): Uint8Array {
  return encoder.encode(sse(event, data, retry));
}

function stop(timer: Timer | null): null {
  if (timer !== null) clearTimeout(timer);
  return null;
}
