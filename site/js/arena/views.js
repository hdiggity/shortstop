// The scoreboard, the ribbon board, the play by play and the slate. Each takes the one context
// main.js builds, so every view agrees on whether this is a replay, a stopped feed or a live game.

import { $, el, svg, say, gameDay, plainDay, localTime, utcTime, kindOf, strengthOf, freshness, minutesUntil } from './util.js';

function mark(side, cls) {
  const s = svg('svg', { class: `mk ${side}${cls ? ' ' + cls : ''}`, viewBox: '0 0 12 12', focusable: 'false', 'aria-hidden': 'true' });
  if (side === 'away') svg('path', { d: 'M6 0 12 6 6 12 0 6Z' }, s);
  else svg('circle', { cx: 6, cy: 6, r: 5.4 }, s);
  return s;
}

function bulbs(id, lit, max) {
  const box = $(id);
  if (box.children.length !== max) box.replaceChildren(...Array.from({ length: max }, () => el('i', 'bulb')));
  [...box.children].forEach((b, i) => b.classList.toggle('on', i < lit));
}

function lineTable(s) {
  const sit = s.situation;
  const table = $('line');
  if (!sit || sit.kind !== 'baseball') { table.replaceChildren(); return; }
  const n = sit.line.away.length;
  const head = el('tr');
  head.append(Object.assign(el('th', 'sr', 'Team'), { scope: 'col' }));
  for (let i = 1; i <= n; i++) head.append(Object.assign(el('th', null, i), { scope: 'col' }));
  head.append(el('td', 'gap'), Object.assign(el('th', null, 'R'), { scope: 'col', title: 'Runs' }));
  if (sit.hits) head.append(Object.assign(el('th', null, 'H'), { scope: 'col', title: 'Hits' }));
  const body = el('tbody');
  for (const side of ['away', 'home']) {
    const tr = el('tr');
    tr.append(Object.assign(el('th', null, s[side].code), { scope: 'row' }));
    sit.line[side].forEach((v, i) => {
      const now = s.phase !== 'final' && i === sit.inning - 1 && (side === 'away') === (sit.half === 'top');
      tr.append(el('td', now ? 'now' : null, v == null ? '' : v));
    });
    tr.append(el('td', 'gap'), el('td', 'sum', s[side].score ?? ''));
    if (sit.hits) tr.append(el('td', null, sit.hits[side]));
    body.append(tr);
  }
  const cap = el('caption', 'sr', 'Runs by inning');
  const thead = el('thead'); thead.append(head);
  table.replaceChildren(cap, thead, body);
}

export function drawBoard(ctx) {
  const { state: s, mode, now } = ctx;
  const pre = mode === 'pre';
  for (const side of ['away', 'home']) {
    say(`${side}-code`, s[side].code);
    say(`${side}-name`, s[side].name);
    say(`${side}-score`, s[side].score ?? '—');
    $(`${side}-score`).classList.toggle('off', s[side].score == null);
  }
  const mins = minutesUntil(s.start, now);
  if (pre) {
    say('period', s.phase === 'postponed' ? 'Postponed' : mins > 0 ? 'Starts in' : 'Scheduled');
    say('clock', s.phase === 'postponed' ? '' : mins > 0 ? `${mins} min` : localTime(s.start));
  } else {
    say('period', s.period || '');
    say('clock', s.sport === 'baseball' || s.phase === 'final' ? '' : s.clock || '');
  }
  const sit = s.situation;
  if (s.sport === 'ice-hockey') {
    say('away-shots', sit ? sit.shots.away : '—');
    say('home-shots', sit ? sit.shots.home : '—');
    const st = !pre && s.phase !== 'final' ? strengthOf(s) : null;
    const box = $('strength');
    const text = st ? `${st.head}|${st.tail}` : '';
    if (box.dataset.t !== text) {
      box.dataset.t = text;
      box.replaceChildren();
      if (st && st.head) box.append(el('b', null, st.head));
      if (st && st.tail) box.append(el('span', null, st.tail));
    }
  } else {
    const bs = sit && sit.kind === 'baseball' && !pre ? sit : { balls: 0, strikes: 0, outs: 0 };
    $('count').hidden = pre || s.phase === 'final';
    bulbs('bulbs-b', bs.balls, 3); bulbs('bulbs-s', bs.strikes, 2); bulbs('bulbs-o', bs.outs, 2);
    say('n-b', bs.balls); say('n-s', bs.strikes); say('n-o', bs.outs);
    lineTable(s);
  }

  // the same board in words, for a screen reader: said again only when it changes
  const score = pre ? `${s.away.name} at ${s.home.name}.` : `${s.away.name} ${s.away.score}, ${s.home.name} ${s.home.score}.`;
  const where = pre ? (s.phase === 'postponed' ? 'Postponed.' : `Scheduled ${localTime(s.start)}.`) : [s.period, s.sport === 'baseball' ? '' : s.clock].filter(Boolean).join(' ') + '.';
  const trust = mode === 'replay' ? `Replay of ${gameDay(s.start, true)}.` : mode === 'paused' ? 'Paused snapshot, not current.' : mode === 'live' ? 'Live.' : '';
  say('board-say', [score, where, trust].filter(Boolean).join(' '));
}

