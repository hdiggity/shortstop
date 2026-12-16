// One room per game. It reads the source only while someone is listening, or when a snapshot is
// asked for and the one it holds is older than the source's pace allows, and it tells every
// listener the same thing at the same moment. Where the source has a push channel (Adapter.push),
// the room holds it while someone listens and reads the game as of each change it names, at most
// once every PUSH_GAP_MS, so a play reaches listeners when it is made rather than at the next poll.
// After the source first calls the game final it is read for ten minutes more, because a score or
// a play can still be corrected; then it is archived and revalidated only when a current view is requested.

import type { SyncKvStorage } from '@cloudflare/workers-types';
import { adapters } from './adapters/index.ts';
import { PushRefused, makeFetcher, makePusher } from './fetcher.ts';
import type { PushSocket } from './fetcher.ts';
import { readerRobots } from './robots.ts';
import type { RobotsKeeper } from './robots.ts';
import { readerPushRefusals } from './push-refusals.ts';
import { readerSourceRefusals } from './source-refusals.ts';
import { CACHE, SSE_HEADERS, busy, findGame, json, notFound, sourceDown, sse, text } from './http.ts';
import { NotFound } from './model.ts';
import type { AdapterGame, GameEvent, GameState, Patch } from './model.ts';
import { RoomCore } from './roomcore.ts';
import { requestSigner } from './sign.ts';
import type { Sign } from './sign.ts';
import { renderLine, renderMarkdown, renderText } from './text.ts';
import { freshHeaders, isFresh, isoTime, readTime } from './freshness.ts';
import { SourceDown } from './model.ts';

const MAX_LISTENERS = 200; // streams per game; the next one is told to come back
const RETRY_SECONDS = 30;
const PING_MS = 15_000; // a stream is never silent for longer than this
// `end` closes the stream at once and asks a browser's EventSource to wait this long before it connects
// again. An open stream keeps the room awake, and an awake room is billed by the second, so nothing is
// held open once there is nothing left to say.
const END_RETRY_MS = 3_600_000;
const BACKLOG = 32; // messages a listener may fall behind before it is sent away
const PER_CLIENT = 3; // streams one client may hold on one game (a household's devices); far below MAX_LISTENERS
const PER_WIDE = 12; // streams one IPv6 /48 may hold on one game: four clients' worth, since a /48 holds 65,536 /64s
// A held stream is let go after STREAM_LIFE_MS with a short `retry:`, and the client connects again, through the
// Worker's admission. A game's view reconnects by itself and loses nothing: the next stream starts with the state.
const STREAM_LIFE_MS = 15 * 60_000;
const RECONNECT_MS = 2_000;
// A game further than FAR_MS from its start is not worth a held room: its stream is the state with a `retry:` that
// brings the client back NEAR_MS before the start, an hour from now at most. A postponed game comes back in an hour.
const FAR_MS = 15 * 60_000;
const NEAR_MS = 10 * 60_000;
const MAX_WAIT_MS = 3_600_000;
const CLIENT = /^[0-9a-f]{16}(?:-[0-9a-f]{16})?$/; // clientTag in mcp/limit.ts: the client, then its IPv6 /48 if any
const ROW = 200; // events per stored row, far below the size limit of one stored value
// A pushed change is read no sooner than this after the last read began, so a burst of messages is one read.
const PUSH_GAP_MS = 3_000;
// A push channel that closes or cannot be opened is asked again after this, doubling up to PUSH_RETRY_MAX_MS. The
// polls go on meanwhile at the source's pace.
const PUSH_RETRY_MS = 5_000;
const PUSH_RETRY_MAX_MS = 300_000;

const RENDER: Record<string, (state: GameState) => string> = { line: renderLine, text: renderText, md: renderMarkdown };
const encoder = new TextEncoder();

type Timer = ReturnType<typeof setTimeout>;

interface Game {
  core: RoomCore;
  pull: (at?: string) => Promise<AdapterGame>;
  /** The source's push channel for this game, or null when it has none. */
  push: { open: () => Promise<PushSocket>; stamp: (data: unknown) => string | null; held: () => Promise<number | null> } | null;
}

interface Listener {
  controller: ReadableStreamDefaultController<Uint8Array>;
  /** The client's tag, or null when the Worker gave none. */
  client: string | null;
  /** When the stream is let go, so the client connects again. */
  until: number;
}

