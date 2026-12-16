// The MCP App view under node: the page's own script, run against a stand-in host and stand-ins for the DOM,
// EventSource, BroadcastChannel, IntersectionObserver, fetch and the clock. Nothing touches the network. The host side
// plays the MCP Apps bridge (2026-01-26); every message the page sends is recorded in order.

import assert from 'node:assert/strict';
import { test } from 'node:test';
import { inflateSync } from 'node:zlib';
import { ICON_DATA_URI } from '../src/mcp/icon.ts';
import { GAME_VIEW_URI, VIEW_META_KEY } from '../src/mcp/types.ts';
import { GAME_VIEW, VIEW_HTML, readView } from '../src/mcp/view.ts';

type Json = Record<string, any>;
type Listener = (event: any) => void;

const SCRIPT = VIEW_HTML.slice(VIEW_HTML.indexOf('<script>') + 8, VIEW_HTML.lastIndexOf('</script>'));
// Every id in the markup, and the ones that start hidden. The stand-in DOM refuses any other id, so a typo fails.
const TAGS = [...VIEW_HTML.matchAll(/<[a-z]+\b[^>]*\sid="([^"]+)"[^>]*>/g)];
const IDS = new Set(TAGS.map((m) => m[1]));
const HIDDEN = new Set(TAGS.filter((m) => /\shidden[\s>]/.test(m[0])).map((m) => m[1]));

const T0 = Date.parse('2026-12-15T23:00:00.000Z');
const KEY = 'nhl.nhl.2026020536';
/** Text with every space as a plain one: Intl puts a narrow no-break space before AM and PM. */
const text = (el: any): string => String(el.textContent).replace(/\s/g, ' ');
const STREAM = `https://shortstop.sh/api/game/${KEY}/stream`;
const MIN = 60_000;

const flush = () => new Promise<void>((resolve) => setImmediate(resolve));

class El {
  textContent = '';
  hidden: boolean;
  attrs = new Map<string, string>();
  classes = new Set<string>();
  children: El[] = [];
  listeners = new Map<string, Listener[]>();
  namespaceURI = 'svg';
  style: { props: Record<string, string>; setProperty(k: string, v: string): void };
  classList: { toggle(name: string, on?: boolean): boolean; contains(name: string): boolean };
  id: string;
  tag: string;
  height: () => number;
  constructor(id: string, tag = 'div', height = () => 0) {
    this.id = id;
    this.tag = tag;
    this.height = height;
    this.hidden = HIDDEN.has(id);
    const props: Record<string, string> = {};
    this.style = { props, setProperty: (k, v) => { props[k] = v; } };
    this.classList = {
      toggle: (name, on) => {
        const want = on ?? !this.classes.has(name);
        if (want) this.classes.add(name);
        else this.classes.delete(name);
        return want;
      },
      contains: (name) => this.classes.has(name),
    };
  }
  set innerHTML(_: string) { throw new Error('innerHTML used'); }
  setAttribute(k: string, v: unknown) { this.attrs.set(k, String(v)); }
  getAttribute(k: string) { return this.attrs.get(k) ?? null; }
  removeAttribute(k: string) { this.attrs.delete(k); }
  replaceChildren(...nodes: El[]) { this.children = nodes; }
  addEventListener(type: string, f: Listener) { this.listeners.set(type, [...(this.listeners.get(type) ?? []), f]); }
  dispatch(type: string, event: Json = {}) { for (const f of this.listeners.get(type) ?? []) f({ type, ...event }); }
  getBoundingClientRect() { return { height: this.height() }; }
}

interface Options {
  hostContext?: Json;
  tools?: (params: Json) => Json;              // the host's answer to tools/call; throw for a JSON-RPC error
  displayMode?: (params: Json) => Json;        // the host's answer to ui/request-display-mode; throw to refuse
  fetch?: (url: string) => Promise<Json>;      // the page's fetch; throw to refuse it
  channels?: Map<string, Set<any>>;            // shared between pages to test supersession
  height?: () => number;
}

