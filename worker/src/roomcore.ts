// The room's logic with no platform in it, so it runs under node in tests. Successive reads of
// one game go in; the state, the patch for listeners and the wait before the next read come out.
//
// Events are held by the source's own id, never by their place in the list. A source's list is not
// only added to at the end: plays are inserted, removed and reordered after they first appear (the
// NHL's play list does all three). So each read's list is compared with the one before it, id by id:
// an id not seen before arrived, an event that differs in any field (its seq included) is sent again,
// and an id that is gone is withdrawn.

import type { AdapterGame, GameEvent, GameState, Lag, Patch, Phase } from './model.ts';
import { SourceDown } from './model.ts';
import { deadline, isFresh, readTime } from './freshness.ts';

/** Events carried in a state. /events has them all. */
export const NEWEST = 80;

const FLOOR = 3; // seconds: no source is read faster than this
const CEILING = 60; // seconds: default backoff/freshness ceiling; explicit source pauses can last longer
/** After the first final read the source is read for this long more: a score or a play can still be corrected. */
export const SETTLE_MS = 10 * 60_000;
/** A game whose first final read comes this long after its scheduled start is long over: it ends at once. */
export const LONG_OVER_MS = 12 * 3_600_000;

export class RoomCore {
  private readonly cadence: (phase: Phase) => number;
  private held: GameState | null = null;
  private all: GameEvent[] = [];
  /** By id: when the room saw the event arrive. */
  private readonly seen = new Map<string, string>();
  /** By id: each event as listeners were last told it, as one string to compare against. */
  private toldEvents = new Map<string, string>();
  /** The rest of what listeners were last told, as one string to compare against. */
  private toldGame = '';
  private pace: number | null = null;
  private failures = 0;
  private lagSeconds: number | null = null;
  /** When the source first called the game final, in ms. Null while it does not. */
  private finalAt: number | null = null;
  private settled = false;

  constructor(cadence: (phase: Phase) => number) {
    this.cadence = cadence;
  }

  /**
   * True once the game is over for good: the source has called it final for SETTLE_MS on end, or
   * it was long over when first read. Active polling ends, but current snapshots still need revalidation. A read that is no longer final
   * (the source took the result back) starts the wait again.
   */
  get done(): boolean {
    return this.settled;
  }

  /** Every event so far, in seq order. */
  get events(): GameEvent[] {
    return this.all;
  }

  /** Restore arrival history only; an archive's old deadline is never renewed by loading it. */
  restore(state: GameState, events: GameEvent[]): void {
    if (this.held !== null) return;
    this.held = { ...state };
    this.all = events;
    for (const event of events) {
      if (event.seen !== undefined) this.seen.set(event.id, event.seen);
      this.toldEvents.set(event.id, JSON.stringify(event));
    }
    this.settled = state.phase === 'final';
  }

  /** Current state only. Archives remain internal; an expired read is not a current answer. */
  state(now: number): GameState | null {
    return this.held && !this.staleAt(now) ? { ...this.held, stale: false } : null;
  }

