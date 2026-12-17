// The MCP App view (ui://shortstop/game-v2.html): one self-contained page that draws one game and keeps it live
// while on screen. It speaks the MCP Apps bridge (2026-01-26) by hand: ui/initialize, the tool's input and result,
// host context, ping and teardown. It follows the game on /api/game/{key}/stream only while that is worth a held
// Room (visible, near or in play, touched in the last 15 minutes), polls when the stream fails, and goes through the
// host's tools/call when fetch is refused. Older copies of the same game step aside for the newest. Everything a
// source wrote is set as text. The node tests and the Worker read these same bytes.

import { GAME_VIEW_URI } from './types.ts';
import type { ResourceContent, ResourceDef } from './types.ts';

const STYLE = String.raw`
:root{color-scheme:light dark;
--ink:var(--color-text-primary,#102036);--muted:var(--color-text-secondary,#46566e);--rule:var(--color-border-primary,#d0d9e6);
--accent:#164bc1;--warn:var(--color-text-warning,#805000);--line-red:#a83b57;--line-blue:#164bc1;
--tint:color-mix(in srgb,var(--ink) 7%,transparent);
--sans:var(--font-sans,ui-sans-serif,-apple-system,"Segoe UI",sans-serif);--radius:var(--border-radius-md,10px)}
:root[data-mode=dark]{color-scheme:dark;--ink:var(--color-text-primary,#f1f6ff);--muted:var(--color-text-secondary,#aab9ce);
--rule:var(--color-border-primary,#2a384d);--accent:#83b1ff;--warn:var(--color-text-warning,#efc376);--line-red:#e5a0b2;--line-blue:#83b1ff}
@media (prefers-color-scheme:dark){:root:not([data-mode]){--ink:var(--color-text-primary,#f1f6ff);--muted:var(--color-text-secondary,#aab9ce);
--rule:var(--color-border-primary,#2a384d);--accent:#83b1ff;--warn:var(--color-text-warning,#efc376);--line-red:#e5a0b2;--line-blue:#83b1ff}}
:root[data-mode=light]{color-scheme:light}
*{box-sizing:border-box}
[hidden]{display:none!important}
html,body{margin:0;background:transparent}
html{-webkit-text-size-adjust:100%;text-size-adjust:100%;-webkit-tap-highlight-color:transparent}
body{padding:calc(12px + var(--safe-top,0px)) calc(12px + var(--safe-right,0px)) calc(12px + var(--safe-bottom,0px)) calc(12px + var(--safe-left,0px));
font:15px/1.4 var(--sans);color:var(--ink);font-synthesis:none;-webkit-font-smoothing:antialiased}
html.fill body{min-height:var(--fill,100vh)}
main{max-width:720px;margin:0 auto}
p{margin:0}
html.old main{opacity:.5}
.note{font-size:13px;color:var(--muted);margin:0 0 8px}
.head{display:flex;justify-content:space-between;align-items:baseline;gap:8px;font-size:13px;color:var(--muted);font-variant-numeric:tabular-nums}
#when:not(:empty)::before{content:" \00b7  "}
.chip{font-weight:600;white-space:nowrap}
.chip.live{color:var(--accent)}
.chip.live::before{content:"";display:inline-block;width:7px;height:7px;margin-right:6px;border-radius:50%;background:currentColor;vertical-align:1px}
.teams{margin:6px 0 10px;border-top:1px solid var(--rule)}
.team{display:flex;align-items:center;gap:10px;min-height:46px;border-bottom:1px solid var(--rule)}
.bar{flex:none;width:3px;height:22px;border-radius:2px;background:var(--team,transparent)}
.code{flex:none;min-width:2.9em;font-weight:650;letter-spacing:.01em}
.name{flex:1;min-width:0;overflow:hidden;text-overflow:ellipsis;white-space:nowrap;font-size:14px;color:var(--muted)}
.score{flex:none;min-width:1.5em;text-align:right;font-size:28px;font-weight:700;line-height:1;font-variant-numeric:tabular-nums}
.team.lost .code,.team.lost .score{color:var(--muted);font-weight:500}
.rink{display:block;width:100%;max-width:460px;height:auto;margin:0 auto}
.boards{fill:var(--tint);stroke:var(--muted);stroke-width:1}
.red{stroke:var(--line-red);stroke-width:1.4;opacity:.55}
.blue{stroke:var(--line-blue);stroke-width:2;opacity:.5}
.thin{stroke:var(--line-red);stroke-width:.7;opacity:.55;fill:none}
.ring{fill:none;stroke:var(--line-blue);stroke-width:.7;opacity:.45}
.shot{fill:none;stroke:var(--ink);stroke-width:.9;opacity:.7}
.goal{fill:var(--accent);stroke:var(--ink);stroke-width:.6}
.legend{display:flex;justify-content:space-between;gap:6px;max-width:460px;margin:4px auto 0;font-size:12px;color:var(--muted)}
.key{display:inline-block;width:8px;height:8px;margin:0 4px 0 8px;border-radius:50%;vertical-align:0}
.key.shot{border:1px solid var(--ink);opacity:.7}
.key.goal{background:var(--accent)}
.info{font-size:13px;color:var(--muted);margin-top:6px}
.ball{display:flex;align-items:center;gap:14px}
.diamond{flex:none;width:104px;height:104px}
.paths{fill:var(--tint);stroke:var(--muted);stroke-width:1.2}
.base{fill:var(--tint);stroke:var(--muted);stroke-width:1.2}
.base.on{fill:var(--accent);stroke:var(--accent)}
.plate,.mound{fill:var(--muted);opacity:.6}
.count{flex:1;min-width:0;font-size:13px;color:var(--muted)}
.count p{margin:3px 0;overflow-wrap:break-word}
@media (max-width:360px){.ball{gap:10px}.diamond{width:84px;height:84px}}
.bso{display:flex;flex-wrap:wrap;gap:4px 14px;color:var(--ink);font-variant-numeric:tabular-nums}
.bso b{font-weight:650}
.outs i{display:inline-block;width:9px;height:9px;margin-left:3px;border-radius:50%;border:1.5px solid var(--muted)}
.outs i.on{background:var(--ink);border-color:var(--ink)}
.play{margin-top:10px;font-size:14px;display:-webkit-box;-webkit-box-orient:vertical;-webkit-line-clamp:2;overflow:hidden}
.foot{display:flex;flex-wrap:wrap;justify-content:space-between;align-items:center;gap:4px 8px;margin-top:8px;font-size:12px;color:var(--muted);font-variant-numeric:tabular-nums}
.acts{display:flex;gap:8px;margin-left:auto}
button{min-height:44px;padding:0 14px;border:1px solid var(--rule);border-radius:var(--radius);background:transparent;color:var(--ink);font:inherit;font-size:13px;cursor:pointer;touch-action:manipulation}
button:active{background:var(--tint)}
@media (hover:hover){button:hover{background:var(--tint)}}
button:focus-visible{outline:2px solid var(--accent);outline-offset:2px}
.follow{border-color:var(--accent);color:var(--accent);font-weight:600}
.skel i{display:block;height:46px;margin:0 0 6px;border-radius:var(--radius);background:var(--tint)}
.skel .tall{height:120px}
.asked{font-size:13px;color:var(--muted);margin:0 0 8px}
`;