/** One page in one frame, with its host, its clock and its timers. */
function boot(opts: Options = {}) {
  const clock = { t: T0 };
  const out: Json[] = [];
  const fetched: string[] = [];
  const timers = new Map<number, { at: number; fn: () => void }>();
  let tid = 0;
  const setTimeout = (fn: () => void, ms?: number) => { timers.set(++tid, { at: clock.t + Math.max(0, ms ?? 0), fn }); return tid; };
  const clearTimeout = (id: number) => { timers.delete(id); };
  class FakeDate extends Date {
    constructor(value?: number | string) {
      if (value === undefined) super(clock.t);
      else super(value);
    }
    static now() { return clock.t; }
  }

  let height = 0;
  const root = new El('root', 'html', () => (opts.height ? opts.height() : (height += 1)));
  const els = new Map<string, El>();
  const docListeners = new Map<string, Listener[]>();
  const document = {
    documentElement: root,
    hidden: false,
    getElementById(id: string) {
      if (!IDS.has(id)) throw new Error(`no element #${id} in the markup`);
      if (!els.has(id)) els.set(id, new El(id));
      return els.get(id)!;
    },
    createElementNS(_ns: string, tag: string) { return new El('', tag); },
    addEventListener(type: string, f: Listener) { docListeners.set(type, [...(docListeners.get(type) ?? []), f]); },
  };
  const fire = (type: string) => { for (const f of docListeners.get(type) ?? []) f({ type }); };

  let onMessage: Listener = () => {};
  const parent = {
    postMessage(m: Json) {
      out.push(structuredClone(m));
      queueMicrotask(() => host(m));
    },
  };
  const window = { parent, addEventListener(type: string, f: Listener) { if (type === 'message') onMessage = f; } };
  const deliver = (data: Json, source: unknown = parent) => onMessage({ source, data });
  function host(m: Json) {
    if (m.method === undefined || m.id === undefined) return;
    const answer = (fn: () => Json) => {
      try { deliver({ jsonrpc: '2.0', id: m.id, result: fn() }); }
      catch (e) { deliver({ jsonrpc: '2.0', id: m.id, error: { code: -32000, message: String(e) } }); }
    };
    if (m.method === 'ui/initialize') {
      answer(() => ({ protocolVersion: '2026-01-26', hostInfo: { name: 'stub', version: '0' }, hostCapabilities: {}, hostContext: opts.hostContext ?? { theme: 'light', locale: 'en-US', timeZone: 'UTC' } }));
    } else if (m.method === 'tools/call') {
      answer(() => { if (!opts.tools) throw new Error('no tools'); return opts.tools(m.params); });
    } else if (m.method === 'ui/request-display-mode') {
      answer(() => { if (!opts.displayMode) throw new Error('refused'); return opts.displayMode(m.params); });
    }
  }

  const streams: any[] = [];
  class FakeEventSource {
    readyState = 0;
    closed = false;
    listeners = new Map<string, Listener[]>();
    url: string;
    constructor(url: string) { this.url = url; streams.push(this); }
    addEventListener(type: string, f: Listener) { this.listeners.set(type, [...(this.listeners.get(type) ?? []), f]); }
    close() { this.readyState = 2; this.closed = true; }
    emit(type: string, data: unknown) { this.readyState = 1; for (const f of this.listeners.get(type) ?? []) f({ data: JSON.stringify(data) }); }
    /** An error: closed for good by the browser (a refusal), or about to be retried by it (a drop). */
    fail(closed: boolean) {
      this.readyState = closed ? 2 : 0;
      this.closed = closed;
      for (const f of this.listeners.get('error') ?? []) f({});
    }
  }

  const channels = opts.channels ?? new Map<string, Set<any>>();
  class FakeBroadcastChannel {
    onmessage: Listener | null = null;
    closed = false;
    name: string;
    constructor(name: string) {
      this.name = name;
      if (!channels.has(name)) channels.set(name, new Set());
      channels.get(name)!.add(this);
    }
    postMessage(data: unknown) {
      for (const other of channels.get(this.name) ?? []) {
        if (other !== this && !other.closed) queueMicrotask(() => other.onmessage?.({ data: structuredClone(data) }));
      }
    }
    close() { this.closed = true; channels.get(this.name)?.delete(this); }
  }

  let observer: Listener = () => {};
  class FakeIntersectionObserver {
    constructor(cb: Listener) { observer = cb; }
    observe() {}
  }

  const fetch = async (url: string) => {
    fetched.push(url);
    if (!opts.fetch) throw new TypeError('Refused by the content security policy');
    return opts.fetch(url);
  };

  new Function('window', 'document', 'EventSource', 'BroadcastChannel', 'IntersectionObserver', 'fetch', 'setTimeout',
    'clearTimeout', 'Date', 'crypto', SCRIPT)(window, document, FakeEventSource, FakeBroadcastChannel, FakeIntersectionObserver,
    fetch, setTimeout, clearTimeout, FakeDate, globalThis.crypto);

  return {
    clock, out, fetched, timers, root, document, streams,
    el: (id: string) => document.getElementById(id),
    deliver,
    fire,
    see(on: boolean) { observer([{ isIntersecting: on }]); },
    open: () => streams.filter((s) => !s.closed),
    sent: (method: string) => out.filter((m) => m.method === method),
    /** Runs the timers due in the next `ms`, in order, letting promises settle after each. */
    async advance(ms: number) {
      const end = clock.t + ms;
      for (;;) {
        let due: [number, { at: number; fn: () => void }] | null = null;
        for (const entry of timers) if (entry[1].at <= end && (!due || entry[1].at < due[1].at)) due = entry;
        if (!due) break;
        timers.delete(due[0]);
        clock.t = Math.max(clock.t, due[1].at);
        due[1].fn();
        await flush();
      }
      clock.t = end;
      await flush();
    },
  };
}

function hockey(over: Json = {}): Json {
  return {
    key: KEY, sport: 'ice-hockey', league: 'NHL', start: '2026-12-15T22:00:00Z', phase: 'live', clock: '12:34', period: '2nd',
    home: { id: '6', code: 'BOS', name: 'Bruins', score: 3, color: '#FFB81C' },
    away: { id: '10', code: 'TOR', name: '<img src=x onerror=1>', score: 2, color: 'red;x' },
    source: { id: 'nhl', name: 'NHL', url: 'https://www.nhl.com/' }, observed: '2026-12-15T22:59:58Z', freshUntil: new Date(T0 + 58_000).toISOString(),
    situation: { kind: 'ice-hockey', strength: '5v4', powerPlay: 'home', shots: { home: 25, away: 21 }, emptyNet: null },
    events: [
      { seq: 1, id: 'a', type: 'shot', text: 'Shot by Marchand', period: '2nd', clock: '13:10', wall: null, team: 'home', at: { x: 0.85, y: 0.4 } },
      { seq: 2, id: 'b', type: 'goal', text: 'Goal by Pastrnak, wrist shot', period: '2nd', clock: '12:51', wall: null, team: 'home', at: { x: 0.9, y: 0.5 }, score: { home: 3, away: 2 }, scoring: true },
    ],
    eventCount: 2, lag: { basis: 'source-stamp', seconds: 4 }, stale: false,
    ...over,
  };
}

function baseball(over: Json = {}): Json {
  return {
    key: 'mlb.17.869914', sport: 'baseball', league: 'Liga Venezolana', start: '2026-12-15T22:00:00Z', phase: 'live', clock: null, period: 'Top 3',
    home: { id: '1', code: 'LAG', name: 'Tiburones', score: 0 }, away: { id: '2', code: 'MAG', name: 'Navegantes', score: 3 },
    source: { id: 'mlb', name: 'MLB Stats', url: 'https://www.mlb.com/' }, observed: '2026-12-15T22:59:50Z', freshUntil: new Date(T0 + 50_000).toISOString(),
    situation: { kind: 'baseball', half: 'top', inning: 3, balls: 3, strikes: 1, outs: 2, bases: { first: true, second: true, third: false },
      batter: 'A. Batter', pitcher: 'P. Pitcher', lastPitch: { px: 0.1, pz: 2.4, type: 'Slider', mph: 86.6, call: 'Ball' }, zone: null, line: { home: [0, 0], away: [2, 1] } },
    events: [
      { seq: 4, id: '4', type: 'out', text: 'C. Hitter grounds out to second', period: 'Top 3', clock: null, wall: '2026-12-15T22:58:02Z', team: 'away' },
      { seq: 5, id: '5.2', type: 'pitch', text: 'Ball', period: 'Top 3', clock: null, wall: '2026-12-15T22:59:41Z', team: 'away' },
    ],
    eventCount: 5, lag: { basis: 'event-wall', seconds: 9 }, stale: false,
    ...over,
  };
}

