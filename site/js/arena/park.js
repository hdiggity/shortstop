// The ballpark: every ball in play where it landed, the runners, and the strike zone with each
// pitch of the at-bat. Spot is the spray-chart frame: home plate near (0.5, 0.82), centre field
// toward y = 0. One unit of the drawing is 1/1000 of that frame; 90 feet is 144 units.

import { $, el, svg, clamp, utcTime } from './util.js';

const X = (s) => s.x * 1000;
const Y = (s) => (s.y - 0.1) * 1000;
const PLATE = { x: 500, y: 720 };
const BASES = { first: [601.8, 618.2], second: [500, 516.4], third: [398.2, 618.2] };
const IN_PLAY = new Set(['hit', 'out', 'home-run']);

const ZS = 64, GROUND = 282; // the zone plot: drawing units to the foot, and where the ground is
const CALLS = { B: 'Ball', '*B': 'Ball in the dirt', C: 'Called strike', S: 'Swinging strike', F: 'Foul', L: 'Foul bunt', H: 'Hit by pitch', D: 'In play', E: 'In play', X: 'In play' };

/** The adapter's feet, never a calibration guessed from a different game's legacy plot. */
export function pitchLocation(extra) {
  if (!Number.isFinite(extra?.px) || !Number.isFinite(extra?.pz)) return null;
  return { x: 100 + extra.px * ZS, y: GROUND - extra.pz * ZS, estimated: extra.pxEstimated === true };
}

function diamond(cx, cy, k) { return `M${cx} ${cy - k}L${cx + k} ${cy}L${cx} ${cy + k}L${cx - k} ${cy}Z`; }

