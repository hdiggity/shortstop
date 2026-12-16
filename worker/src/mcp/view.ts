// The MCP App view (ui://shortstop/game-v1.html): one self-contained page that draws one game and keeps it live
// while on screen. It speaks the MCP Apps bridge (2026-01-26) by hand: ui/initialize, the tool's input and result,
// host context, ping and teardown. It follows the game on /api/game/{key}/stream only while that is worth a held
// Room (visible, near or in play, touched in the last 15 minutes), polls when the stream fails, and goes through the
// host's tools/call when fetch is refused. Older copies of the same game step aside for the newest. Everything a
// source wrote is set as text. The node tests and the Worker read these same bytes.

import { GAME_VIEW_URI } from './types.ts';
import type { ResourceContent, ResourceDef } from './types.ts';

const STYLE = String.raw`
:root{color-scheme:light dark;
--ink:var(--color-text-primary,#1d1d1b);--muted:var(--color-text-secondary,#5c5b57);--rule:var(--color-border-primary,#dedcd5);
--accent:#0b5c3b;--warn:var(--color-text-warning,#8a4b00);--line-red:#c8102e;--line-blue:#1d4ed8;
--tint:color-mix(in srgb,var(--ink) 7%,transparent);
--sans:var(--font-sans,ui-sans-serif,-apple-system,"Segoe UI",sans-serif);--radius:var(--border-radius-md,6px)}
:root[data-mode=dark]{color-scheme:dark;--ink:var(--color-text-primary,#e8e6e1);--muted:var(--color-text-secondary,#a3a19b);
--rule:var(--color-border-primary,#2e2f2d);--accent:#7fd3a8;--warn:var(--color-text-warning,#f0b35a);--line-red:#ff6b6b;--line-blue:#6ea8ff}
@media (prefers-color-scheme:dark){:root:not([data-mode]){--ink:var(--color-text-primary,#e8e6e1);--muted:var(--color-text-secondary,#a3a19b);
--rule:var(--color-border-primary,#2e2f2d);--accent:#7fd3a8;--warn:var(--color-text-warning,#f0b35a);--line-red:#ff6b6b;--line-blue:#6ea8ff}}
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
.stale{font-size:13px;font-weight:600;color:var(--warn);margin:0 0 6px}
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
<p id="stale" class="stale" hidden></p>
<div class="head"><span><span id="league"></span><span id="when"></span></span><span id="chip" class="chip"></span></div>
<div class="teams" aria-live="polite" aria-atomic="true">
<div id="away" class="team"><span id="away-bar" class="bar"></span><span id="away-code" class="code"></span><span id="away-name" class="name"></span><span id="away-score" class="score"></span></div>
<div id="home" class="team"><span id="home-bar" class="bar"></span><span id="home-code" class="code"></span><span id="home-name" class="name"></span><span id="home-score" class="score"></span></div>
</div>
<div id="hockey" hidden>
<svg id="rink" class="rink" viewBox="0 0 200 85" role="img" aria-label="Rink">
<rect class="boards" x="0.5" y="0.5" width="199" height="84" rx="28"/>
<line class="thin" x1="11" y1="6.8" x2="11" y2="78.2"/><line class="thin" x1="189" y1="6.8" x2="189" y2="78.2"/>
<path class="thin" d="M11 36.5A6 6 0 0 1 11 48.5"/><path class="thin" d="M189 36.5A6 6 0 0 0 189 48.5"/>
<line class="blue" x1="75" y1="1" x2="75" y2="84"/><line class="blue" x1="125" y1="1" x2="125" y2="84"/>
<line class="red" x1="100" y1="1" x2="100" y2="84"/><circle class="ring" cx="100" cy="42.5" r="15"/>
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
const root = document.documentElement;
const $ = (id) => document.getElementById(id);
const now = () => Date.now();
const me = Array.from(crypto.getRandomValues(new Uint8Array(8)), (b) => b.toString(16).padStart(2, '0')).join('');

// ---- Bridge: JSON-RPC 2.0 with the host over postMessage ----
let rid = 0;
const waits = new Map();
const send = (m) => window.parent.postMessage(Object.assign({ jsonrpc: '2.0' }, m), '*');
const notify = (method, params) => send({ method: method, params: params || {} });
function request(method, params, limit) {
  return new Promise((ok, no) => {
    const id = ++rid;
    waits.set(id, { ok: ok, no: no });
    send({ id: id, method: method, params: params });
    if (limit) setTimeout(() => { if (waits.delete(id)) no(new Error('no answer')); }, limit);
  });
}

// ---- What the view holds ----
let key = null, created = 0, order = 0, afterS = 0, held = null, message = '';
let es = null, heard = false, errs = 0, mode = 'stream', inflight = false;
let pollTimer = 0, lastPoll = -Infinity, wakeTimer = 0, idleTimer = 0;
let touched = now(), seen = true, gone = false, cancelled = false, superseded = false, ended = false, started = false;
let modes = [], display = 'inline', locale, zone, channel = null;

// ---- Text: everything from a source or the host is checked, cut and set as text ----
const str = (v, max) => typeof v === 'string' ? v.replace(/[\p{Cc}\p{Cf}]/gu, ' ').replace(/\s+/g, ' ').trim().slice(0, max) : '';
const num = (v) => typeof v === 'number' && Number.isFinite(v) ? v : null;
const obj = (v) => v && typeof v === 'object' ? v : null;
function put(id, v) { const el = $(id), t = String(v); if (el.textContent !== t) el.textContent = t; }
function show(id, on) { $(id).hidden = !on; }
// Times in the person's zone and language, from the host; a day only when it is not today, a year only when not this one.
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

// ---- Drawing ----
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
  // The newest play; in baseball the newest pitch already has its own line, so the play is the newest that is not one.
  const last = newest(g.events, g.sport === 'baseball' ? 'pitch' : ''), at = last ? [str(last.period, 12), str(last.clock, 8)].filter(Boolean).join(' ') : '';
  put('play', last ? (at ? at + ' · ' : '') + str(last.text, 240) : '');
  show('play', !!last);
  put('stale', 'Source not answering. Old data from ' + stamp(g.observed) + '.');
  show('stale', g.stale === true);
  const lag = obj(g.lag) && g.lag.basis === 'event-wall' ? num(g.lag.seconds) : null;
  put('read', ['Updated ' + stamp(g.observed), str(obj(g.source) ? g.source.name : '', 40), lag !== null ? Math.round(lag) + ' s behind play' : ''].filter(Boolean).join(' · '));
}
function chrome() {
  const paused = !!key && !gone && !cancelled && !superseded && !ended && !(held && (done(held) || far(held))) && now() - touched >= IDLE;
  show('follow', paused);
  show('full', modes.indexOf('fullscreen') >= 0 && !!held && !cancelled);
  put('full', display === 'fullscreen' ? 'Exit full screen' : 'Full screen');
  root.classList.toggle('fill', display === 'fullscreen');
  root.classList.toggle('old', superseded);
}
function size() { notify('ui/notifications/size-changed', { height: Math.ceil(root.getBoundingClientRect().height) }); }
function render() {
  if (!started) return;
  show('card', !!held && !cancelled);
  show('skel', !held && !cancelled && !message);
  put('note', cancelled ? 'Cancelled' : superseded ? 'Newer view below' : message);
  show('note', cancelled || superseded || !!message);
  if (held && !cancelled) draw(held);
  chrome();
  size();
}

// ---- Staying live: stream while it is worth a held Room, else poll, else ask the host ----
function wanted() {
  return !!key && !gone && !cancelled && !superseded && !ended && seen && !document.hidden && now() - touched < IDLE && !(held && (done(held) || far(held)));
}
function stop() { if (es) { const s = es; es = null; s.close(); } }
function quiet() { clearTimeout(pollTimer); pollTimer = 0; }
function parse(data) { try { return obj(JSON.parse(data)); } catch (e) { return null; } }
function patch(p) {
  for (const f of ['observed', 'phase', 'clock', 'clockSeconds', 'clockRunning', 'breakSeconds', 'period', 'situation', 'eventCount', 'lag', 'stale']) held[f] = p[f];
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
    s.addEventListener('state', mine((e) => { got(); const v = game(parse(e.data)); if (v) { held = v; render(); evaluate(); } }));
    s.addEventListener('patch', mine((e) => { got(); const v = parse(e.data); if (v && held) { patch(v); render(); evaluate(); } }));
    s.addEventListener('ping', mine(got));
    s.addEventListener('end', mine(() => { ended = true; stop(); render(); evaluate(); }));
    s.addEventListener('error', mine(() => {
      if (!heard) errs += 1;
      if (errs >= 2) { stop(); mode = 'poll'; evaluate(); }
      else if (s.readyState === 2) { es = null; evaluate(); }
    }));
  }
}
async function poll() {
  pollTimer = 0;
  if (!wanted()) return;
  inflight = true;
  lastPoll = now();
  const k = key;
  try {
    if (mode === 'poll') {
      let r;
      try { r = await fetch(API + '/api/game/' + k); }
      catch (e) { mode = 'bridge'; lastPoll = -Infinity; return; }
      const v = r.ok ? game(await r.json()) : null;
      if (v && k === key) { held = v; render(); }
    } else {
      const r = obj(await request('tools/call', { name: 'get_game', arguments: { game: k } }, ASK_MS));
      if (r && !r.isError && k === key) bridged(r);
    }
  } catch (e) {
    // this round failed; the next one keeps its time
  } finally {
    inflight = false;
    evaluate();
  }
}
function bridged(r) {
  const v = game(obj(r._meta) ? r._meta[VIEW] : null);
  if (v) { held = v; return render(); }
  const sc = obj(r.structuredContent), g = sc ? game(sc.game) : null;
  if (!g || (g.key && g.key !== key)) return;
  held = Object.assign({ events: [] }, held || {});
  for (const f of ['sport', 'league', 'start', 'phase', 'clock', 'clockSeconds', 'clockRunning', 'breakSeconds', 'period', 'home', 'away', 'source', 'observed']) if (f in g) held[f] = g[f];
  if ('situation' in sc) held.situation = sc.situation;
  if (typeof sc.stale === 'boolean') held.stale = sc.stale;
  render();
}
function evaluate() {
  const want = wanted();
  if (mode === 'stream') { if (want && !es) open(); else if (!want && es) stop(); }
  else if (!want) quiet();
  else if (!pollTimer && !inflight) {
    const every = mode === 'bridge' ? BRIDGE : Math.max(POLL, afterS * 1000);
    pollTimer = setTimeout(poll, Math.max(0, lastPoll + every - now()));
  }
  clearTimeout(wakeTimer); wakeTimer = 0;
  if (held && key && !gone && !cancelled && !superseded && !done(held) && far(held)) wakeTimer = setTimeout(evaluate, Date.parse(held.start) - LEAD - now());
  clearTimeout(idleTimer); idleTimer = 0;
  if (key && !gone && now() - touched < IDLE) idleTimer = setTimeout(evaluate, touched + IDLE - now());
  const before = $('follow').hidden;
  chrome();
  if (started && before !== $('follow').hidden) size();
}

// ---- Older copies of the same game step aside: newest createdAt, then seq, then instance id ----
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
  if (younger) { superseded = true; stop(); quiet(); render(); evaluate(); }
  else channel.postMessage({ instanceId: me, createdAt: created, seq: order });
}

// ---- What the host sends ----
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
  if (gone || !r) return;
  cancelled = false; message = ''; touched = now();
  const sc = obj(r.structuredContent) || {};
  const k = typeof sc.key === 'string' && KEY.test(sc.key) ? sc.key : null;
  if (r.isError || !k) {
    const first = Array.isArray(r.content) && obj(r.content[0]) ? r.content[0].text : '';
    message = (r.isError && str(typeof sc.answer === 'string' ? sc.answer : first, 400)) || 'No game to show.';
    stop(); quiet(); key = null; held = null;
    render(); evaluate();
    return;
  }
  if (k !== key) { stop(); quiet(); key = k; held = null; mode = 'stream'; errs = 0; ended = false; lastPoll = -Infinity; }
  created = num(sc.createdAt) || 0;
  order = num(sc.seq) || 0;
  afterS = num(obj(sc.next) ? sc.next.after_s : null) || 0;
  const v = game(obj(r._meta) ? r._meta[VIEW] : null);
  if (v && (!v.key || v.key === k)) held = v;
  announce();
  render();
  evaluate();
}
function teardown() {
  gone = true; stop(); quiet();
  clearTimeout(wakeTimer); clearTimeout(idleTimer); wakeTimer = idleTimer = 0;
  if (channel) { try { channel.close(); } catch (e) {} channel = null; }
}
window.addEventListener('message', (event) => {
  const m = obj(event.data);
  if (event.source !== window.parent || !m || m.jsonrpc !== '2.0') return;
  if (typeof m.method !== 'string') {
    const w = waits.get(m.id);
    if (w) { waits.delete(m.id); if (m.error) w.no(m.error); else w.ok(m.result); }
    return;
  }
  if (m.id !== undefined && m.id !== null) {
    if (m.method === 'ping') return send({ id: m.id, result: {} });
    if (m.method === 'ui/resource-teardown') { teardown(); return send({ id: m.id, result: {} }); }
    return send({ id: m.id, error: { code: -32601, message: 'Method not found' } });
  }
  const p = obj(m.params) || {};
  if (m.method === 'ui/notifications/tool-input') put('asked', str(obj(p.arguments) ? p.arguments.game : '', 60));
  else if (m.method === 'ui/notifications/tool-result') result(p);
  else if (m.method === 'ui/notifications/tool-cancelled') { if (!gone) { cancelled = true; stop(); quiet(); render(); evaluate(); } }
  else if (m.method === 'ui/notifications/host-context-changed') { context(p); render(); }
});

// ---- Touches, visibility, the two buttons ----
function touch() { touched = now(); evaluate(); }
for (const t of ['pointerdown', 'keydown', 'focusin']) document.addEventListener(t, touch, true);
document.addEventListener('visibilitychange', evaluate);
$('follow').addEventListener('click', touch);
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
    if (last) { seen = !!last.isIntersecting; evaluate(); }
  }).observe(root);
}

request('ui/initialize', {
  appInfo: { name: 'shortstop-game', version: '1.0.0' },
  appCapabilities: { availableDisplayModes: ['inline', 'fullscreen'] },
  protocolVersion: '2026-01-26',
}).then((r) => context(obj(r) && r.hostContext), () => {}).then(() => {
  notify('ui/notifications/initialized');
  started = true;
  render();
});
})();`;

export const VIEW_HTML = `<!doctype html>
<html lang="en"><head><meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<meta name="color-scheme" content="light dark">
<title>Live game</title>
<style>${STYLE}</style>
</head><body>
${BODY}
<script>${SCRIPT}</script>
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