/** show_game's result for a state: the text for the model, the contract, and the state for the view in _meta. */
function shown(state: Json | null, sc: Json = {}): Json {
  return {
    content: [{ type: 'text', text: '```\nTOR 2 at BOS 3\n```' }],
    structuredContent: { type: 'drawing', answer: '```\nTOR 2 at BOS 3\n```', as_of: '2026-12-15T22:59:58Z', stale: false, sources: [],
      key: state?.key ?? KEY, seq: 1, createdAt: T0, stream: STREAM, ...sc },
    ...(state ? { _meta: { [VIEW_META_KEY]: state } } : {}),
  };
}

const RESULT = 'ui/notifications/tool-result';
const note = (method: string, params: Json = {}) => ({ jsonrpc: '2.0', method, params });

async function mounted(state: Json | null = hockey(), opts: Options = {}, sc: Json = {}) {
  const v = boot(opts);
  await flush();
  v.deliver(note(RESULT, shown(state, sc)));
  await flush();
  return v;
}

test('the handshake: ui/initialize first, initialized after its answer, then the host context applies', async () => {
  const v = boot({ hostContext: { theme: 'dark', styles: { variables: { '--color-text-primary': '#fafafa', 'color': 'red' } } } });
  assert.equal(v.out.length, 1, 'nothing but ui/initialize before the host answers');
  await flush();
  assert.equal(v.out[0].method, 'ui/initialize');
  assert.equal(typeof v.out[0].id, 'number');
  assert.deepEqual(v.out[0].params, {
    appInfo: { name: 'shortstop-game', version: '2.0.0' },
    appCapabilities: { availableDisplayModes: ['inline', 'fullscreen'] },
    protocolVersion: '2026-01-26',
  });
  assert.equal(v.out[1].method, 'ui/notifications/initialized');
  assert.equal('id' in v.out[1], false, 'a notification has no id');
  assert.equal(v.out[2].method, 'ui/notifications/size-changed', 'the first paint is the skeleton');
  assert.equal(v.root.getAttribute('data-mode'), 'dark');
  assert.equal(v.root.style.props['--color-text-primary'], '#fafafa');
  assert.equal('color' in v.root.style.props, false, 'only custom properties are taken from the host');
  assert.equal(v.el('skel').hidden, false);
  assert.equal(v.el('card').hidden, true);
  assert.equal(v.streams.length, 0, 'nothing opens before a result');
});

test('ping and ui/resource-teardown are answered with {}, and teardown closes the stream', async () => {
  const v = await mounted();
  assert.equal(v.open().length, 1);
  v.deliver({ jsonrpc: '2.0', id: 'p1', method: 'ping' });
  v.deliver({ jsonrpc: '2.0', id: 'x1', method: 'tools/list' });
  await flush();
  assert.deepEqual(v.out.find((m) => m.id === 'p1'), { jsonrpc: '2.0', id: 'p1', result: {} });
  assert.equal(v.out.find((m) => m.id === 'x1')?.error.code, -32601, 'an unknown host request gets method not found');
  v.deliver({ jsonrpc: '2.0', id: 't1', method: 'ui/resource-teardown', params: {} });
  await flush();
  assert.deepEqual(v.out.find((m) => m.id === 't1'), { jsonrpc: '2.0', id: 't1', result: {} });
  assert.equal(v.open().length, 0);
  assert.equal(v.timers.size, 0, 'no timer is left behind');
  v.fire('pointerdown');
  await v.advance(MIN);
  assert.equal(v.streams.length, 1, 'nothing reopens after teardown');
});

test('messages from anything but the parent frame, or not JSON-RPC 2.0, are ignored', async () => {
  const v = boot();
  await flush();
  v.deliver(note(RESULT, shown(hockey())), {});
  v.deliver({ ...note(RESULT, shown(hockey())), jsonrpc: '1.0' });
  await flush();
  assert.equal(v.el('card').hidden, true);
  assert.equal(v.streams.length, 0);
});

test('the first paint comes from _meta, with source text set as text and only a hex colour taken', async () => {
  const v = await mounted();
  assert.equal(v.el('card').hidden, false);
  assert.equal(v.el('skel').hidden, true);
  assert.equal(v.el('home-score').textContent, '3');
  assert.equal(v.el('away-score').textContent, '2');
  assert.equal(v.el('away-code').textContent, 'TOR');
  assert.equal(v.el('away-name').textContent, '<img src=x onerror=1>');
  assert.equal(v.el('home-bar').style.props['--team'], '#FFB81C');
  assert.equal(v.el('away-bar').style.props['--team'], 'transparent');
  assert.equal(v.el('league').textContent, 'NHL');
  assert.equal(v.el('when').textContent, '2nd 12:34');
  assert.equal(v.el('chip').textContent, 'Live');
  assert.equal(text(v.el('read')), 'Updated 10:59:58 PM · NHL', 'the verified read time stays visible');
  assert.equal(v.el('play').textContent, '2nd 12:51 · Goal by Pastrnak, wrist shot');
  assert.equal(v.el('hockey').hidden, false);
  assert.equal(v.el('ball').hidden, true);
  assert.deepEqual(v.el('marks').children.map((c) => c.getAttribute('class')), ['shot', 'goal'], 'goals are drawn over shots');
  assert.equal(v.el('marks').children[1].getAttribute('cx'), '180.0');
  assert.equal(v.el('hockey-info').textContent, 'Shots TOR 21 · BOS 25 · Skaters TOR 4, BOS 5 · BOS power play');
  assert.equal(v.el('end-away').textContent, 'TOR');
  assert.equal(v.el('note').hidden, true);
});

test('a baseball state draws the runners, the count and the outs', async () => {
  const v = await mounted(baseball());
  assert.equal(v.el('ball').hidden, false);
  assert.equal(v.el('hockey').hidden, true);
  assert.deepEqual(['b1', 'b2', 'b3'].map((id) => v.el(id).classes.has('on')), [true, true, false]);
  assert.equal(v.el('diamond').getAttribute('aria-label'), 'Runners on first and second');
  assert.equal(v.el('balls').textContent, '3');
  assert.equal(v.el('strikes').textContent, '1');
  assert.deepEqual(['o1', 'o2', 'o3'].map((id) => v.el(id).classes.has('on')), [true, true, false]);
  assert.equal(v.el('outs').getAttribute('aria-label'), '2 outs');
  assert.equal(v.el('pitch').textContent, 'Last pitch: Slider, 87 mph, Ball');
  assert.equal(text(v.el('read')), 'Updated 10:59:50 PM · MLB Stats · 9 s behind play');
  assert.equal(v.el('play').textContent, 'Top 3 · C. Hitter grounds out to second', 'the newest pitch has its own line, so the play line skips pitches');
});