const BODY = String.raw`<main>
<p id="note" class="note" hidden></p>
<div id="skel" class="skel" aria-hidden="true"><p id="asked" class="asked"></p><i></i><i></i><i class="tall"></i></div>
<section id="card" hidden>
<div class="head"><span><span id="league"></span><span id="when"></span></span><span id="chip" class="chip"></span></div>
<div class="teams" aria-live="polite" aria-atomic="true">
<div id="away" class="team"><span id="away-bar" class="bar"></span><span id="away-code" class="code"></span><span id="away-name" class="name"></span><span id="away-score" class="score"></span></div>
<div id="home" class="team"><span id="home-bar" class="bar"></span><span id="home-code" class="code"></span><span id="home-name" class="name"></span><span id="home-score" class="score"></span></div>
</div>
<div id="hockey" hidden>
<svg id="rink" class="rink" viewBox="0 0 200 85" role="img" aria-label="Rink">
<rect class="boards" x="0.5" y="0.5" width="199" height="84" rx="28"/>
<path class="thin" d="M11 6.8V78.2M189 6.8V78.2M11 36.5A6 6 0 0 1 11 48.5M189 36.5A6 6 0 0 0 189 48.5"/>
<path class="blue" d="M75 1V84M125 1V84"/>
<path class="red" d="M100 1V84"/><circle class="ring" cx="100" cy="42.5" r="15"/>
<g id="marks"></g>
</svg>
<div class="legend"><span>&larr; <b id="end-away"></b> attacks</span><span><i class="key goal"></i>Goal<i class="key shot"></i>Shot</span><span><b id="end-home"></b> attacks &rarr;</span></div>
<p id="hockey-info" class="info"></p>
</div>
<div id="ball" class="ball" hidden>
<svg id="diamond" class="diamond" viewBox="0 0 100 100" role="img" aria-label="Bases">
<path class="paths" d="M50 84L84 50 50 16 16 50Z"/>
<polygon id="b1" class="base" points="84,43 91,50 84,57 77,50"/><polygon id="b2" class="base" points="50,9 57,16 50,23 43,16"/><polygon id="b3" class="base" points="16,43 23,50 16,57 9,50"/>
<path class="plate" d="M45 80h10v4l-5 5-5-5z"/><circle class="mound" cx="50" cy="51" r="4"/>
</svg>
<div class="count">
<p class="bso"><span>Balls <b id="balls"></b></span><span>Strikes <b id="strikes"></b></span><span>Outs <span id="outs" class="outs" role="img" aria-label="No outs"><i id="o1"></i><i id="o2"></i><i id="o3"></i></span></span></p>
<p id="batter"></p><p id="pitcher"></p><p id="pitch"></p>
</div>
</div>
<p id="play" class="play" hidden></p>
</section>
<div class="foot"><span id="read"></span><span class="acts"><button id="follow" class="follow" type="button" hidden>Paused &middot; tap to follow</button><button id="full" type="button" hidden>Full screen</button></span></div>
</main>`;