interface Final {
  state: GameState;
  rows: number;
  nextAt?: number;
}

// A plain class with a fetch method is all the platform asks of a Durable Object that is only
// reached by fetch, and it lets this file run under node in tests.
export class Room {
  private readonly store: SyncKvStorage;
  private game: Game | null = null;
  private final: Final | null;
  private finalEvents: GameEvent[] | null = null;
  private archivedEvents: GameEvent[] | null = null;
  private readonly listeners = new Set<Listener>();
  private reading: Promise<void> | null = null;
  /** Time in ms before which the source is not read. */
  private nextAt = 0;
  /** The source said it has no such game. */
  private missing = false;
  private readTimer: Timer | null = null;
  private pingTimer: Timer | null = null;
  private expiryTimer: Timer | null = null;
  private unavailable = false;
  /** Signs each read of the source when the Worker has a signing key (sign.ts). */
  private readonly sign: Sign | undefined;
  /** The Reader, which keeps every origin's robots.txt outcome for the whole Worker. None: the room reads its own. */
  private readonly keeper: RobotsKeeper | undefined;
  /** The push channel while it is open, and whether one is being opened. */
  private socket: PushSocket | null = null;
  private opening = false;
  private pushTimer: Timer | null = null;
  private pushFailures = 0;
  private pushRefusedUntil = 0;
  /** The newest stamp a push named that has not been read yet, and the timer that will read it. */
  private wanted: string | null = null;
  private wantedTimer: Timer | null = null;
  /** The source's stamp for the newest state the room holds (AdapterGame.asOf). */
  private asOf: string | null = null;
  /** When the last read began, in ms. */
  private readAt = 0;
  /** A push can supersede a cache lifetime, but never a delay a source's robots.txt demands. */
  private pushGapMs = PUSH_GAP_MS;
  private sourceReadyAt = 0;

  // The platform hands a Durable Object the Worker's env as its second argument. Without one nothing is signed.
  constructor(ctx: { storage: { kv: SyncKvStorage } }, env?: { BOT_SIGNING_JWK?: string; READER?: RobotsKeeper }) {
    this.store = ctx.storage.kv;
    this.final = this.store.get<Final>('final') ?? null;
    if (Number.isSafeInteger(this.final?.nextAt) && this.final!.nextAt! > 0) this.nextAt = this.final!.nextAt!;
    this.pushRefusedUntil = this.store.get<number>('push-refused-until') ?? 0;
    this.sign = requestSigner(env?.BOT_SIGNING_JWK);
    this.keeper = env?.READER;
  }

  async fetch(request: Request): Promise<Response> {
    const url = new URL(request.url);
    const key = url.searchParams.get('key') ?? '';
    const game = this.bind(key);
    if (!game) return notFound();
    if (url.pathname === '/stream') return this.listen(game, clientOf(url.searchParams.get('client')));

    const state = await this.current(game);
    if (state instanceof Response) return state;
    const cache = this.final ? CACHE.final : CACHE.live;
    if (!isFresh(state, Date.now())) return sourceDown();
    const extra = freshHeaders(state, cache, Date.now());
    if (url.pathname === '/events') return json({ key, observed: state.observed, freshUntil: state.freshUntil, events: this.everyEvent(game) }, cache, 200, extra);
    if (url.pathname !== '/state') return notFound();
    const format = url.searchParams.get('format');
    if (format === null) return json(state, cache, 200, extra);
    const render = Object.hasOwn(RENDER, format) ? RENDER[format] : undefined;
    return render ? text(render(state), cache, extra) : notFound();
  }