export function makePark(host, zoneHost) {
  const root = svg('svg', { viewBox: '0 40 1000 728', role: 'presentation', focusable: 'false' });
  host.replaceChildren(root);
  svg('path', { class: 'pk-track', d: 'M500 748L96 344A422 422 0 0 1 904 344Z' }, root);
  svg('path', { class: 'pk-grass', d: 'M500 720L127 347A394 394 0 0 1 873 347Z' }, root);
  svg('path', { class: 'pk-mow', d: 'M500 720L245 465A300 300 0 0 1 755 465Z' }, root);
  svg('path', { class: 'pk-dirt', d: 'M500 726L350 576A156 156 0 0 1 650 576Z' }, root);
  svg('path', { class: 'pk-grass', d: diamond(500, 618.2, 84) }, root);
  svg('circle', { class: 'pk-dirt', cx: 500, cy: 623, r: 15 }, root);
  svg('circle', { class: 'pk-dirt', cx: 500, cy: 720, r: 22 }, root);
  svg('path', { class: 'pk-chalk', d: 'M500 720L127 347M500 720L873 347' }, root);
  const bases = svg('g', {}, root);
  svg('path', { class: 'pk-base', d: 'M500 728L491 720V712H509V720Z' }, root);
  const marks = svg('g', {}, root);

  const zone = svg('svg', { viewBox: '0 34 200 268', role: 'presentation', focusable: 'false' });
  zoneHost.replaceChildren(zone);
  const zbox = svg('rect', { class: 'zn-box', x: 54.7, y: 84, width: 90.6, height: 98 }, zone);
  svg('path', { class: 'zn-plate', d: 'M54.7 286H145.3V291L100 298L54.7 291Z' }, zone);
  const pitches = svg('g', {}, zone);

  let last = null;

  function unit() {
    const w = host.getBoundingClientRect().width || 390;
    return clamp(w / 70, 4.6, 8) * (1000 / w);
  }

  function draw(ctx) {
    last = ctx;
    const r = unit();
    const sit = ctx.state.situation;
    const newest = ctx.newest;

    bases.replaceChildren();
    for (const name of ['first', 'second', 'third']) {
      const [cx, cy] = BASES[name];
      const on = sit && sit.bases[name];
      const unknown = sit && sit.basesKnown === false;
      svg('path', { class: `pk-base${unknown ? ' unknown' : on ? ' on' : ''}`, d: diamond(cx, cy, on && !unknown ? r * 1.7 : r * 1.05) }, bases);
    }

    marks.replaceChildren();
    const balls = ctx.events.filter((e) => e.at && IN_PLAY.has(e.type));
    for (const e of balls) {
      const cx = +X(e.at).toFixed(1), cy = +Y(e.at).toFixed(1);
      const side = e.team === 'away' ? 'away' : 'home';
      const cls = `m ${side}${e.type === 'out' ? ' open' : ''}${e.type === 'home-run' ? ' big' : ''}`;
      const size = e.type === 'home-run' ? r * 1.5 : r;
      if (side === 'away') svg('path', { class: cls, d: diamond(cx, cy, size * 1.22) }, marks);
      else svg('circle', { class: cls, cx, cy, r: size }, marks);
    }
    // the newest ball in play: a chalk line from the plate to where it came down
    const ball = newest && newest.at && IN_PLAY.has(newest.type) ? newest : null;
    if (ball) marks.prepend(svg('path', { class: 'pk-fly', d: `M${PLATE.x} ${PLATE.y - 10}L${X(ball.at)} ${Y(ball.at)}` }));

    const ping = $('ping'), spot = $('spot'), stamp = $('stamp'), quiet = $('quiet');
    const show = ball && ctx.mode !== 'pre';
    ping.hidden = !show; spot.hidden = !show || !ball.player;
    if (show) {
      const left = (X(ball.at) / 1000) * 100, top = ((Y(ball.at) - 40) / 728) * 100;
      ping.style.left = left + '%'; ping.style.top = top + '%';
      spot.style.left = clamp(left, 18, 82) + '%'; spot.style.top = top + '%';
      spot.classList.toggle('below', top < 22);
      spot.textContent = ball.player || '';
      if (ctx.fresh.length && !ctx.still) {
        for (const n of [ping, spot]) { n.classList.remove('go'); void n.offsetWidth; n.classList.add('go'); }
      }
    }
    stamp.hidden = ctx.mode !== 'stale';
    if (ctx.mode === 'stale') stamp.textContent = `Frozen in ${ctx.state.period || 'play'}`;
    quiet.hidden = ctx.mode !== 'pre';
    if (ctx.mode === 'pre') quiet.textContent = 'No pitches yet';

    drawZone(ctx);
  }

  function drawZone(ctx) {
    pitches.replaceChildren();
    const all = ctx.events.filter((e) => (e.type === 'pitch' || e.type === 'in-play') && e.extra);
    const lastPitch = all[all.length - 1];
    if (!lastPitch) { zoneHost.hidden = true; zbox.setAttribute('visibility', 'hidden'); $('zone-say').textContent = ctx.mode === 'pre' ? 'No pitches yet' : 'No pitch locations in this feed window'; $('zone-who').replaceChildren(); return; }
    const half = all.filter((e) => e.period === lastPitch.period);
    // this at-bat: the run of pitches to the same batter that ends at the newest pitch
    let from = half.length - 1;
    while (from > 0 && half[from - 1].extra.batter === lastPitch.extra.batter) from -= 1;
    const x = lastPitch.extra;
    const bounds = ctx.state.situation?.zone || { top: x.zoneTop, bottom: x.zoneBottom };
    const knownBounds = Number.isFinite(bounds.top) && Number.isFinite(bounds.bottom) && bounds.top > bounds.bottom;
    zbox.setAttribute('visibility', knownBounds ? 'visible' : 'hidden');
    const top = knownBounds ? GROUND - bounds.top * ZS : 84;
    const bottom = knownBounds ? GROUND - bounds.bottom * ZS : 182;
    if (knownBounds) {
      zbox.setAttribute('y', top.toFixed(1)); zbox.setAttribute('height', (bottom - top).toFixed(1));
    }
    const locations = half.map((e) => pitchLocation(e.extra));
    const located = locations.filter(Boolean);
    zoneHost.hidden = !located.length;
    const minX = Math.min(0, ...located.map((p) => p.x - 16));
    const maxX = Math.max(200, ...located.map((p) => p.x + 16));
    const minY = Math.min(34, top - 12, ...located.map((p) => p.y - 16));
    const maxY = Math.max(302, bottom + 12, ...located.map((p) => p.y + 16));
    zone.setAttribute('viewBox', `${minX} ${minY} ${maxX - minX} ${maxY - minY}`);
    half.forEach((e, i) => {
      const point = locations[i];
      if (!point) return;
      const cx = point.x, cy = point.y;
      const call = String(e.extra.call || '');
      const inPlay = e.type === 'in-play';
      const ball = call === 'B' || call === '*B' || call === 'H';
      const now = i >= from;
      const cls = `zn${ball ? '' : inPlay ? ' play' : ' strike'}${now ? '' : ' old'}`;
      svg('circle', { class: cls, cx: cx.toFixed(1), cy: cy.toFixed(1), r: now ? 8.5 : 6.5 }, pitches);
      if (inPlay && now) svg('circle', { class: 'zn-ring', cx: cx.toFixed(1), cy: cy.toFixed(1), r: 14 }, pitches);
    });
    const call = CALLS[String(x.call || '')] || 'Pitch';
    const note = !located.length ? ctx.mode === 'replay' ? 'Pitch locations unavailable in this recording.' : 'Pitch locations unavailable.'
      : located.some((p) => p.estimated) ? 'Includes estimated locations.' : !knownBounds ? 'Strike-zone height unavailable.' : '';
    $('zone-say').textContent = `Latest pitch: ${call}${note ? '. ' + note : ''}`;
    const who = [];
    if (x.batter) who.push(el('span', null, `Batter ${x.batter}`));
    if (lastPitch.player) who.push(el('span', null, `Pitcher ${lastPitch.player}`));
    if (lastPitch.wall) who.push(el('span', null, `Thrown ${utcTime(lastPitch.wall)}`));
    $('zone-who').replaceChildren(...who);
  }

  function labels(state) {
    return {
      away: `${state.away.code} batted balls`,
      home: `${state.home.code} batted balls`,
      key: ['Filled: hit', 'Hollow: out', 'Lit base: runner on', 'Zone: filled strike, hollow ball, ringed in play'],
      say: 'Located balls in the current feed window are marked where the source reported them, with the available pitches of the at-bat. Recent plays below say the same in words.',
    };
  }

  return { draw, labels, redraw() { if (last) draw({ ...last, fresh: [] }); } };
}