test('a stale state withholds game facts and offers a current read', async () => {
  const v = await mounted(hockey({ stale: true }));
  assert.equal(v.el('card').hidden, true);
  assert.match(text(v.el('note')), /unavailable.*Expired facts are withheld/);
  assert.equal(text(v.el('home-score')), '');
  assert.equal(text(v.el('play')), '');
  assert.equal(text(v.el('follow')), 'Retry current data');
});

test('every current phase fails closed for missing, expired, future or invalid source deadlines', async () => {
  for (const phase of ['live', 'break', 'pre', 'postponed', 'final']) {
    for (const over of [{ freshUntil: undefined }, { freshUntil: new Date(T0).toISOString() },
      { observed: new Date(T0 + 1).toISOString() }, { freshUntil: new Date(T0 + MIN + 1).toISOString() },
      { freshUntil: '2026-02-31T00:00:00.000Z' }, { stale: true }]) {
      const v = await mounted(hockey({ phase, ...over }));
      assert.equal(v.el('card').hidden, true, phase + ' ' + JSON.stringify(over));
      assert.equal(text(v.el('home-score')), '');
      assert.equal(text(v.el('play')), '');
      assert.doesNotMatch(text(v.el('note')), /Pastrnak|Bruins|TOR 2/);
    }
  }
});

test('an unchanged visible stream loses its facts at the exact source deadline', async () => {
  const v = await mounted(hockey({ freshUntil: new Date(T0 + 1_000).toISOString() }));
  await v.advance(999);
  assert.equal(v.el('card').hidden, false);
  await v.advance(1);
  assert.equal(v.el('card').hidden, true);
  assert.equal(text(v.el('home-score')), '');
  assert.equal(v.el('marks').children.length, 0);
  assert.equal(text(v.el('read')), '');
  assert.equal(text(v.el('follow')), 'Retry current data');
  assert.equal(v.open().length, 1, 'expiry does not duplicate the existing connection');
  assert.equal(v.fetched.length, 0, 'an existing stream owns recovery');
});

test('only a genuine successful-read ping renews validity and a shorter deadline takes effect', async () => {
  const v = await mounted();
  const s = v.streams[0];
  await v.advance(1_000);
  s.emit('ping', { observed: new Date(v.clock.t).toISOString(), freshUntil: new Date(v.clock.t + 1_000).toISOString() });
  await v.advance(999);
  assert.equal(v.el('card').hidden, false);
  await v.advance(1);
  assert.equal(v.el('card').hidden, true, 'the shorter deadline was not stretched to the previous one');
  s.emit('state', hockey({ observed: new Date(v.clock.t).toISOString(), freshUntil: new Date(v.clock.t + 5_000).toISOString() }));
  assert.equal(v.el('card').hidden, false);
  s.emit('ping', { observed: new Date(v.clock.t).toISOString() });
  assert.equal(v.el('card').hidden, true, 'transport without a verified deadline invalidates the view');
  await v.advance(1);
  s.emit('ping', { observed: new Date(v.clock.t).toISOString(), freshUntil: new Date(v.clock.t + 5_000).toISOString() });
  assert.equal(v.el('card').hidden, true, 'a ping cannot clear source invalidation');
  s.emit('state', hockey({ observed: new Date(v.clock.t).toISOString(), freshUntil: new Date(v.clock.t + 5_000).toISOString() }));
  assert.equal(v.el('card').hidden, false, 'verified source state recovers the view');
});

test('source unavailability and future patches never expose held or new score facts', async () => {
  const v = await mounted();
  const s = v.streams[0];
  s.emit('unavailable', { error: 'source_down' });
  assert.equal(v.el('card').hidden, true);
  assert.equal(text(v.el('home-score')), '');
  s.emit('state', hockey());
  assert.equal(v.el('card').hidden, false);
  s.emit('patch', { observed: new Date(T0 + 1).toISOString(), freshUntil: new Date(T0 + 30_000).toISOString(), stale: false,
    phase: 'live', score: { home: 99, away: 88 }, events: [], situation: hockey().situation });
  assert.equal(v.el('card').hidden, true);
  assert.equal(text(v.el('home-score')), '');
  assert.doesNotMatch(text(v.el('note')), /99|88/);
});

test('hidden views make no freshness requests and withhold expired data before returning', async () => {
  const v = await mounted();
  v.document.hidden = true;
  v.fire('visibilitychange');
  assert.equal(v.open().length, 0);
  await v.advance(2 * MIN);
  assert.equal(v.fetched.length, 0);
  v.document.hidden = false;
  v.fire('visibilitychange');
  assert.equal(v.el('card').hidden, true);
  assert.equal(text(v.el('home-score')), '');
  assert.equal(v.open().length, 1);
});

test('a repeated host result with no verified state cannot reuse a previously displayed game', async () => {
  const v = await mounted();
  v.deliver(note(RESULT, shown(null, { key: KEY, createdAt: T0 + 1, seq: 2 })));
  await flush();
  assert.equal(v.el('card').hidden, true);
  assert.equal(text(v.el('home-score')), '');
  assert.equal(v.open().length, 1);
});

test('a deferred HTTP reply cannot repaint a torn-down or cancelled view', async () => {
  for (const teardown of [true, false]) {
    let resolve!: (reply: Json) => void;
    const pending = new Promise<Json>((done) => { resolve = done; });
    const v = await mounted(hockey(), { fetch: async () => pending });
    v.streams[0].fail(true); v.streams[1].fail(true);
    await v.advance(0);
    assert.equal(v.fetched.length, 1);
    if (teardown) v.deliver({ jsonrpc: '2.0', id: 'closed', method: 'ui/resource-teardown' });
    else v.deliver(note('ui/notifications/tool-cancelled'));
    await flush();
    resolve({ ok: true, json: async () => hockey({ home: { ...hockey().home, score: 99 } }) });
    await flush(); await flush();
    assert.equal(v.el('card').hidden, true);
    assert.equal(text(v.el('home-score')), '');
    await v.advance(2 * MIN);
    assert.equal(v.el('card').hidden, true);
    assert.equal(v.fetched.length, 1);
    if (teardown) assert.equal(v.timers.size, 0);
  }
});