  /** Ties the room to its game the first time it is asked for. The key is checked again here. */
  private bind(key: string): Game | null {
    if (this.game) return this.game;
    const found = findGame(key, adapters);
    if (!found) return null;
    const { adapter, league, id } = found;
    const fetcher = makeFetcher(adapter.hosts, { sign: this.sign, sharedRobots: readerRobots(this.keeper, adapter.hosts),
      sourceRefusals: readerSourceRefusals(this.keeper, adapter.hosts) });
    const channel = adapter.push;
    const refusals = channel && readerPushRefusals(this.keeper, channel.hosts);
    let push: Game['push'] = null;
    // No shared store: keep polling. A channel must never bypass another room's host refusal.
    if (channel && refusals) {
      const address = channel.url(id);
      const host = new URL(address).hostname;
      const pusher = makePusher(channel.hosts, { sign: this.sign, sharedRobots: readerRobots(this.keeper, channel.hosts), refusals });
      push = { open: () => pusher(address), stamp: (data) => channel.stamp(data, id), held: () => refusals.check(host) };
    }
    this.game = {
      core: new RoomCore((phase) => adapter.cadence(phase)),
      pull: async (at) => {
        let copyUntil: number | null = null;
        let sourcePace = 0;
        let readyAt = 0;
        const tracked: typeof fetcher = async (address) => {
          const got = await fetcher(address);
          const received = readTime(got.received, Date.now());
          if (received === null) throw new SourceDown('invalid source read time');
          if (typeof got.maxAge === 'number' && Number.isFinite(got.maxAge) && got.maxAge > 0) {
            sourcePace = Math.max(sourcePace, got.maxAge);
            readyAt = Math.max(readyAt, received + got.maxAge * 1000);
          }
          if (got.freshUntil !== undefined) {
            const until = isoTime(got.freshUntil);
            if (until === null) throw new SourceDown('invalid source expiry');
            copyUntil = Math.min(copyUntil ?? until, until);
          }
          return got;
        };
        const got = at === undefined ? await adapter.game(league, id, tracked) : await adapter.game(league, id, tracked, at);
        if (copyUntil !== null) got.ref = { ...got.ref, freshUntil: new Date(Math.min(copyUntil, isoTime(got.ref.freshUntil) ?? copyUntil)).toISOString() };
        if (typeof got.pace === 'number' && Number.isFinite(got.pace) && got.pace > sourcePace) readyAt = Math.max(readyAt, Date.now() + got.pace * 1000);
        const gap = got.minGap ?? 0;
        if (!Number.isFinite(gap) || gap < 0) throw new SourceDown('invalid source minimum gap');
        this.sourceReadyAt = Math.ceil(Math.max(readyAt, this.readAt + gap * 1000));
        return got;
      },
      push,
    };
    if (this.final) {
      this.archivedEvents = this.everyEvent(this.game);
      this.game.core.restore(this.final.state, this.archivedEvents);
    }
    return this.game;
  }

  /** The state to answer with, after one more read when the source's pace allows it. */
  private async current(game: Game): Promise<GameState | Response> {
    if ((!this.final || !isFresh(this.final.state, Date.now())) && Date.now() >= this.nextAt) await this.read(game);
    const state = this.final?.state ?? game.core.state(Date.now());
    if (state && !this.missing && isFresh(state, Date.now())) return state;
    return this.missing ? notFound() : sourceDown();
  }

  /** One read of the source, shared by everyone waiting on it; `at`, a pushed stamp, to read as of. It never throws. */
  private read(game: Game, at?: string): Promise<void> {
    this.reading ??= this.readOnce(game, at).finally(() => {
      this.reading = null;
    });
    return this.reading;
  }

  private async readOnce({ core, pull }: Game, at?: string): Promise<void> {
    this.readAt = Date.now();
    let patch: Patch | null;
    let accepted = false;
    const archived = this.final !== null;
    try {
      const got = await pull(at);
      this.missing = false;
      this.pushGapMs = Math.max(PUSH_GAP_MS, typeof got.minGap === 'number' && Number.isFinite(got.minGap) ? got.minGap * 1000 : 0);
      const stamp = got.asOf ?? null;
      // A cache can serve an older copy after a pushed read already had the newer one: it replaces nothing.
      if (stamp !== null && this.asOf !== null && stamp < this.asOf) {
        patch = core.unchanged(Date.now());
      } else {
        patch = core.ok(got, Date.now());
        if (stamp !== null) this.asOf = stamp;
        accepted = true;
        this.final = null;
        this.finalEvents = null;
      }
    } catch (err) {
      // Why it failed goes to the log. Listeners and callers only learn that the source is behind.
      console.warn('read failed:', err instanceof Error ? err.message : 'unknown error');
      this.missing = err instanceof NotFound;
      patch = core.fail(Date.now());
    }
    const state = core.state(Date.now());
    const normal = Date.now() + core.wait() * 1000;
    this.nextAt = accepted && state ? Math.max(this.sourceReadyAt, Math.min(normal, isoTime(state.freshUntil)!)) : Math.max(normal, this.sourceReadyAt);
    if (accepted && state && isFresh(state, Date.now())) {
      if (this.unavailable) {
        this.unavailable = false;
        this.send('state', state);
      } else if (patch && !patch.stale) this.send('patch', patch);
      this.send('ping', { observed: state.observed, freshUntil: state.freshUntil });
      this.armExpiry(state);
      if (core.done || (archived && state.phase === 'final')) this.finish(core);
    } else if (!state || !isFresh(state, Date.now()) || this.missing) this.tellUnavailable();
  }