function metaRow(parts) {
  const box = $('rb-meta');
  const key = parts.join('|');
  if (box.dataset.t === key) return;
  box.dataset.t = key;
  box.replaceChildren(...parts.filter(Boolean).map((p) => el('span', null, p)));
}

export function drawRibbon(ctx) {
  const { state: s, mode, now, newest, preview } = ctx;
  const sport = s.sport === 'baseball' ? 'baseball' : 'hockey';
  const retry = $('rb-retry');
  retry.hidden = mode !== 'stale';
  const previewNote = preview ? `Preview of this state, built from the ${gameDay(s.start)} recording` : '';

  if (mode === 'stale') {
    const age = Math.max(0, Math.round((now - Date.parse(s.observed)) / 1000));
    say('rb-tag', 'Not live');
    say('rb-when', '');
    say('rb-kind', 'Unavailable');
    say('rb-call', `The last successful read was ${age} s ago. Current facts are withheld until freshness is verified.`);
    metaRow([`Last read ${utcTime(s.observed)}`, previewNote]);
    return;
  }
  if (mode === 'pre' && s.phase === 'postponed') {
    say('rb-tag', 'Postponed'); say('rb-kind', 'Postponed'); say('rb-when', gameDay(s.start));
    say('rb-call', `${s.away.name} at ${s.home.name} is postponed. The source has not reported a new start.`);
    metaRow([`Source ${s.source.name}`]); return;
  }
  if (mode === 'pre') {
    const mins = minutesUntil(s.start, now);
    say('rb-tag', 'Not started');
    say('rb-when', gameDay(s.start));
    say('rb-kind', 'Up next');
    say('rb-call', `${s.away.name} at ${s.home.name}. ${sport === 'baseball' ? 'First pitch' : 'Puck drop'} ${localTime(s.start)}${s.venue ? ', ' + s.venue : ''}.`);
    metaRow([`Source ${s.source.name}`, previewNote]);
    return;
  }

  const live = mode === 'live';
  say('rb-tag', mode === 'replay' ? 'Replay' : live ? 'Live' : 'Final');
  say('rb-when', live ? freshness(s, now) : gameDay(s.start));
  const kind = kindOf(newest, sport);
  const call = $('rb-call');
  const text = newest ? newest.text : mode === 'final' ? 'Game finished. The source has not provided a play list.' : 'Waiting for the next source play.';
  if (call.textContent !== text) {
    call.textContent = text;
    if (ctx.fresh.length && !ctx.still) { call.classList.remove('go'); void call.offsetWidth; call.classList.add('go'); }
  }
  say('rb-kind', kind);

  const meta = [];
  if (sport === 'hockey') meta.push([newest && newest.period, newest && newest.clock].filter(Boolean).join(' '));
  else {
    meta.push(newest && newest.period ? newest.period : '');
    if (newest && newest.wall) meta.push(`${newest.type === 'pitch' || newest.type === 'in-play' ? 'Thrown' : 'At'} ${utcTime(newest.wall)}`);
    if (s.lag.basis === 'event-wall' && s.lag.seconds == null) meta.push(live ? 'Delay behind the pitch: measuring' : mode === 'replay' ? 'Live delay unavailable in this recording' : 'Source delay unavailable');
  }
  meta.push(`Source ${s.source.name}`);
  metaRow(meta);
}