  /** A read that worked. Returns the patch for listeners, or null when they already have it all. */
  ok(game: AdapterGame, now: number): Patch | null {
    const freshUntil = deadline(game.ref.observed, this.interval(game.ref.phase, game.pace) * 1000, now, game.ref.freshUntil);
    if (freshUntil === null || (game as AdapterGame & { stale?: unknown }).stale === true ||
      (game.ref as typeof game.ref & { stale?: unknown }).stale === true) throw new SourceDown('invalid or expired source read');
    const first = this.held === null;
    // Arrival is only measured while watching. After a gap nobody knows when an event came in,
    // so that read counts as a first read: its new events carry no `seen`.
    const previous = readTime(this.held?.observed, now);
    const watching = !first && this.failures === 0 && previous !== null && now - previous < 3 * this.interval() * 1000;
    const stamp = new Date(now).toISOString();

    // One event per id, the first in the source's order, numbered from 1 with no gaps.
    const events: GameEvent[] = [];
    const arrived = new Set<string>();
    const told = new Map<string, string>();
    const changed: GameEvent[] = [];
    for (const { seen: _, ...event } of game.events) {
      if (told.has(event.id)) continue;
      if (!this.toldEvents.has(event.id)) {
        arrived.add(event.id);
        if (watching) this.seen.set(event.id, stamp);
        else this.seen.delete(event.id);
      }
      // The room owns `seen`: anything an adapter put there was dropped above.
      const seen = this.seen.get(event.id);
      const kept: GameEvent = { ...event, seq: events.length + 1, ...(seen === undefined ? {} : { seen }) };
      const text = JSON.stringify(kept);
      events.push(kept);
      told.set(kept.id, text);
      if (this.toldEvents.get(kept.id) !== text) changed.push(kept);
    }
    const withdrawn = [...this.toldEvents.keys()].filter((id) => !told.has(id));
    for (const id of withdrawn) this.seen.delete(id);
    this.toldEvents = told;

    let lag: Lag = game.lag;
    if (lag.basis === 'event-wall') {
      const newest = events.findLast((event) => arrived.has(event.id) && event.seen !== undefined && event.wall !== null);
      const behind = Math.round((now - Date.parse(newest?.wall ?? '')) / 1000);
      if (Number.isFinite(behind)) this.lagSeconds = Math.max(0, behind);
      lag = { basis: 'event-wall', seconds: this.lagSeconds };
    }

    if (game.ref.phase === 'final') {
      this.finalAt ??= now;
      this.settled = now - this.finalAt >= SETTLE_MS || this.finalAt - Date.parse(game.ref.start) >= LONG_OVER_MS;
    } else {
      this.finalAt = null;
      this.settled = false;
    }

    this.all = events;
    this.pace = game.pace;
    this.failures = 0;
    this.held = {
      ...game.ref,
      freshUntil,
      situation: game.situation,
      events: events.slice(-NEWEST),
      eventCount: events.length,
      lag,
      stale: false,
    };
    // After the first read a listener is sent the whole state, so there is nothing to patch.
    const patch = this.tell(this.held, changed, withdrawn, false);
    return first ? null : patch;
  }

  /**
   * A read that worked but holds nothing newer than the state (a cache served an older copy after a pushed read had
   * the newer): it cannot validate the newer facts or renew their original deadline.
   */
  unchanged(now: number): Patch | null {
    this.failures = 0;
    return null;
  }

  /** A failure changes retry timing only; it never returns a patch containing old facts. */
  fail(_now: number): Patch | null {
    this.failures++;
    return null;
  }

  /** Failed reads double default backoff up to a minute; a longer source pause still applies. */
  wait(): number {
    return Math.max(this.sourcePace(), Math.min(CEILING, this.interval() * 2 ** Math.min(this.failures, 10)));
  }

  /**
   * Seconds between reads while the source answers: the adapter's cadence for the phase, or the
   * source's own pace when that is longer, held between 3 and 60. A value that is not a number
   * means the slowest pace, never the fastest.
   */
  private interval(phase = this.held?.phase ?? 'unknown', pace = this.pace): number {
    const wanted = Math.max(this.cadence(phase), pace ?? 0);
    return Number.isFinite(wanted) ? Math.min(CEILING, Math.max(FLOOR, wanted)) : CEILING;
  }

  private sourcePace(): number {
    return typeof this.pace === 'number' && Number.isFinite(this.pace) && this.pace > 0 ? this.pace : 0;
  }

  private staleAt(now: number): boolean {
    return this.held !== null && !isFresh(this.held, now);
  }

  /** Builds the patch, unless it would repeat what listeners were last told. */
  private tell(state: GameState, events: GameEvent[], withdrawn: string[], stale: boolean): Patch | null {
    const { phase, clock, clockSeconds, clockRunning, period, situation, eventCount, lag } = state;
    // Given in every patch, so a client that applies one never keeps a break's time after the break.
    const breakSeconds = state.breakSeconds ?? null;
    const score = { home: state.home.score, away: state.away.score };
    // The read time and the lag move on every read. On their own they are not news.
    const news = JSON.stringify([phase, clock, clockSeconds, clockRunning, breakSeconds, period, score, situation, eventCount, stale]);
    if (news === this.toldGame && events.length === 0 && withdrawn.length === 0) return null;
    this.toldGame = news;
    return { observed: state.observed, freshUntil: state.freshUntil, phase, clock, clockSeconds, clockRunning, breakSeconds, period, score, situation, events, withdrawn, eventCount, lag, stale };
  }
}