// A classic script inside one function: no module loading, nothing on the global scope, and none of the page's names
// can shadow a window property. No template literals here, so the TypeScript template above stays plain text.
const SCRIPT = String.raw`(() => {
'use strict';
const API = 'https://shortstop.sh';
const KEY = /^[a-z0-9-]{1,20}\.[a-z0-9-]{1,20}\.[A-Za-z0-9_-]{1,40}$/;
const VIEW = 'shortstop/view';
const MIN = 60000, LEAD = 5 * MIN, IDLE = 15 * MIN, POLL = 30000, BRIDGE = MIN, ASK_MS = 30000, KEEP = 80;
const UNAVAILABLE = 'Current game data is unavailable. Expired facts are withheld.';
const root = document.documentElement;
const $ = (id) => document.getElementById(id);
const now = () => Date.now();
const me = Array.from(crypto.getRandomValues(new Uint8Array(8)), (b) => b.toString(16).padStart(2, '0')).join('');

// JSON-RPC host bridge.
let rid = 0;
const waits = new Map();
const send = (m) => window.parent.postMessage(Object.assign({ jsonrpc: '2.0' }, m), '*');
const notify = (method, params) => send({ method: method, params: params || {} });
function request(method, params, limit) {
  return new Promise((ok, no) => {
    const id = ++rid;
    const held = { ok: ok, no: no, timer: 0 }; waits.set(id, held);
    send({ id: id, method: method, params: params });
    if (limit) held.timer = setTimeout(() => { if (waits.delete(id)) no(new Error('no answer')); }, limit);
  });
}

// Held state.
let key = null, created = 0, order = 0, afterS = 0, retryAt = 0, held = null, message = '';
let epoch = 0, pollAbort = null;
let es = null, heard = false, errs = 0, mode = 'stream', inflight = false, streamOnNear = false;
let pollTimer = 0, lastPoll = -Infinity, wakeTimer = 0, idleTimer = 0, freshTimer = 0, pollDeadline = 0;
let touched = now(), seen = true, gone = false, cancelled = false, superseded = false, ended = false, started = false;
let modes = [], display = 'inline', locale, zone, channel = null;

// Check and bound outside text.
const str = (v, max) => typeof v === 'string' ? v.replace(/[\p{Cc}\p{Cf}]/gu, ' ').replace(/\s+/g, ' ').trim().slice(0, max) : '';
const num = (v) => typeof v === 'number' && Number.isFinite(v) ? v : null;
const obj = (v) => v && typeof v === 'object' ? v : null;
function isoTime(value) {
  if (typeof value !== 'string' || !/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d{3})?Z$/.test(value)) return NaN;
  const t = Date.parse(value), canonical = value.length === 20 ? value.slice(0, -1) + '.000Z' : value;
  return Number.isSafeInteger(t) && new Date(t).toISOString() === canonical ? t : NaN;
}
function fresh(g) {
  if (!obj(g) || Array.isArray(g) || (g.stale !== undefined && g.stale !== false)) return false;
  const read = isoTime(g.observed), until = isoTime(g.freshUntil), at = now();
  return Number.isSafeInteger(at) && Number.isFinite(read) && read <= at && until > at && until > read && until <= read + MIN;
}
function put(id, v) { const el = $(id), t = String(v); if (el.textContent !== t) el.textContent = t; }
function show(id, on) { $(id).hidden = !on; }
// Host locale/zone; name the date when it is not today.
function fmt(t, o, l) {
  try { return new Intl.DateTimeFormat(l || locale, Object.assign({ timeZone: zone }, o)).format(new Date(t)); }
  catch (e) { return new Date(t).toISOString().slice(0, 16).replace('T', ' ') + ' UTC'; }
}
function day(t) {
  const ymd = (v) => fmt(v, { year: 'numeric', month: '2-digit', day: '2-digit' }, 'en-US'), a = ymd(t), b = ymd(now());
  const year = (v) => (/\d{4}/.exec(v) || [''])[0];
  return a === b ? '' : fmt(t, { weekday: 'short', month: 'short', day: 'numeric', year: year(a) !== year(b) ? 'numeric' : undefined });
}
const valid = (l, z) => { try { new Intl.DateTimeFormat(l, { timeZone: z }); return true; } catch (e) { return false; } };
function stamp(iso) {
  const t = Date.parse(iso);
  return Number.isFinite(t) ? [day(t), fmt(t, { hour: 'numeric', minute: '2-digit', second: '2-digit' })].filter(Boolean).join(', ') : '';
}
function local(iso) {
  const t = Date.parse(iso);
  return Number.isFinite(t) ? [day(t), fmt(t, { hour: 'numeric', minute: '2-digit', timeZoneName: 'short' })].filter(Boolean).join(', ') : '';
}
const code = (t) => str(t.code, 6) || '?';
const done = (g) => g.phase === 'final' || g.phase === 'postponed';
const far = (g) => g.phase !== 'live' && g.phase !== 'break' && Date.parse(g.start) - now() > LEAD;
const game = (v) => { const g = obj(v); return g && obj(g.home) && obj(g.away) ? g : null; };

// Drawing.
function side(id, t, lost) {
  put(id + '-code', code(t));
  put(id + '-name', str(t.name, 40));
  const s = num(t.score);
  put(id + '-score', s === null ? '–' : String(s));
  $(id).classList.toggle('lost', lost);
  $(id + '-bar').style.setProperty('--team', typeof t.color === 'string' && /^#[0-9a-f]{6}$/i.test(t.color) ? t.color : 'transparent');
}
function newest(list, skip) {
  let last = null;
  if (Array.isArray(list)) for (const e of list) if (obj(e) && e.type !== skip && str(e.text, 1) && (!last || e.seq > last.seq)) last = e;
  return last;
}
function rink(g, s, away, home) {
  const marks = $('marks'), ns = marks.namespaceURI, shots = [], goals = [];
  const list = (Array.isArray(g.events) ? g.events : []).filter((e) => obj(e) && obj(e.at) && (e.type === 'shot' || e.type === 'goal')).slice(-30);
  for (const e of list) {
    const x = num(e.at.x), y = num(e.at.y);
    if (x === null || y === null) continue;
    const c = document.createElementNS(ns, 'circle');
    c.setAttribute('cx', (Math.min(1, Math.max(0, x)) * 200).toFixed(1));
    c.setAttribute('cy', (Math.min(1, Math.max(0, y)) * 85).toFixed(1));
    c.setAttribute('r', e.type === 'goal' ? '3.6' : '2.4');
    c.setAttribute('class', e.type);
    (e.type === 'goal' ? goals : shots).push(c);
  }
  marks.replaceChildren.apply(marks, shots.concat(goals));
  put('end-away', code(away));
  put('end-home', code(home));
  $('rink').setAttribute('aria-label', 'Rink with the newest ' + shots.length + ' shots and ' + goals.length + ' goals. ' + code(away) + ' attacks the left end, ' + code(home) + ' the right.');
  const bits = [], sh = obj(s.shots) || {};
  if (num(sh.away) !== null && num(sh.home) !== null) bits.push('Shots ' + code(away) + ' ' + sh.away + ' · ' + code(home) + ' ' + sh.home);
  const m = /^(\d)v(\d)$/.exec(typeof s.strength === 'string' ? s.strength : '');
  if (m && m[1] !== m[2]) bits.push('Skaters ' + code(away) + ' ' + m[2] + ', ' + code(home) + ' ' + m[1]);
  else if (m && m[1] !== '5') bits.push(m[1] + 'v' + m[2]);
  if (s.powerPlay === 'home' || s.powerPlay === 'away') bits.push(code(s.powerPlay === 'home' ? home : away) + ' power play');
  if (s.emptyNet === 'home' || s.emptyNet === 'away') bits.push(code(s.emptyNet === 'home' ? home : away) + ' net empty');
  put('hockey-info', bits.join(' · '));
  show('hockey-info', bits.length > 0);
}
function diamond(s) {
  const b = obj(s.bases) || {}, on = [];
  for (const [id, name] of [['b1', 'first'], ['b2', 'second'], ['b3', 'third']]) {
    $(id).classList.toggle('on', b[name] === true);
    if (b[name] === true) on.push(name);
  }
  $('diamond').setAttribute('aria-label', on.length ? 'Runners on ' + on.join(' and ') : 'Bases empty');
  const balls = num(s.balls), strikes = num(s.strikes), outs = Math.min(3, Math.max(0, num(s.outs) || 0));
  put('balls', balls === null ? '–' : balls);
  put('strikes', strikes === null ? '–' : strikes);
  for (let i = 1; i <= 3; i++) $('o' + i).classList.toggle('on', i <= outs);
  $('outs').setAttribute('aria-label', outs === 1 ? '1 out' : outs + ' outs');
  const batter = str(s.batter, 40), pitcher = str(s.pitcher, 40), p = obj(s.lastPitch);
  put('batter', batter ? 'At bat: ' + batter : '');
  put('pitcher', pitcher ? 'Pitching: ' + pitcher : '');
  const pitch = p ? [str(p.type, 30), num(p.mph) !== null ? Math.round(p.mph) + ' mph' : '', str(p.call, 40)].filter(Boolean).join(', ') : '';
  put('pitch', pitch ? 'Last pitch: ' + pitch : '');
  show('batter', !!batter); show('pitcher', !!pitcher); show('pitch', !!pitch);
}
function draw(g) {
  const away = g.away, home = g.home, phase = String(g.phase), period = str(g.period, 12), clock = str(g.clock, 8);
  put('league', str(g.league, 40));
  let when = '';
  if (phase === 'live') when = [period, clock].filter(Boolean).join(' ');
  else if (phase === 'break') when = period;
  else if (phase === 'pre') when = 'Starts ' + local(g.start);
  else if (phase === 'final' || phase === 'postponed') {
    const t = Date.parse(g.start);
    when = [Number.isFinite(t) ? day(t) : '', period !== 'Final' ? period : ''].filter(Boolean).join(' · ');
  }
  put('when', when);
  put('chip', { live: 'Live', break: g.sport === 'ice-hockey' ? 'Intermission' : 'Break', pre: 'Upcoming', final: 'Final', postponed: 'Postponed' }[phase] || '');
  $('chip').classList.toggle('live', phase === 'live');
  const as = num(away.score), hs = num(home.score), decided = phase === 'final' && as !== null && hs !== null;
  side('away', away, decided && as < hs);
  side('home', home, decided && hs < as);
  const s = obj(g.situation);
  show('hockey', !!s && s.kind === 'ice-hockey');
  show('ball', !!s && s.kind === 'baseball');
  if (s && s.kind === 'ice-hockey') rink(g, s, away, home);
  if (s && s.kind === 'baseball') diamond(s);
  // Pitch text already has its own line.
  const last = newest(g.events, g.sport === 'baseball' ? 'pitch' : ''), at = last ? [str(last.period, 12), str(last.clock, 8)].filter(Boolean).join(' ') : '';
  put('play', last ? (at ? at + ' · ' : '') + str(last.text, 240) : '');
  show('play', !!last);
  const lag = obj(g.lag) && g.lag.basis === 'event-wall' ? num(g.lag.seconds) : null;
  put('read', ['Updated ' + stamp(g.observed), str(obj(g.source) ? g.source.name : '', 40), lag !== null ? Math.round(lag) + ' s behind play' : ''].filter(Boolean).join(' · '));
}
function chrome() {
  const expired = !!held && !fresh(held);
  const paused = !!key && !gone && !cancelled && !superseded && (expired || (!ended && !(held && (done(held) || far(held))) && now() - touched >= IDLE));
  show('follow', paused);
  put('follow', expired ? 'Retry current data' : 'Paused · tap to follow');
  show('full', modes.indexOf('fullscreen') >= 0 && !!held && fresh(held) && !cancelled);
  put('full', display === 'fullscreen' ? 'Exit full screen' : 'Full screen');
  root.classList.toggle('fill', display === 'fullscreen');
  root.classList.toggle('old', superseded);
}
function size() { notify('ui/notifications/size-changed', { height: Math.ceil(root.getBoundingClientRect().height) }); }
function render() {
  if (!started) return;
  clearTimeout(freshTimer); freshTimer = 0;
  const current = !gone && !!held && fresh(held);
  show('card', current && !cancelled);
  show('skel', !held && !cancelled && !message);
  const warning = held && !current ? UNAVAILABLE : message;
  put('note', cancelled ? 'Cancelled' : superseded ? 'Newer view below' : warning);
  show('note', cancelled || superseded || !!warning);
  if (current && !cancelled) {
    draw(held);
    if (!gone && !document.hidden) freshTimer = setTimeout(() => { render(); evaluate(); }, Math.max(1, isoTime(held.freshUntil) - now()));
  } else {
    for (const id of ['away-score', 'home-score', 'away-code', 'home-code', 'away-name', 'home-name', 'play', 'read', 'when', 'chip', 'hockey-info']) put(id, '');
    $('marks').replaceChildren();
  }
  chrome();
  if (!gone) size();
}

// Stream, then HTTP polling, then host tools.
function wanted() {
  return active() && !ended && !(held && (done(held) || far(held)));
}
function active() { return !!key && !gone && !cancelled && !superseded && seen && !document.hidden && now() - touched < IDLE; }
function invalidate() {
  if (held) held = Object.assign({}, held, { stale: true });
  message = UNAVAILABLE;
  render();
}
function stop() { if (es) { const s = es; es = null; s.close(); } }
function quiet() { clearTimeout(pollTimer); clearTimeout(pollDeadline); pollTimer = pollDeadline = 0; if (pollAbort) { pollAbort.abort(); pollAbort = null; inflight = false; } }
function parse(data) { try { return obj(JSON.parse(data)); } catch (e) { return null; } }
function patch(p) {
  for (const f of ['observed', 'freshUntil', 'phase', 'clock', 'clockSeconds', 'clockRunning', 'breakSeconds', 'period', 'situation', 'eventCount', 'lag', 'stale']) held[f] = p[f];
  if ('markets' in p) held.markets = p.markets;
  const score = obj(p.score);
  if (score) { held.home = Object.assign({}, held.home, { score: score.home }); held.away = Object.assign({}, held.away, { score: score.away }); }
  const byId = new Map();
  for (const e of Array.isArray(held.events) ? held.events : []) if (obj(e)) byId.set(e.id, e);
  for (const id of Array.isArray(p.withdrawn) ? p.withdrawn : []) byId.delete(id);
  for (const e of Array.isArray(p.events) ? p.events : []) if (obj(e) && typeof e.id === 'string') byId.set(e.id, e);
  held.events = Array.from(byId.values()).sort((a, b) => a.seq - b.seq).slice(-KEEP);
}
function open() {
  while (mode === 'stream' && !es) {
    let s;
    try { s = new EventSource(API + '/api/game/' + key + '/stream'); }
    catch (e) { if (++errs >= 2) { mode = 'poll'; evaluate(); } continue; }
    es = s; heard = false;
    const mine = (f) => (e) => { if (es === s) f(e); };
    const got = () => { heard = true; errs = 0; };
    s.addEventListener('state', mine((e) => { const v = game(parse(e.data)); if (v && fresh(v) && (!v.key || v.key === key)) { got(); held = v; message = ''; render(); evaluate(); } else invalidate(); }));
    s.addEventListener('patch', mine((e) => { const v = parse(e.data); if (v && held && fresh(v) && obj(v.score) && Array.isArray(v.events)) { got(); patch(v); message = ''; render(); evaluate(); } else invalidate(); }));
    s.addEventListener('ping', mine((e) => {
      const p = parse(e.data);
      if (!p || !fresh(p)) { invalidate(); return; }
      got();
      if (held && isoTime(p.observed) > isoTime(held.observed)) {
        held = Object.assign({}, held, { observed: p.observed, freshUntil: p.freshUntil }); render();
      }
    }));
    s.addEventListener('unavailable', mine(() => { invalidate(); }));
    s.addEventListener('end', mine(() => { ended = true; stop(); render(); evaluate(); }));
    s.addEventListener('error', mine(() => {
      invalidate();
      if (!heard) errs += 1;
      if (errs >= 2) { stop(); mode = 'poll'; evaluate(); }
      else if (s.readyState === 2) { es = null; evaluate(); }
    }));
  }
}
async function poll() {
  pollTimer = 0;
  if (!wanted() && !(active() && held && !fresh(held))) return;
  if (now() < retryAt) { evaluate(); return; }
  inflight = true;
  lastPoll = now();
  const k = key, turn = epoch;
  const accepts = () => k === key && turn === epoch && active();
  const controller = new AbortController(); pollAbort = controller;
  const deadline = setTimeout(() => controller.abort(), ASK_MS); pollDeadline = deadline;
  try {
    if (mode !== 'bridge') {
      let r;
      try { r = await fetch(API + '/api/game/' + k, { signal: controller.signal, cache: 'no-store' }); }
      catch (e) { if (accepts()) { streamOnNear = mode === 'stream'; mode = 'bridge'; lastPoll = -Infinity; } return; }
      if (!accepts()) return;
      const retry = r.headers && r.headers.get('retry-after');
      const until = typeof retry === 'string' && /^\d+$/.test(retry) ? now() + Number(retry) * 1000 : Date.parse(retry || '');
      if (Number.isFinite(until) && until > now()) retryAt = Math.min(8640000000000000, Math.max(retryAt, until));
      const v = r.ok ? game(await r.json()) : null;
      if (!accepts()) return;
      if (v && fresh(v) && (!v.key || v.key === k)) { held = v; message = ''; if (!done(v) && !far(v)) ended = false; render(); }
      else invalidate();
    } else {
      const r = obj(await request('tools/call', { name: 'get_game', arguments: { game: k } }, ASK_MS));
      if (!accepts()) return;
      if (r && !r.isError) bridged(r);
      else {
        const sc = obj(r && r.structuredContent), seconds = num(sc && obj(sc.error) && sc.error.retry_after_s);
        if (seconds > 0) retryAt = Math.min(8640000000000000, Math.max(retryAt, now() + seconds * 1000));
        invalidate();
      }
    }
  } catch (e) {
    if (accepts()) invalidate();
  } finally {
    clearTimeout(deadline);
    if (pollAbort === controller) { pollAbort = null; pollDeadline = 0; inflight = false; evaluate(); }
  }
}
function bridged(r) {
  const v = game(obj(r._meta) ? r._meta[VIEW] : null);
  if (v && fresh(v) && (!v.key || v.key === key)) { held = v; message = ''; return render(); }
  const sc = obj(r.structuredContent), g = sc ? game(sc.game) : null;
  if (!g || !fresh(g) || (g.key && g.key !== key)) return invalidate();
  held = Object.assign({}, g, { events: Array.isArray(g.events) ? g.events : [],
    situation: 'situation' in sc ? sc.situation : g.situation || null, lag: sc.lag || g.lag || null });
  if (typeof sc.stale === 'boolean') held.stale = sc.stale;
  else held.stale = false;
  message = '';
  render();
}
function evaluate() {
  const want = wanted();
  if (want && streamOnNear) { mode = 'stream'; streamOnNear = false; errs = 0; }
  if (mode === 'stream') { if (want && !es) open(); else if (!want && es) stop(); }
  const needPoll = (mode !== 'stream' && want) || (active() && held && !fresh(held) && !want);
  if (!needPoll) quiet();
  else if (!pollTimer && !inflight) {
    const every = Math.max(mode === 'bridge' ? BRIDGE : POLL, afterS * 1000);
    pollTimer = setTimeout(poll, Math.min(2147483647, Math.max(0, lastPoll + every - now(), retryAt - now())));
  }
  clearTimeout(wakeTimer); wakeTimer = 0;
  if (held && key && !gone && !cancelled && !superseded && !done(held) && far(held)) wakeTimer = setTimeout(evaluate, Date.parse(held.start) - LEAD - now());
  clearTimeout(idleTimer); idleTimer = 0;
  if (key && !gone && now() - touched < IDLE) idleTimer = setTimeout(evaluate, touched + IDLE - now());
  const before = $('follow').hidden;
  chrome();
  if (started && before !== $('follow').hidden) size();
}

// Newest createdAt, seq, then instance id wins.
function announce() {
  if (typeof BroadcastChannel !== 'function') return;
  const name = 'shortstop-game-' + key;
  try {
    if (!channel || channel.name !== name) {
      if (channel) channel.close();
      channel = new BroadcastChannel(name);
      channel.onmessage = compare;
    }
    channel.postMessage({ instanceId: me, createdAt: created, seq: order });
  } catch (e) { channel = null; }
}
function compare(e) {
  const d = obj(e && e.data);
  if (!d || d.instanceId === me || superseded || gone || !channel) return;
  const c = num(d.createdAt) || 0, s = num(d.seq) || 0, id = String(d.instanceId);
  const younger = c !== created ? c > created : s !== order ? s > order : id > me;
  if (younger) { superseded = true; epoch++; stop(); quiet(); render(); evaluate(); }
  else channel.postMessage({ instanceId: me, createdAt: created, seq: order });
}

// Host notifications.
function context(c) {
  c = obj(c);
  if (!c) return;
  if (c.theme === 'light' || c.theme === 'dark') root.setAttribute('data-mode', c.theme);
  const vars = obj(obj(c.styles) && c.styles.variables);
  if (vars) for (const k of Object.keys(vars)) if (/^--[A-Za-z0-9-]{1,64}$/.test(k) && typeof vars[k] === 'string' && vars[k].length <= 300) root.style.setProperty(k, vars[k]);
  if (Array.isArray(c.availableDisplayModes)) modes = c.availableDisplayModes.filter((m) => typeof m === 'string');
  if (typeof c.displayMode === 'string') display = c.displayMode;
  if (typeof c.locale === 'string' && valid(c.locale, undefined)) locale = c.locale;
  if (typeof c.timeZone === 'string' && valid(undefined, c.timeZone)) zone = c.timeZone;
  const box = obj(c.containerDimensions);
  if (box) root.style.setProperty('--fill', num(box.height) !== null ? box.height + 'px' : '100vh');
  const inset = obj(c.safeAreaInsets);
  if (inset) for (const k of ['top', 'right', 'bottom', 'left']) if (num(inset[k]) !== null) root.style.setProperty('--safe-' + k, inset[k] + 'px');
}
function result(r) {
  r = obj(r);
  if (gone || cancelled || !r) return;
  const sc = obj(r.structuredContent) || {};
  const k = typeof sc.key === 'string' && KEY.test(sc.key) ? sc.key : null;
  const c = num(sc.createdAt) || 0, seq = num(sc.seq) || 0;
  if (!r.isError && k && (c < created || (c === created && seq < order))) return;
  epoch++; message = ''; touched = now();
  if (r.isError || !k) {
    const first = Array.isArray(r.content) && obj(r.content[0]) ? r.content[0].text : '';
    message = (r.isError && str(typeof sc.answer === 'string' ? sc.answer : first, 400)) || 'No game to show.';
    stop(); quiet(); key = null; held = null;
    render(); evaluate();
    return;
  }
  if (k !== key) { stop(); quiet(); key = k; held = null; retryAt = 0; mode = 'stream'; streamOnNear = false; errs = 0; ended = false; lastPoll = -Infinity; }
  created = c;
  order = seq;
  afterS = Math.min(2147483, Math.max(0, num(obj(sc.next) ? sc.next.after_s : null) || 0));
  const v = game(obj(r._meta) ? r._meta[VIEW] : null);
  if (v && (!v.key || v.key === k)) held = v;
  else held = null;
  announce();
  render();
  evaluate();
}
function teardown() {
  gone = true; epoch++; stop(); quiet(); render();
  clearTimeout(wakeTimer); clearTimeout(idleTimer); clearTimeout(freshTimer); wakeTimer = idleTimer = freshTimer = 0;
  for (const w of waits.values()) { clearTimeout(w.timer); w.no(new Error('closed')); } waits.clear();
  if (channel) { try { channel.close(); } catch (e) {} channel = null; }
}
window.addEventListener('message', (event) => {
  const m = obj(event.data);
  if (event.source !== window.parent || !m || m.jsonrpc !== '2.0') return;
  if (typeof m.method !== 'string') {
    const w = waits.get(m.id);
    if (w) { waits.delete(m.id); clearTimeout(w.timer); if (m.error) w.no(m.error); else w.ok(m.result); }
    return;
  }
  if (m.id !== undefined && m.id !== null) {
    if (m.method === 'ping') return send({ id: m.id, result: {} });
    if (m.method === 'ui/resource-teardown') { teardown(); return send({ id: m.id, result: {} }); }
    return send({ id: m.id, error: { code: -32601, message: 'Method not found' } });
  }
  const p = obj(m.params) || {};
  if (m.method === 'ui/notifications/tool-input' && !gone) { cancelled = false; epoch++; stop(); quiet(); key = null; held = null; message = ''; put('asked', str(obj(p.arguments) ? p.arguments.game : '', 60)); render(); }
  else if (m.method === 'ui/notifications/tool-result') result(p);
  else if (m.method === 'ui/notifications/tool-cancelled') { if (!gone) { cancelled = true; epoch++; stop(); quiet(); render(); evaluate(); } }
  else if (m.method === 'ui/notifications/host-context-changed') { context(p); render(); }
});

// Visibility and controls.
function touch() { touched = now(); evaluate(); }
for (const t of ['pointerdown', 'keydown', 'focusin']) document.addEventListener(t, touch, true);
document.addEventListener('visibilitychange', () => { if (document.hidden) epoch++; render(); evaluate(); });
$('follow').addEventListener('click', () => { touched = now(); lastPoll = -Infinity; quiet(); if (held && !fresh(held)) { ended = false; stop(); } render(); evaluate(); });
$('full').addEventListener('click', () => {
  const want = display === 'fullscreen' ? 'inline' : 'fullscreen';
  if (modes.indexOf(want) < 0) return;
  request('ui/request-display-mode', { mode: want }, ASK_MS).then((r) => {
    if (obj(r) && typeof r.mode === 'string') { display = r.mode; render(); }
  }, () => {});
});
if (typeof IntersectionObserver === 'function') {
  new IntersectionObserver((list) => {
    const last = list[list.length - 1];
    if (last) { seen = !!last.isIntersecting; if (!seen) epoch++; render(); evaluate(); }
  }).observe(root);
}

request('ui/initialize', {
  appInfo: { name: 'shortstop-game', version: '2.0.0' },
  appCapabilities: { availableDisplayModes: ['inline', 'fullscreen'] },
  protocolVersion: '2026-01-26',
}).then((r) => context(obj(r) && r.hostContext), () => {}).then(() => {
  if (gone) return;
  notify('ui/notifications/initialized');
  started = true;
  render();
});
})();`;