function row(ev, s, isNew) {
  const li = el('li', `${ev.scoring ? 'score' : ''}${isNew ? ' new' : ''}`.trim() || null);
  const t = s.sport === 'baseball' ? (ev.wall ? utcTime(ev.wall).replace(' UTC', '') : ev.period || '') : [ev.period, ev.clock].filter(Boolean).join(' ');
  li.append(el('span', 't', t));
  if (ev.team) {
    li.append(mark(ev.team));
  } else li.append(el('span'));
  const txt = el('span', 'txt');
  if (ev.team) txt.append(el('span', 'sr', s[ev.team].code + ': '));
  if (ev.scoring) txt.append(el('span', 'lab', s.sport === 'baseball' ? 'Run' : 'Goal'));
  txt.append(document.createTextNode(ev.text));
  li.append(txt);
  return li;
}

const ROWS = 14;
export function drawPlays(ctx) {
  const list = $('plays');
  const { state: s, events } = ctx;
  $('plays-none').hidden = events.length > 0;
  // Keep unchanged rows mounted so browser scroll anchoring and text selection survive updates.
  const existing = new Map([...list.children].map((node) => [node.dataset.eventId, node]));
  const wanted = events.slice(-ROWS).reverse().map((ev) => {
    const id = String(ev.id);
    const signature = JSON.stringify([ev, s.sport, s.home.code, s.away.code]);
    let node = existing.get(id);
    if (!node) node = row(ev, s, false);
    else if (node.dataset.signature !== signature) node.replaceChildren(...row(ev, s, false).childNodes);
    node.className = ev.scoring ? 'score' : '';
    node.dataset.eventId = id;
    node.dataset.signature = signature;
    return node;
  });
  const retained = new Set(wanted);
  for (const node of [...list.children]) if (!retained.has(node)) node.remove();
  wanted.forEach((node, i) => {
    if (list.children[i] !== node) list.insertBefore(node, list.children[i] || null);
  });
}

const SPORTS = { 'ice-hockey': 'Hockey', baseball: 'Baseball', basketball: 'Basketball', 'american-football': 'Football', soccer: 'Soccer' };

export function drawSlate(data, currentKey, canOpen) {
  const list = $('slate');
  const items = [];
  for (const g of data.games) {
    const open = canOpen(g.key);
    const node = el(open ? 'a' : 'div', 'chip');
    if (open) {
      node.href = g.sport === 'baseball' ? '?sport=baseball' : '?sport=hockey';
      if (g.key === currentKey) node.setAttribute('aria-current', 'true');
    }
    const st = el('span', 'st');
    st.append(el('span', null, g.league.length <= 6 ? g.league : SPORTS[g.sport] || g.league), el('span', null, g.period || g.phase));
    if (open) st.append(el('span', 'rp', 'Replay'));
    const n = (v) => (v == null ? '' : ' ' + v);
    node.append(st, el('b', null, `${g.away.code}${n(g.away.score)}   ${g.home.code}${n(g.home.score)}`));
    const li = el('li'); li.append(node); items.push(li);
  }
  if (data.next) {
    const node = el('div', 'chip');
    node.append(el('span', 'st', 'Next'), el('b', null, `${plainDay(data.next.date)}, ${data.next.games} ${data.next.league} games`));
    const li = el('li'); li.append(node); items.push(li);
  }
  list.replaceChildren(...items);
}

export function drawTransport(ctx, handle) {
  const replay = !!handle.recorded && !handle.preview;
  for (const id of ['play', 'pace', 'restart']) $(id).hidden = !replay;
  const back = $('back');
  back.hidden = !handle.preview;
  if (handle.preview) back.href = ctx.state.sport === 'baseball' ? '?sport=baseball' : '?sport=hockey';
  if (!replay) { say('pos', ''); return; }
  const ended = handle.position >= handle.total;
  say('play', handle.paused ? (ended ? 'Play again' : 'Play') : 'Pause');
  say('pace', handle.pace === 'fast' ? 'Pace: fast' : 'Pace: as played');
  say('pos', `Play ${handle.position} of ${handle.total}`);
}

export function drawEnds(labels) {
  const away = el('span', 'away'); away.append(mark('away'), document.createTextNode(labels.away));
  const home = el('span', 'home'); home.append(document.createTextNode(labels.home), mark('home'));
  $('ends').replaceChildren(away, home);
  $('key').replaceChildren(...labels.key.map((k) => el('span', null, k)));
  say('stage-say', labels.say);
}