  /** Archive the validated final, say so, and release listeners; future current reads still expire. */
  private finish(core: RoomCore): void {
    const state = core.state(Date.now());
    if (!state || !isFresh(state, Date.now())) return;
    const events = core.events;
    this.final = { state, rows: Math.ceil(events.length / ROW), nextAt: this.nextAt };
    this.finalEvents = events;
    try {
      if (JSON.stringify(events) !== JSON.stringify(this.archivedEvents)) {
        for (let row = 0; row < this.final.rows; row++) {
          this.store.put(`events:${row}`, events.slice(row * ROW, (row + 1) * ROW));
        }
      }
      this.store.put('final', this.final);
      this.archivedEvents = events;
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
    this.expiryTimer = stop(this.expiryTimer);
    this.closePush();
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
  private async listen(game: Game, client: string | null): Promise<Response> {
    if (!this.final && this.full(client)) return busy(RETRY_SECONDS);
    const state = await this.current(game);
    if (state instanceof Response) return state;
    if (!isFresh(state, Date.now())) return sourceDown();
    const over = this.final !== null;
    if (!over && this.full(client)) return busy(RETRY_SECONDS);
    const wait = over ? null : holdIn(state, Date.now());

    let listener: Listener | undefined;
    const body = new ReadableStream<Uint8Array>({
      start: (controller) => {
        if (!isFresh(state, Date.now())) {
          controller.enqueue(frame('unavailable', { error: 'source_down', message: 'Fresh source data is unavailable. Try again shortly.', retryAfterS: 1 }));
          controller.close();
          return;
        }
        controller.enqueue(frame('state', state, wait ?? undefined));
        if (over) {
          controller.enqueue(frame('end', { observed: state.observed }, END_RETRY_MS));
          controller.close();
          return;
        }
        // Not worth a held room yet: the state and when to come back, then let go.
        if (wait !== null) {
          controller.close();
          return;
        }
        listener = { controller, client, until: Date.now() + STREAM_LIFE_MS };
        this.listeners.add(listener);
      },
      cancel: () => {
        if (listener) this.drop(listener);
      },
    });
    if (!over && wait === null) {
      // The new listener's state is not news to the others: their ping keeps its time.
      if (this.pingTimer === null) this.armPing();
      this.armRead(game);
      this.armPush(game);
    }
    if (!over && wait === null) this.armExpiry(state);
    return new Response(body, { headers: { ...SSE_HEADERS, ...freshHeaders(state, CACHE.none, Date.now()) } });
  }

  /** The room is full, or this client, or its IPv6 /48, already holds its share of the room's streams. */
  private full(client: string | null): boolean {
    if (this.listeners.size >= MAX_LISTENERS) return true;
    if (client === null) return false;
    const [own, wide] = client.split('-');
    let held = 0;
    let near = 0;
    for (const listener of this.listeners) {
      const [theirs, theirWide] = (listener.client ?? '').split('-');
      if (theirs === own) held += 1;
      if (wide !== undefined && theirWide === wide) near += 1;
    }
    return held >= PER_CLIENT || near >= PER_WIDE;
  }

  private send(event: string, data: unknown): void {
    if ((event === 'patch' || event === 'state' || event === 'ping') && !isFresh(data, Date.now())) {
      this.tellUnavailable();
      return;
    }
    const chunk = frame(event, data);
    const now = Date.now();
    for (const listener of this.listeners) {
      if (now >= listener.until) {
        this.release(listener);
        continue;
      }
      // A listener that has stopped reading is sent away, not buffered for. It can connect again.
      const room = listener.controller.desiredSize;
      if (room === null || room <= -BACKLOG) this.drop(listener, true);
      else listener.controller.enqueue(chunk);
    }
    this.armPing();
  }

  /** A stream whose time is up: told to connect again in two seconds, then let go. */
  private release(listener: Listener): void {
    const state = this.final?.state ?? this.game?.core.state(Date.now());
    try {
      if (state && isFresh(state, Date.now())) listener.controller.enqueue(frame('ping', { observed: state.observed, freshUntil: state.freshUntil }, RECONNECT_MS));
      else listener.controller.enqueue(frame('unavailable', { error: 'source_down', message: 'Fresh source data is unavailable. Try again shortly.', retryAfterS: 2 }, RECONNECT_MS));
    } catch {
      // Already closed or failed: drop() lets it go all the same.
    }
    this.drop(listener, true);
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
      this.expiryTimer = stop(this.expiryTimer);
      this.closePush();
    }
  }

  /** Holds the source's push channel while someone listens, opening it when it is not open or being opened. */
  private armPush(game: Game): void {
    const push = game.push;
    if (!push || this.socket || this.opening || this.pushTimer !== null || this.final || this.listeners.size === 0 || Date.now() < this.pushRefusedUntil) return;
    if (this.pushRefusedUntil !== 0) {
      this.pushRefusedUntil = 0;
      try { this.store.delete('push-refused-until'); } catch { /* Its stored expiry already allows the channel. */ }
    }
    this.opening = true;
    push.open().then(
      (socket) => {
        this.opening = false;
        // Everyone left, or the game ended, while it was being opened.
        if (this.final || this.listeners.size === 0) {
          shut(socket);
          return;
        }
        this.socket = socket;
        this.pushFailures = 0;
        socket.addEventListener('message', (event) => {
          if (this.socket === socket) void this.pushed(game, event.data, socket);
        });
        const lost = (): void => {
          if (this.socket !== socket) return; // closed by the room itself
          this.socket = null;
          shut(socket);
          this.retryPush(game);
        };
        socket.addEventListener('close', lost);
        socket.addEventListener('error', lost);
      },
      (err: unknown) => {
        this.opening = false;
        // Why goes to the log; listeners still get every change, at the pace of the polls.
        console.warn('push channel not opened:', err instanceof Error ? err.message : 'unknown error');
        if (err instanceof PushRefused) {
          this.holdPush(err.until);
        } else this.retryPush(game);
      },
    );
  }

  /** The channel closed or failed transiently: asked again later, for as long as someone listens. */
  private retryPush(game: Game): void {
    if (this.final || this.listeners.size === 0 || this.pushTimer !== null) return;
    const waitMs = Math.min(PUSH_RETRY_MAX_MS, PUSH_RETRY_MS * 2 ** this.pushFailures);
    this.pushFailures += 1;
    this.pushTimer = setTimeout(() => {
      this.pushTimer = null;
      this.armPush(game);
    }, waitMs);
  }

  /** A message on the channel. A stamp newer than any held or wanted is read, once PUSH_GAP_MS has passed. */
  private async pushed(game: Game, data: unknown, socket: PushSocket): Promise<void> {
    const at = game.push?.stamp(data) ?? null;
    if (at === null || this.final) return;
    let until: number | null;
    try { until = await game.push!.held(); }
    catch {
      // A missing shared outcome is never permission to keep consuming the channel.
      if (this.socket === socket) { this.closePush(); this.retryPush(game); }
      return;
    }
    if (this.socket !== socket || this.final || this.listeners.size === 0) return;
    if (until !== null) { this.holdPush(until); return; }
    if ((this.asOf !== null && at <= this.asOf) || (this.wanted !== null && at <= this.wanted)) return;
    this.wanted = at;
    this.armWanted(game);
  }

  /** The shared host hold (or a refusal of this game's channel), at its original expiry. */
  private holdPush(until: number): void {
    this.closePush();
    this.pushRefusedUntil = until;
    try { this.store.put('push-refused-until', until); } catch { /* The in-memory hold still applies. */ }
  }

  private armWanted(game: Game): void {
    if (this.wantedTimer !== null || this.wanted === null) return;
    this.wantedTimer = setTimeout(async () => {
      this.wantedTimer = null;
      // One read at a time: a read under way is waited for, and the gap is counted from when it began.
      if (this.reading) await this.reading;
      if (this.wanted === null || this.final || this.listeners.size === 0) return;
      if (Date.now() < this.readAt + this.pushGapMs) {
        this.armWanted(game);
        return;
      }
      // Another game may have received a host-wide refusal while this stamp waited for its turn.
      let until: number | null;
      try { until = await game.push!.held(); }
      catch { this.closePush(); this.retryPush(game); return; }
      if (until !== null) { this.holdPush(until); return; }
      if (this.wanted === null || this.final || this.listeners.size === 0) return;
      const at = this.wanted;
      this.wanted = null;
      if (this.asOf === null || at > this.asOf) await this.read(game, at);
      // A newer stamp may have come in during the read.
      this.armWanted(game);
    }, Math.min(2_147_483_647, Math.max(0, this.readAt + this.pushGapMs - Date.now())));
  }

  /** Lets the push channel go: nobody listens, or the game is over. */
  private closePush(): void {
    this.pushTimer = stop(this.pushTimer);
    this.wantedTimer = stop(this.wantedTimer);
    this.wanted = null;
    this.pushFailures = 0;
    const socket = this.socket;
    this.socket = null;
    if (socket) shut(socket);
  }

  /** Reads go on for as long as someone listens, each one waiting out the source's pace. */
  private armRead(game: Game): void {
    if (this.readTimer !== null || this.final || this.listeners.size === 0) return;
    this.readTimer = setTimeout(async () => {
      this.readTimer = null;
      // A snapshot may have read in the meantime and moved the time on: then only wait again.
      if (this.listeners.size > 0 && !this.final && Date.now() >= this.nextAt) await this.read(game);
      this.armRead(game);
    }, Math.min(2_147_483_647, Math.max(0, this.nextAt - Date.now())));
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
            if (state && isFresh(state, Date.now())) this.send('ping', { observed: state.observed, freshUntil: state.freshUntil });
            else this.tellUnavailable();
          }, PING_MS);
  }

  private armExpiry(state: GameState): void {
    this.expiryTimer = stop(this.expiryTimer);
    if (this.listeners.size === 0 || this.final || !isFresh(state, Date.now())) return;
    this.expiryTimer = setTimeout(() => {
      this.expiryTimer = null;
      const held = this.game?.core.state(Date.now());
      if (!held || !isFresh(held, Date.now())) this.tellUnavailable();
      else this.armExpiry(held);
    }, Math.max(0, isoTime(state.freshUntil)! - Date.now()));
  }

  private tellUnavailable(): void {
    this.expiryTimer = stop(this.expiryTimer);
    if (this.unavailable || this.listeners.size === 0) return;
    this.unavailable = true;
    this.send('unavailable', { error: 'source_down', message: 'Fresh source data is unavailable. Try again shortly.',
      retryAfterS: Math.max(1, Math.ceil((this.nextAt - Date.now()) / 1000)) });
  }
}

/**
 * How long until a stream on this game is worth a held room, in ms, or null when it is worth one now. Live, a break, a
 * final still being corrected and an unknown phase are held. A game more than FAR_MS from its start comes back NEAR_MS
 * before it, an hour from now at most; a postponed one in an hour.
 */
function holdIn(state: GameState, now: number): number | null {
  if (state.phase === 'postponed') return MAX_WAIT_MS;
  if (state.phase !== 'pre') return null;
  const until = Date.parse(state.start) - now;
  return until > FAR_MS ? Math.min(MAX_WAIT_MS, until - NEAR_MS) : null;
}

const clientOf = (value: string | null): string | null => (value !== null && CLIENT.test(value) ? value : null);

function frame(event: string, data: unknown, retry?: number): Uint8Array {
  return encoder.encode(sse(event, data, retry));
}

function stop(timer: Timer | null): null {
  if (timer !== null) clearTimeout(timer);
  return null;
}

/** Closes a push channel the room is done with. One already closed or failed is let go all the same. */
function shut(socket: PushSocket): void {
  try {
    socket.close(1000, 'done');
  } catch {
    // Already closed.
  }
}