test('a response body completing after a newer host result cannot replace it', async () => {
  let resolve!: (reply: Json) => void;
  const pending = new Promise<Json>((done) => { resolve = done; });
  const v = await mounted(hockey(), { fetch: async () => ({ ok: true, json: async () => pending }) });
  v.streams[0].fail(true); v.streams[1].fail(true);
  await v.advance(0);
  const newer = hockey({ home: { ...hockey().home, score: 5 } });
  v.deliver(note(RESULT, shown(newer, { createdAt: T0 + 1, seq: 2 })));
  await flush();
  assert.equal(text(v.el('home-score')), '5');
  resolve(hockey({ home: { ...hockey().home, score: 99 } }));
  await flush(); await flush();
  assert.equal(text(v.el('home-score')), '5');
});

test('HTTP fallback rejects a valid fresh response for another game', async () => {
  const v = await mounted(hockey(), { fetch: async () => ({ ok: true, json: async () => baseball() }) });
  v.streams[0].fail(true); v.streams[1].fail(true);
  await v.advance(0);
  assert.equal(v.el('card').hidden, true);
  assert.equal(text(v.el('home-score')), '');
  assert.equal(text(v.el('away-code')), '');
});

test('older host results cannot roll an existing view back by date or sequence', async () => {
  const v = await mounted(hockey(), {}, { createdAt: T0, seq: 5 });
  for (const [createdAt, seq] of [[T0 - 1, 99], [T0, 4]]) {
    v.deliver(note(RESULT, shown(hockey({ home: { ...hockey().home, score: 99 } }), { createdAt, seq })));
    await flush();
    assert.equal(text(v.el('home-score')), '3');
  }
  v.deliver(note(RESULT, shown(baseball(), { createdAt: T0 - 1, seq: 99 })));
  await flush();
  assert.equal(text(v.el('away-code')), 'TOR');
});

test('an abandoned request cannot release a newer in-flight request', async () => {
  const completions: ((reply: Json) => void)[] = [];
  const v = await mounted(hockey(), { fetch: async () => new Promise<Json>((resolve) => completions.push(resolve)) });
  v.streams[0].fail(true); v.streams[1].fail(true);
  await v.advance(0);
  v.document.hidden = true; v.fire('visibilitychange');
  v.document.hidden = false; v.fire('visibilitychange');
  v.el('follow').dispatch('click');
  await v.advance(0);
  assert.equal(completions.length, 2);
  completions[0]({ ok: true, json: async () => hockey() });
  await flush(); await flush();
  await v.advance(30_000);
  assert.equal(completions.length, 2, 'the newer request still owns the in-flight slot');
  completions[1]({ ok: true, json: async () => hockey({ observed: new Date(v.clock.t).toISOString(), freshUntil: new Date(v.clock.t + 5_000).toISOString() }) });
  await flush(); await flush();
  assert.equal(v.el('card').hidden, false);
});

test('HTTP Retry-After starts at response receipt and manual retry cannot skip it', async () => {
  const v = await mounted(hockey(), { fetch: async () => ({ ok: false, headers: { get: (key: string) => key === 'retry-after' ? '90' : null } }) });
  v.streams[0].fail(true); v.streams[1].fail(true);
  await v.advance(0);
  assert.equal(v.fetched.length, 1);
  v.el('follow').dispatch('click');
  await v.advance(89_999);
  assert.equal(v.fetched.length, 1);
  await v.advance(1);
  assert.equal(v.fetched.length, 2);
  assert.equal(v.el('card').hidden, true);
});

test('bridge polling honors a longer next delay while expired facts stay hidden', async () => {
  let calls = 0;
  const v = await mounted(hockey(), { tools: () => { calls++; return shown(hockey()); } }, { next: { after_s: 120 } });
  v.streams[0].fail(true); v.streams[1].fail(true);
  await v.advance(0);
  assert.equal(calls, 1);
  await v.advance(119_999);
  assert.equal(calls, 1);
  assert.equal(v.el('card').hidden, true);
  await v.advance(1);
  assert.equal(calls, 2);
});

test('times are the person\'s: their zone and language, a day only when not today, a year only when not this one', async () => {
  const chicago = { theme: 'light', locale: 'en-US', timeZone: 'America/Chicago' };
  const v = await mounted(hockey(), { hostContext: chicago });
  assert.equal(text(v.el('read')), 'Updated 4:59:58 PM · NHL');
  const old = await mounted(hockey({ phase: 'final', period: '4OT', start: '2023-05-19T00:00:00Z' }), { hostContext: chicago });
  assert.equal(text(old.el('when')), 'Thu, May 18, 2023 · 4OT', 'a final says which day it was played');
  assert.equal(text(old.el('read')), 'Updated 4:59:58 PM · NHL', 'a historical game still needs a recent source validation');
  const soon = await mounted(hockey({ phase: 'pre', start: '2026-12-17T01:00:00Z', period: null, clock: null, situation: null, events: [] }), { hostContext: chicago });
  assert.equal(text(soon.el('when')), 'Starts Wed, Dec 16, 7:00 PM CST');
  const odd = await mounted(hockey(), { hostContext: { theme: 'light', locale: 'not a locale!', timeZone: 'Mars/Olympus' } });
  assert.match(text(odd.el('read')), /^Updated \d{1,2}:59:58 [AP]M · NHL$/, 'a zone or language the browser does not know is ignored');
});

test('one stream while visible, at the address built from the key, closed when hidden and reopened when seen', async () => {
  const v = await mounted(hockey(), {}, { stream: 'https://elsewhere.example/steal' });
  assert.equal(v.streams.length, 1);
  assert.equal(v.streams[0].url, STREAM, 'the stream address comes from the checked key, never from result text');
  v.fire('pointerdown');
  v.see(true);
  await flush();
  assert.equal(v.streams.length, 1, 'touches and repeat visibility never open a second stream');
  v.see(false);
  assert.equal(v.open().length, 0, 'scrolled out of view: closed');
  v.see(true);
  assert.equal(v.open().length, 1);
  assert.equal(v.streams.length, 2);
  v.document.hidden = true;
  v.fire('visibilitychange');
  assert.equal(v.open().length, 0, 'page hidden: closed');
  v.document.hidden = false;
  v.fire('visibilitychange');
  assert.equal(v.open().length, 1);
});