// Keep source readable; omit full-line comments and indentation from the published script.
const PUBLISHED_SCRIPT = SCRIPT.replace(/^ *\/\/[^\n]*\n/gm, '').replace(/^ +/gm, '').replace(/\n{2,}/g, '\n');

export const VIEW_HTML = `<!doctype html>
<html lang="en"><head><meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<meta name="color-scheme" content="light dark">
<title>Live game</title>
<style>${STYLE.replace(/\s*([{}:;,])\s*/g, '$1')}</style>
</head><body>
${BODY.replace(/>\s+</g, '><')}
<script>${PUBLISHED_SCRIPT}</script>
</body></html>
`;

const MIME = 'text/html;profile=mcp-app';

// The same _meta on the list entry and on the read content. Never ui.domain: Claude replaces a view whose ui.domain
// is not its own hash form with an error. ChatGPT reads openai/widgetDomain.
function viewMeta(): Record<string, unknown> {
  return {
    ui: { csp: { connectDomains: ['https://shortstop.sh'], resourceDomains: [] }, prefersBorder: true },
    'openai/widgetDomain': 'https://shortstop.sh',
    'openai/widgetDescription': 'Live scoreboard and field for one game; it updates itself while on screen.',
  };
}

export const GAME_VIEW: ResourceDef = {
  uri: GAME_VIEW_URI,
  name: 'game',
  title: 'Live game',
  description: 'Live scoreboard and field for one game, drawn by apps that display MCP App views. show_game links it.',
  mimeType: MIME,
  _meta: viewMeta(),
};

/** The view's HTML for resources/read, or null for any other URI. */
export function readView(uri: string): ResourceContent | null {
  return uri === GAME_VIEW_URI ? { uri: GAME_VIEW_URI, mimeType: MIME, text: VIEW_HTML, _meta: viewMeta() } : null;
}
