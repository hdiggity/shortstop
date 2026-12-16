// The sheet: a rink drawn in feet (200 by 85), every located play placed where the source says.
// Spot.x runs from the end the home team defends (0) to the end it attacks (1), so the home
// side's shots gather on the right and the away side's on the left, all game.

import { $, svg, clamp } from './util.js';

const W = 200, H = 85;
const SHOTS = new Set(['shot', 'goal', 'miss', 'block']);
const RECENT = 8; // other plays stay on the ice until this many newer ones have landed

export function makeRink(host) {
  const root = svg('svg', { viewBox: `-1 -1 ${W + 2} ${H + 2}`, role: 'presentation', focusable: 'false' });
  host.replaceChildren(root);

  svg('rect', { class: 'ice', x: 0, y: 0, width: W, height: H, rx: 28 }, root);
  // creases, then lines
  svg('path', { class: 'rk-crease', d: 'M11 36.5A6 6 0 0 1 11 48.5Z' }, root);
  svg('path', { class: 'rk-crease', d: 'M189 36.5A6 6 0 0 0 189 48.5Z' }, root);
  svg('path', { class: 'rk rk-thin', d: 'M11 5.75V79.25M189 5.75V79.25' }, root);
  svg('path', { class: 'rk rk-blue', d: 'M75 0V85M125 0V85' }, root);
  svg('path', { class: 'rk rk-red', d: 'M100 0V85' }, root);
  svg('circle', { class: 'rk rk-thin blue', cx: 100, cy: 42.5, r: 15 }, root);
  for (const [cx, cy] of [[31, 20.5], [31, 64.5], [169, 20.5], [169, 64.5]]) {
    svg('circle', { class: 'rk rk-thin', cx, cy, r: 15 }, root);
    svg('circle', { class: 'rk-dot', cx, cy, r: 1 }, root);
  }
  for (const [cx, cy] of [[80, 20.5], [80, 64.5], [120, 20.5], [120, 64.5]]) svg('circle', { class: 'rk-dot', cx, cy, r: 1 }, root);
  svg('path', { class: 'rk-net', d: 'M11 39.5H7.6V45.5H11' }, root);
  svg('path', { class: 'rk-net', d: 'M189 39.5H192.4V45.5H189' }, root);
  // the goal lamps, behind each net
  svg('circle', { class: 'lamp left', cx: 4.1, cy: 42.5, r: 2.3 }, root);
  svg('circle', { class: 'lamp right', cx: 195.9, cy: 42.5, r: 2.3 }, root);
  svg('rect', { class: 'rk rk-boards', x: 0, y: 0, width: W, height: H, rx: 28 }, root);
  const marks = svg('g', {}, root);

  let last = null;

  function unit() {
    const w = host.getBoundingClientRect().width || 390;
    const px = clamp(w / 150, 2.9, 5.6);            // mark radius on screen
    return px * ((W + 2) / w);                      // the same radius in feet
  }

  function shape(side, cx, cy, r, cls) {
    if (side === 'away') {
      const k = r * 1.22;
      return svg('path', { class: cls, d: `M${cx} ${cy - k}L${cx + k} ${cy}L${cx} ${cy + k}L${cx - k} ${cy}Z` }, marks);
    }
    return svg('circle', { class: cls, cx, cy, r }, marks);
  }

  function glyph(ev, cx, cy, r) {
    const cls = `g ${ev.team}`;
    const k = r * 0.8;
    if (ev.type === 'hit') svg('path', { class: cls, d: `M${cx - k} ${cy - k}L${cx + k} ${cy + k}M${cx + k} ${cy - k}L${cx - k} ${cy + k}` }, marks);
    else if (ev.type === 'faceoff') svg('path', { class: cls, d: `M${cx - k} ${cy}H${cx + k}M${cx} ${cy - k}V${cy + k}` }, marks);
    else if (ev.type === 'penalty') svg('rect', { class: cls, x: cx - k, y: cy - k, width: 2 * k, height: 2 * k }, marks);
    else svg('circle', { class: cls, cx, cy, r: k * 0.55 }, marks);
  }

  function draw(ctx) {
    last = ctx;
    const r = unit();
    marks.replaceChildren();
    const shots = ctx.events.filter((e) => e.at && e.team && SHOTS.has(e.type));
    const order = { block: 0, miss: 0, shot: 1, goal: 2 };
    shots.sort((a, b) => order[a.type] - order[b.type] || a.seq - b.seq);
    const newest = ctx.newest;

    // other plays: only the last few, so the ice shows the game's flow and not its whole history
    const tail = ctx.events.slice(-RECENT).filter((e) => e.at && e.team && !SHOTS.has(e.type));
    for (const e of tail) glyph(e, e.at.x * W, e.at.y * H, r);

    for (const e of shots) {
      const cx = +(e.at.x * W).toFixed(2), cy = +(e.at.y * H).toFixed(2);
      if (e.type === 'goal') shape(e.team, cx, cy, r * 1.75, `m big ${e.team}`);
      else shape(e.team, cx, cy, r, `m ${e.team}${e.type === 'shot' ? '' : ' open'}`);
    }

    // a goal that has just gone in: the path from the stick to the net it went into
    if (newest && newest.type === 'goal' && newest.at && ctx.scoreHeld) {
      const nx = newest.team === 'home' ? 189 : 11;
      svg('path', { class: 'path-in', d: `M${newest.at.x * W} ${newest.at.y * H}L${nx} 42.5` }, marks);
      shape(newest.team, newest.at.x * W, newest.at.y * H, r * 1.75, `m big ${newest.team}`);
    }

    place(ctx);
  }

  // the ring and the name on the newest located play, as HTML over the drawing
  function place(ctx) {
    const ping = $('ping'), spot = $('spot'), stamp = $('stamp'), quiet = $('quiet');
    const e = ctx.newest && ctx.newest.at ? ctx.newest : null;
    const show = e && ctx.mode !== 'pre';
    ping.hidden = !show; spot.hidden = !show || !e.player;
    if (show) {
      const left = ((e.at.x * W + 1) / (W + 2)) * 100, top = ((e.at.y * H + 1) / (H + 2)) * 100;
      ping.style.left = left + '%'; ping.style.top = top + '%';
      spot.style.left = clamp(left, 16, 84) + '%'; spot.style.top = top + '%';
      spot.classList.toggle('below', top < 30);
      spot.textContent = e.player || '';
      if (ctx.fresh.length && !ctx.still) {
        for (const n of [ping, spot]) { n.classList.remove('go'); void n.offsetWidth; n.classList.add('go'); }
      }
    }
    stamp.hidden = ctx.mode !== 'stale';
    if (ctx.mode === 'stale') stamp.textContent = `Frozen at ${[ctx.state.period, ctx.state.clock].filter(Boolean).join(' ')}`;
    quiet.hidden = ctx.mode !== 'pre';
    if (ctx.mode === 'pre') quiet.textContent = 'No plays yet';
  }

  function labels(state) {
    return {
      away: `${state.away.code} attacks this end`,
      home: `${state.home.code} attacks this end`,
      key: ['Filled: shot on goal', 'Hollow: missed or blocked', 'Ringed: goal', 'Cross: hit', 'Plus: faceoff'],
      say: 'Located plays in the current feed window are marked where the source reported them. Recent plays below say the same in words.',
    };
  }

  return { draw, labels, redraw() { if (last) draw({ ...last, fresh: [] }); } };
}