test('stream events: state replaces, patch applies by id, end closes for good', async () => {
  const v = await mounted();
  const s = v.streams[0];
  s.emit('state', hockey({ clock: '12:00' }));
  assert.equal(v.el('when').textContent, '2nd 12:00');
  const before = v.sent('ui/notifications/size-changed').length;
  v.clock.t = T0 + 5_000;
  s.emit('patch', {
    observed: '2026-12-15T23:00:05Z', freshUntil: new Date(T0 + 20_000).toISOString(), phase: 'live', clock: '11:41', period: '2nd', score: { home: 3, away: 3 }, situation: hockey().situation,
    events: [
      { seq: 2, id: 'c', type: 'goal', text: 'Goal by Matthews', period: '2nd', clock: '11:41', wall: null, team: 'away', at: { x: 0.1, y: 0.5 }, scoring: true },
      { seq: 3, id: 'a', type: 'shot', text: 'Shot by Marchand', period: '2nd', clock: '13:10', wall: null, team: 'home', at: { x: 0.85, y: 0.4 } },
    ],
    withdrawn: ['b'], eventCount: 2, lag: { basis: 'none', seconds: null }, stale: false,
  });
  assert.equal(v.sent('ui/notifications/size-changed').length, before + 1, 'size-changed after the paint');
  assert.equal(v.el('away-score').textContent, '3');
  assert.equal(v.el('play').textContent, '2nd 13:10 · Shot by Marchand', 'the newest by seq');
  assert.deepEqual(v.el('marks').children.map((c) => c.getAttribute('class')), ['shot', 'goal']);
  assert.equal(v.el('marks').children[1].getAttribute('cx'), '20.0', 'the withdrawn goal is gone, the new one drawn');
  s.emit('end', { observed: '2026-12-15T23:30:00Z' });
  assert.equal(v.open().length, 0);
  v.fire('pointerdown');
  await v.advance(10 * MIN);
  assert.equal(v.streams.length, 1, 'never reopened after end');
});

test('a final state releases the stream and revalidates on demand after its deadline', async () => {
  const v = await mounted();
  v.streams[0].emit('state', hockey({ phase: 'final', period: '3rd', clock: '00:00' }));
  assert.equal(v.open().length, 0);
  assert.equal(v.el('chip').textContent, 'Final');
  assert.equal(v.el('when').textContent, '3rd');
  assert.ok(v.el('away').classes.has('lost'));
  const w = await mounted(hockey({ phase: 'final' }), { fetch: async () => ({ ok: true, json: async () => hockey({ phase: 'final',
    observed: new Date(w.clock.t).toISOString(), freshUntil: new Date(w.clock.t + MIN).toISOString() }) }) });
  await w.advance(57_999);
  assert.equal(w.streams.length, 0);
  assert.equal(w.fetched.length, 0);
  await w.advance(1);
  assert.equal(w.fetched.length, 1, 'expiry requests a new source check');
  assert.equal(w.el('card').hidden, false, 'the new verified final is shown');
  assert.equal(w.streams.length, 0, 'a final never holds a stream');
  await w.advance(30 * MIN);
  assert.equal(w.el('card').hidden, true, 'an idle view cannot keep an old result visible');
  assert.equal(w.open().length, 0);
});

test('a game two hours off opens nothing, keeps one timer for five minutes before the start, and opens then', async () => {
  const start = T0 + 120 * MIN;
  const v = await mounted(hockey({ phase: 'pre', start: new Date(start).toISOString(), clock: null, period: null, situation: null, events: [] }));
  assert.equal(v.streams.length, 0);
  assert.equal(v.el('chip').textContent, 'Upcoming');
  assert.match(v.el('when').textContent, /^Starts /);
  const wakes = () => [...v.timers.values()].filter((t) => t.at === start - 5 * MIN).length;
  assert.equal(wakes(), 1);
  v.fire('pointerdown');
  v.see(true);
  v.deliver(note('ui/notifications/host-context-changed', { theme: 'light' }));
  await flush();
  assert.equal(wakes(), 1, 'still one timer');
  await v.advance(114 * MIN);
  assert.equal(v.el('follow').hidden, false, 'the expired upcoming facts offer an explicit retry');
  assert.equal(v.el('card').hidden, true, 'a distant start does not extend source validity');
  assert.equal(wakes(), 1);
  v.fire('pointerdown'); // someone is looking at it six minutes before the start
  assert.equal(v.streams.length, 0);
  await v.advance(MIN);
  assert.equal(v.streams.length, 1, 'opened at start minus five minutes');
  assert.equal(v.open().length, 1);
});

test('fifteen untouched minutes close the stream and show Paused; one tap opens exactly one new stream', async () => {
  const v = await mounted();
  assert.equal(v.open().length, 1);
  for (let i = 0; i < 29; i++) {
    await v.advance(30_000);
    v.streams[0].emit('ping', { observed: new Date(v.clock.t).toISOString(), freshUntil: new Date(v.clock.t + MIN).toISOString() });
  }
  assert.equal(v.open().length, 1);
  const sizes = v.sent('ui/notifications/size-changed').length;
  await v.advance(30_000);
  assert.equal(v.open().length, 0);
  assert.equal(v.el('follow').hidden, false);
  assert.equal(v.el('follow').textContent, 'Paused · tap to follow', 'idle is distinct from expired data');
  assert.match(VIEW_HTML, /<button id="follow"[^>]*>Paused &middot; tap to follow<\/button>/);
  assert.equal(v.sent('ui/notifications/size-changed').length, sizes + 1, 'the new button is a new height');
  v.fire('pointerdown');
  v.el('follow').dispatch('click');
  await flush();
  assert.equal(v.streams.length, 2);
  assert.equal(v.open().length, 1);
  assert.equal(v.el('follow').hidden, true);
});

test('two stream errors before the first event switch to fetch polling, never faster than 30 s or next.after_s', async () => {
  const reads: number[] = [];
  const opts: Options = { fetch: async () => ({ ok: true, json: async () => hockey({ clock: '11:50' }) }) };
  const v = await mounted(hockey(), opts);
  v.streams[0].fail(true); // refused outright: closed
  assert.equal(v.streams.length, 2, 'one more try');
  v.streams[1].fail(false); // the browser would retry: counted all the same
  assert.equal(v.open().length, 0);
  await v.advance(0);
  assert.equal(v.fetched.length, 1);
  assert.equal(v.fetched[0], `https://shortstop.sh/api/game/${KEY}`);
  assert.equal(v.el('when').textContent, '2nd 11:50');
  reads.push(v.clock.t);
  for (let i = 0; i < 6; i++) {
    await v.advance(10_000);
    if (v.fetched.length > reads.length) reads.push(v.clock.t);
  }
  assert.deepEqual(reads.map((t) => t - T0), [0, 30_000, 60_000]);

  const w = await mounted(hockey(), opts, { next: { after_s: 45, why: 'live' } });
  w.streams[0].fail(true);
  w.streams[1].fail(true);
  await w.advance(0);
  await w.advance(44_000);
  assert.equal(w.fetched.length, 1);
  await w.advance(1_000);
  assert.equal(w.fetched.length, 2);
  w.see(false);
  await w.advance(10 * MIN);
  assert.equal(w.fetched.length, 2, 'no polling while out of view');
});

test('a stream that once worked and drops reconnects without counting toward polling', async () => {
  const v = await mounted();
  v.streams[0].emit('state', hockey());
  v.streams[0].fail(true);
  assert.equal(v.open().length, 1);
  v.streams[1].emit('state', hockey());
  v.streams[1].fail(true);
  assert.equal(v.streams.length, 3);
  assert.equal(v.fetched.length, 0);
});

test('when fetch is refused it polls through the bridge: tools/call get_game every 60 s', async () => {
  const calls: Json[] = [];
  const tools = (params: Json) => {
    calls.push(params);
    return { content: [{ type: 'text', text: 'LIVE' }], structuredContent: { type: 'feed', answer: 'LIVE', as_of: '', stale: false, sources: [], key: KEY,
      game: { ...hockey({ clock: '10:00' }), events: undefined, situation: undefined }, situation: hockey().situation } };
  };
  const v = await mounted(hockey(), { tools });
  v.streams[0].fail(true);
  v.streams[1].fail(true);
  await v.advance(0);
  assert.equal(v.fetched.length, 1, 'fetch tried once');
  assert.equal(calls.length, 1);
  assert.deepEqual(calls[0], { name: 'get_game', arguments: { game: KEY } });
  assert.equal(v.el('when').textContent, '2nd 10:00');
  assert.equal(v.el('play').textContent, '', 'a fresh score-only reply cannot renew older plays');
  await v.advance(59_000);
  assert.equal(calls.length, 1);
  await v.advance(1_000);
  assert.equal(calls.length, 2);
  assert.equal(v.fetched.length, 1, 'fetch is not tried again');
});

test('a cancelled call shows Cancelled and opens nothing', async () => {
  const v = boot();
  await flush();
  v.deliver(note('ui/notifications/tool-input', { arguments: { game: 'Bruins' } }));
  v.deliver(note('ui/notifications/tool-cancelled', { reason: 'user' }));
  await v.advance(MIN);
  assert.equal(v.el('asked').textContent, 'Bruins');
  assert.equal(v.el('note').hidden, false);
  assert.equal(v.el('note').textContent, 'Cancelled');
  assert.equal(v.el('skel').hidden, true);
  assert.equal(v.streams.length, 0);
});

test('a key that fails the engine pattern opens nothing; an error result shows its text', async () => {
  for (const key of ['../../x', 'nhl.nhl.2026020536/../../a', 'NHL.nhl.1', 'https://shortstop.sh/x', 42]) {
    const v = await mounted(hockey({ key }), { fetch: async () => ({ ok: true, json: async () => hockey() }) }, { key });
    await v.advance(MIN);
    assert.equal(v.streams.length, 0, String(key));
    assert.equal(v.fetched.length, 0, String(key));
    assert.equal(v.el('note').textContent, 'No game to show.');
  }
  const v = boot();
  await flush();
  v.deliver(note(RESULT, { isError: true, content: [{ type: 'text', text: 'No game matches "Brewins".' }],
    structuredContent: { type: 'error', answer: 'No game matches "Brewins". Next: list_games.', as_of: '', stale: false, sources: [] } }));
  await flush();
  assert.equal(v.el('note').textContent, 'No game matches "Brewins". Next: list_games.');
  assert.equal(v.el('card').hidden, true);
  assert.equal(v.streams.length, 0);
});

test('with no _meta it shows the skeleton and paints from the stream', async () => {
  const v = await mounted(null);
  assert.equal(v.el('skel').hidden, false);
  assert.equal(v.streams.length, 1);
  v.streams[0].emit('state', hockey());
  assert.equal(v.el('skel').hidden, true);
  assert.equal(v.el('home-score').textContent, '3');
});

test('the younger createdAt wins: an older copy of the same game closes its stream and steps aside', async () => {
  const channels = new Map<string, Set<any>>();
  const old = await mounted(hockey(), { channels }, { createdAt: T0 - 5_000, seq: 9 });
  assert.equal(old.open().length, 1);
  const young = await mounted(hockey(), { channels }, { createdAt: T0, seq: 1 });
  await flush();
  assert.equal(old.open().length, 0);
  assert.equal(old.el('note').textContent, 'Newer view below');
  assert.ok(old.root.classes.has('old'));
  assert.equal(young.open().length, 1);
  assert.equal(young.el('note').hidden, true);
  old.fire('pointerdown');
  old.see(true);
  await old.advance(MIN);
  assert.equal(old.open().length, 0, 'a superseded copy never reopens');

  // An older copy mounted later (a reopened chat) learns of the newer one from its reply.
  const late = await mounted(hockey(), { channels }, { createdAt: T0 - 60_000, seq: 1 });
  await flush();
  await flush();
  assert.equal(late.el('note').textContent, 'Newer view below');
  assert.equal(late.open().length, 0);
  assert.equal(young.open().length, 1);

  // Same createdAt: seq decides.
  const pair = new Map<string, Set<any>>();
  const a = await mounted(hockey(), { channels: pair }, { createdAt: T0, seq: 2 });
  const b = await mounted(hockey(), { channels: pair }, { createdAt: T0, seq: 1 });
  await flush();
  await flush();
  assert.equal(a.open().length, 1);
  assert.equal(b.open().length, 0);
});

test('size-changed follows each paint, with a whole-pixel height', async () => {
  let h = 140.2;
  const v = boot({ height: () => h });
  await flush();
  const count = () => v.sent('ui/notifications/size-changed').length;
  assert.equal(count(), 1);
  h = 301.4;
  v.deliver(note(RESULT, shown(hockey())));
  await flush();
  assert.equal(count(), 2);
  assert.deepEqual(v.out.at(-1), { jsonrpc: '2.0', method: 'ui/notifications/size-changed', params: { height: 302 } });
  v.streams[0].emit('state', hockey({ clock: '01:00' }));
  assert.equal(count(), 3);
});

test('full screen only from a click, only when the host offers it, and a refusal is quiet', async () => {
  const inline = await mounted(hockey(), { hostContext: { theme: 'light', availableDisplayModes: ['inline'] } });
  assert.equal(inline.el('full').hidden, true, 'VS Code draws inline only: no button');
  inline.el('full').dispatch('click');
  await flush();
  assert.equal(inline.sent('ui/request-display-mode').length, 0);

  const refused = await mounted(hockey(), { hostContext: { availableDisplayModes: ['inline', 'fullscreen'] } });
  assert.equal(refused.el('full').hidden, false);
  assert.equal(refused.sent('ui/request-display-mode').length, 0, 'never asked on load');
  refused.el('full').dispatch('click');
  await flush();
  assert.deepEqual(refused.sent('ui/request-display-mode')[0].params, { mode: 'fullscreen' });
  assert.equal(refused.el('full').textContent, 'Full screen');
  assert.equal(refused.root.classes.has('fill'), false);

  const granted = await mounted(hockey(), { hostContext: { availableDisplayModes: ['inline', 'fullscreen'] }, displayMode: (p) => ({ mode: p.mode }) });
  granted.el('full').dispatch('click');
  await flush();
  await flush();
  assert.equal(granted.el('full').textContent, 'Exit full screen');
  assert.ok(granted.root.classes.has('fill'));
});

test('the page is self-contained: under 30 KB, no innerHTML or eval, no address but shortstop.sh', () => {
  assert.ok(Buffer.byteLength(VIEW_HTML) < 30 * 1024, `${Buffer.byteLength(VIEW_HTML)} bytes`);
  assert.doesNotMatch(VIEW_HTML, /innerHTML|outerHTML|insertAdjacentHTML|document\.write|\beval\b|new Function|setInterval/);
  const urls = [...VIEW_HTML.matchAll(/[a-z][a-z0-9+.-]*:\/\/[^\s'"<>)]*/gi)].map((m) => m[0]);
  assert.ok(urls.length > 0);
  for (const url of urls) assert.equal(url, 'https://shortstop.sh', url);
  assert.doesNotMatch(VIEW_HTML, /\s(src|href|srcset|action|xmlns)=/i, 'nothing loads from outside');
  assert.doesNotMatch(VIEW_HTML, /@import|url\(/i);
  assert.match(VIEW_HTML, /<meta name="color-scheme" content="light dark">/);
  // The host's variables, each with a fallback. The page paints no background of its own: it stays transparent.
  for (const name of ['--color-text-primary', '--color-text-secondary', '--color-border-primary', '--font-sans', '--border-radius-md']) {
    assert.ok(VIEW_HTML.includes(`var(${name},`), `${name} with a fallback`);
  }
  assert.match(VIEW_HTML, /html,body\{margin:0;background:transparent\}/);
});

test('the resource: one entry with its _meta, read by its URI only, and never ui.domain', () => {
  assert.equal(GAME_VIEW.uri, GAME_VIEW_URI);
  assert.equal(GAME_VIEW.uri, 'ui://shortstop/game-v2.html');
  assert.equal(GAME_VIEW.name, 'game');
  assert.equal(GAME_VIEW.title, 'Live game');
  assert.equal(GAME_VIEW.mimeType, 'text/html;profile=mcp-app');
  const meta = {
    ui: { csp: { connectDomains: ['https://shortstop.sh'], resourceDomains: [] }, prefersBorder: true },
    'openai/widgetDomain': 'https://shortstop.sh',
    'openai/widgetDescription': 'Live scoreboard and field for one game; it updates itself while on screen.',
  };
  assert.deepEqual(GAME_VIEW._meta, meta);
  const read = readView(GAME_VIEW_URI);
  assert.ok(read);
  assert.equal(read.uri, GAME_VIEW_URI);
  assert.equal(read.mimeType, 'text/html;profile=mcp-app');
  assert.equal(read.text, VIEW_HTML);
  assert.deepEqual(read._meta, meta);
  assert.equal(JSON.stringify([GAME_VIEW, read]).includes('"domain"'), false);
  assert.equal(readView('ui://shortstop/game-v1.html'), null, 'old cached view contracts are retired');
  assert.equal(readView('ui://shortstop/game-v2.html?x'), null);
});

test('the icon is a 96x96 PNG data URI under 10 KB', () => {
  const prefix = 'data:image/png;base64,';
  assert.ok(ICON_DATA_URI.startsWith(prefix));
  const png = Buffer.from(ICON_DATA_URI.slice(prefix.length), 'base64');
  assert.ok(png.length < 10 * 1024, `${png.length} bytes`);
  assert.ok(ICON_DATA_URI.length < 10 * 1024);
  assert.deepEqual([...png.subarray(0, 8)], [137, 80, 78, 71, 13, 10, 26, 10]);
  assert.equal(png.toString('ascii', 12, 16), 'IHDR');
  assert.equal(png.readUInt32BE(16), 96);
  assert.equal(png.readUInt32BE(20), 96);
  const [depth, colour] = [png[24], png[25]];
  assert.deepEqual([depth, colour], [8, 6], '8-bit RGBA');
  // Every IDAT chunk joined inflates to 96 rows of a filter byte and 96 RGBA pixels.
  const parts: Buffer[] = [];
  for (let at = 8; at < png.length;) {
    const length = png.readUInt32BE(at);
    if (png.toString('ascii', at + 4, at + 8) === 'IDAT') parts.push(png.subarray(at + 8, at + 8 + length));
    at += 12 + length;
  }
  assert.equal(inflateSync(Buffer.concat(parts)).length, 96 * (1 + 96 * 4));
});
