// One real game stream per visible tab. The recorded path is explicit and dated everywhere it appears.
import { $, say, el, gameDay, plainDay, utcTime, utcStamp } from './util.js';
import { track } from '../analytics.js';
import { makeRink } from './rink.js';
import { makePark } from './park.js';
import { wireText } from './wire.js';
import { drawBoard, drawRibbon, drawPlays, drawTransport, drawEnds } from './views.js';
import { GAME_KEY, gameMode, heartbeat, isFresh, isState, patched } from './state.js';
import { openRecording, GAMES } from './recording.js';

const root = document.documentElement;
const params = new URLSearchParams(location.search);
const replay = params.get('replay') === 'hockey' || params.get('replay') === 'baseball' ? params.get('replay') : null;
const requested = params.get('game');
const still = params.get('still') === '1';
const reduced = matchMedia('(prefers-reduced-motion: reduce)');
const state = { game: null, key: null, surface: null, ctx: null, format: 'line', connected: false, paused: false,
  handle: null, stream: null, board: null, boardTimer: 0, boardExpiry: 0, boardAbort: null, tick: 0,
  freshTimer: 0, scoreTimer: 0, scoreEvent: null, notice: null };

root.classList.toggle('still', still);
let theme = null;
try { const saved = localStorage.getItem('shortstop-theme'); if (saved === 'light' || saved === 'dark') theme = saved; } catch { /* storage can be disabled */ }
if (theme) root.dataset.theme = theme;
$('theme').addEventListener('click', () => {
  const dark = root.dataset.theme ? root.dataset.theme === 'dark' : matchMedia('(prefers-color-scheme: dark)').matches;
  root.dataset.theme = dark ? 'light' : 'dark';
  try { localStorage.setItem('shortstop-theme', root.dataset.theme); } catch { /* the theme still works for this visit */ }
  say('theme', dark ? 'Light' : 'Dark');
  $('theme').setAttribute('aria-label', `Theme: ${dark ? 'light' : 'dark'}. Switch to ${dark ? 'dark' : 'light'}.`);
});

function sourceLink(value) {
  try { const url = new URL(value); return url.protocol === 'https:' ? url.href : null; } catch { return null; }
}

function context(fresh = [], reset = false) {
  return { state: state.game, events: state.game.events, newest: state.game.events.at(-1) || null,
    mode: state.paused && !replay ? 'paused' : gameMode(state.game, { recorded: !!replay, connected: state.connected }),
    now: Date.now(), fresh, reset, still: still || reduced.matches || state.paused, scoreHeld: !!root.dataset.score, preview: null };
}

function unavailable(words = 'Current game data is unavailable. Expired facts are withheld until the source is verified.', kind = 'Unavailable') {
  clearTimeout(state.scoreTimer);
  delete root.dataset.score;
  root.dataset.mode = 'stale'; root.dataset.hasGame = 'false';
  state.ctx = null;
  document.querySelector('.board').hidden = true;
  $('live-floor').hidden = true;
  for (const id of ['away-code', 'home-code', 'away-score', 'home-score']) say(id, '—');
  for (const id of ['away-name', 'home-name', 'away-shots', 'home-shots', 'period', 'clock']) say(id, '');
  for (const id of ['strength', 'rb-meta']) { $(id).replaceChildren(); delete $(id).dataset.t; }
  $('line').replaceChildren();
  say('board-say', 'Current game data is unavailable. Expired facts are withheld.');
  say('wire-text', 'Current game data is unavailable. Expired facts are withheld.');
  say('rb-kind', kind); say('rb-tag', 'Unavailable'); say('rb-when', ''); say('rb-call', words);
  $('rb-retry').hidden = false;
  const read = Date.parse(state.game?.observed);
  say('source-read', Number.isFinite(read) && read <= Date.now()
    ? `Last successful source check ${utcStamp(state.game.observed)}. Current facts are unavailable.`
    : 'No verified current source read is available.');
  $('source-link').hidden = true;
}

function armFreshness() {
  clearTimeout(state.freshTimer);
  if (replay || state.paused || document.hidden || !state.game) return;
  state.freshTimer = setTimeout(() => {
    render();
    // Completed and distant games release their stream; an open tab still needs a new source check.
    if (!document.hidden && !state.paused && !state.stream) openStream();
  }, Math.max(1, Date.parse(state.game.freshUntil) - Date.now()));
}

function renderWire() {
  if (!state.ctx) return;
  document.querySelector('.wire').dataset.format = state.format;
  say('wire-text', wireText(state.format, state.ctx));
  if (replay) {
    const link = new URL(location.href);
    link.search = new URLSearchParams({ replay, at: String(state.handle?.position || 1), still: '1' });
    $('wire-url').value = link.href;
    say('wire-label', 'This recorded moment');
  } else {
    $('wire-url').value = `https://shortstop.sh/api/game/${state.key}?format=${state.format}`;
    say('wire-label', 'Current game API (updates as the game changes)');
  }
}

function render(fresh = [], reset = false) {
  if (!state.game) return;
  let ctx = context(fresh, reset);
  if (ctx.mode === 'stale') { unavailable(state.notice?.words, state.notice?.kind); return; }
  const score = fresh.filter((event) => event.scoring && event.team).at(-1);
  if (score && (ctx.mode === 'live' || ctx.mode === 'replay') && !ctx.still) {
    clearTimeout(state.scoreTimer);
    root.dataset.score = score.team;
    state.scoreEvent = score.id;
    state.scoreTimer = setTimeout(() => { delete root.dataset.score; state.scoreEvent = null; render(); }, 2400);
  } else if (ctx.mode === 'replay' && ctx.still && ctx.newest?.scoring) {
    root.dataset.score = ctx.newest.team;
    state.scoreEvent = ctx.newest.id;
  } else if (!fresh.length && !reset && state.game.events.some((event) => event.id === state.scoreEvent && event.scoring)) {
    // A freshness tick does not restart or shorten a real score reaction.
  } else { clearTimeout(state.scoreTimer); delete root.dataset.score; state.scoreEvent = null; }
  ctx = { ...ctx, scoreHeld: !!root.dataset.score };
  state.ctx = ctx;
  root.dataset.mode = ctx.mode;
  root.dataset.hasGame = 'true';
  document.querySelector('.board').hidden = false;
  $('live-floor').hidden = false;
  drawBoard(ctx);
  drawRibbon(ctx);
  state.surface.draw(ctx);
  // Corrected and withdrawn rows are replaced by id in state.js, then redrawn together.
  drawPlays({ ...ctx, reset: true });
  drawTransport(ctx, state.handle || { recorded: null, preview: null });
  if (replay) $('back').hidden = false;
  $('pause-live').hidden = !!replay || state.game.phase === 'final';
  say('pause-live', state.paused ? 'Resume live view' : 'Pause live view');
  const read = replay ? `Recorded ${gameDay(state.game.start, true)}. Read ${utcStamp(state.game.observed)}.`
    : `Source: ${state.game.source.name}. Last read ${utcTime(state.game.observed)}.`;
  say('source-read', read);
  const url = sourceLink(state.game.source.url);
  $('source-link').hidden = !url;
  if (url) $('source-link').href = url;
  if (state.paused) {
    say('rb-kind', 'Paused snapshot'); say('rb-tag', 'Not current');
    say('rb-call', `This is the snapshot checked ${utcStamp(state.game.observed)}. Resume to request current data.`);
    $('rb-retry').hidden = true;
  }
  renderWire();
  armFreshness();
}

function showState(game, reset = true) {
  if (!isState(game)) { down('The game feed returned an unreadable answer. Read games again to retry.'); return; }
  if (!state.game || state.game.sport !== game.sport) {
    root.dataset.sport = game.sport === 'baseball' ? 'baseball' : 'hockey';
    state.surface = game.sport === 'baseball' ? makePark($('surface'), $('zone-svg')) : makeRink($('surface'));
  }
  state.game = { ...game, events: game.events.slice().sort((a, b) => a.seq - b.seq) };
  state.notice = null;
  root.dataset.hasGame = 'true';
  state.key = game.key;
  state.connected = true;
  drawEnds(state.surface.labels(game));
  render([], reset);
  if (game.phase === 'final' && !replay) closeStream();
}

function closeStream() {
  if (state.stream) state.stream.close();
  state.stream = null;
}

function down(words, kind = 'No feed') {
  state.connected = false;
  state.notice = { words, kind };
  if (state.game && !replay) state.game = { ...state.game, stale: true };
  unavailable(words, kind);
}

function openStream() {
  closeStream();
  if (!state.key || document.hidden || state.paused || replay) return;
  state.connected = false;
  if (state.game) render();
  if (!('EventSource' in window)) { down('This browser cannot follow a live stream. Read the game through the API or try a current browser.'); return; }
  const source = new EventSource(`/api/game/${encodeURIComponent(state.key)}/stream`);
  state.stream = source;
  const current = () => state.stream === source;
  source.addEventListener('state', (event) => {
    if (!current()) return;
    try { showState(JSON.parse(event.data)); } catch { down('The game feed could not be read. Try reading games again.'); }
  });
  source.addEventListener('patch', (event) => {
    if (!current()) return;
    try {
      const update = patched(state.game, JSON.parse(event.data));
      if (!update) { down('The update could not be verified. Current facts are withheld until the source answers.'); return; }
      state.game = update.state;
      state.notice = null;
      state.connected = true;
      render(update.fresh);
    } catch { down('An update could not be read. Reconnect to read the game again.'); }
  });
  source.addEventListener('ping', (event) => {
    if (!current() || !state.game) return;
    // The server reports its latest successful poll. A transport heartbeat alone cannot renew old facts.
    try {
      const ping = JSON.parse(event.data);
      if (!isFresh(ping)) { down('The source check has expired. Current facts are withheld until a new verified read.'); return; }
      state.game = heartbeat(state.game, ping);
    } catch { down('The source check could not be verified. Current facts are withheld.'); return; }
    state.connected = true;
    render();
  });
  source.addEventListener('unavailable', () => {
    if (current()) down('Current game data is unavailable. Source freshness could not be verified; expired facts are withheld.', 'Unavailable');
  });
  source.addEventListener('end', () => { if (current()) { state.connected = true; closeStream(); render(); } });
  source.addEventListener('error', () => {
    if (!current() || document.hidden) return;
    // A future game's stream is intentionally released with its own retry time, as the API documents.
    if (state.game && ['pre', 'postponed', 'final'].includes(state.game.phase)) return;
    down('The live game could not be reached. Read games again or retry this connection.');
    // EventSource owns reconnection: never start a second stream alongside it.
  });
}

function chooseGame(key) {
  if (!GAME_KEY.test(key || '')) return;
  closeStream();
  clearTimeout(state.scoreTimer);
  delete root.dataset.score;
  state.key = key; state.game = null; state.ctx = null; state.paused = false; state.notice = null;
  clearTimeout(state.freshTimer);
  document.querySelector('.board').hidden = false;
  root.dataset.hasGame = 'false';
  $('live-floor').hidden = true;
  root.dataset.mode = 'loading';
  for (const id of ['away-code', 'home-code', 'away-score', 'home-score']) say(id, '—');
  for (const id of ['away-name', 'home-name', 'away-shots', 'home-shots', 'period', 'clock', 'strength', 'rb-meta']) say(id, '');
  say('rb-kind', 'Reading'); say('rb-tag', 'Not live yet'); say('rb-call', 'Waiting for this game’s source.');
  say('source-read', 'No state for this game has been read yet.'); $('source-link').hidden = true;
  const url = new URL(location.href); url.search = new URLSearchParams({ game: key }); history.replaceState(null, '', url);
  openStream();
}

const gameWords = (game) => `${game.league.toUpperCase()}: ${game.away.code}${game.away.score == null ? '' : ' ' + game.away.score} at ${game.home.code}${game.home.score == null ? '' : ' ' + game.home.score} (${game.phase})`;

function clearBoard(words) {
  state.board = null;
  $('game-select').replaceChildren(el('option', null, 'Game list unavailable'));
  $('game-select').disabled = true;
  say('board-status', words);
  $('retry-board').hidden = false;
}

async function readBoard() {
  clearTimeout(state.boardTimer);
  if (document.hidden || replay) return;
  if (state.boardAbort) state.boardAbort.abort();
  const controller = new AbortController();
  const deadline = setTimeout(() => controller.abort('timeout'), 15_000);
  state.boardAbort = controller;
  let delay = 60_000;
  let verified = false;
  if (state.board && !isFresh(state.board)) clearBoard('Refreshing the game list. Expired entries are withheld.');
  try {
    const response = await fetch('/api/board', { signal: controller.signal, headers: { accept: 'application/json' }, cache: 'no-store' });
    if (!response.ok) {
      delay = Math.max(delay, Number(response.headers.get('retry-after') || 0) * 1000 || delay);
      throw new Error('board unavailable');
    }
    const board = await response.json();
    if (controller.signal.aborted || state.boardAbort !== controller || document.hidden) return;
    if (!Array.isArray(board.games) || !board.date || !isFresh(board)) throw new Error('unverified board');
    const unavailableSources = Array.isArray(board.stale) ? board.stale : [];
    const games = board.games.filter((game) => GAME_KEY.test(game.key || '') && game.home && game.away
      && !unavailableSources.includes(game.key.split('.')[0]) && isFresh(game));
    if (board.games.length && !games.length) throw new Error('no verified games');
    const until = Math.min(Date.parse(board.freshUntil), ...games.map((game) => Date.parse(game.freshUntil)));
    state.board = { ...board, freshUntil: new Date(until).toISOString() };
    $('game-select').replaceChildren(...games.map((game) => { const option = el('option', null, gameWords(game)); option.value = game.key; return option; }));
    if (!games.length) $('game-select').append(el('option', null, 'No games on this slate'));
    $('game-select').disabled = games.length === 0;
    say('board-day', `Games for ${plainDay(board.date)}`);
    const partial = (board.missing?.length || 0) + unavailableSources.length + board.games.length - games.length;
    say('board-status', games.length ? `${games.length} games listed${partial ? '. Unavailable source lists are excluded.' : '. Read from verified feeds.'}`
      : 'No games on this slate. Try again later, or watch the dated recording.');
    $('retry-board').hidden = games.length > 0 && !partial;
    if (!state.key && games.length) {
      const initial = requested && GAME_KEY.test(requested) && games.find((game) => game.key === requested)
        || games.find((game) => game.phase === 'live' || game.phase === 'break')
        || games.find((game) => game.phase === 'pre') || games[0];
      chooseGame(initial.key);
    }
    if (state.key) $('game-select').value = state.key;
    if (!games.length && !state.game) down('No game is available on this slate. The source registry and sports tools remain available.', 'No games');
    verified = true;
    clearTimeout(state.boardExpiry);
    state.boardExpiry = setTimeout(() => {
      if (document.hidden) return;
      clearBoard('Refreshing the game list. Expired entries are withheld.');
      if (!state.boardAbort) readBoard();
    }, Math.max(1, until - Date.now()));
  } catch (error) {
    if (controller.signal.aborted && controller.signal.reason !== 'timeout') return;
    clearBoard('Today’s game list could not be verified. Expired entries are withheld.');
    if (!state.game) down('The game list is unavailable. Read games again, or try the dated recording.');
  } finally {
    clearTimeout(deadline);
    if (state.boardAbort === controller) {
      state.boardAbort = null;
      if (!document.hidden && !verified) state.boardTimer = setTimeout(readBoard, delay);
    }
  }
}

async function copy(inputId, statusId) {
  const input = $(inputId);
  try {
    await navigator.clipboard.writeText(input.value);
    if (inputId === 'mcp-address') void track('copy_mcp');
    say(statusId, inputId === 'mcp-address' ? 'MCP address copied. Paste it in your AI app’s server settings.' : 'Link copied.');
  } catch {
    input.focus(); input.select();
    say(statusId, 'The address is selected. Copy it with your device’s copy command.');
  }
}

$('copy-mcp').addEventListener('click', () => copy('mcp-address', 'mcp-say'));
$('copy').addEventListener('click', () => copy('wire-url', 'copy-say'));
$('game-select').addEventListener('change', (event) => chooseGame(event.target.value));
$('retry-board').addEventListener('click', readBoard);
$('rb-retry').addEventListener('click', () => { if (replay) location.reload(); else if (state.key) openStream(); else readBoard(); });
$('pause-live').addEventListener('click', () => {
  if (!state.paused && (!state.game || !isFresh(state.game))) { down('Current game data is unavailable. Request a verified source read before pausing a snapshot.'); return; }
  state.paused = !state.paused;
  if (state.paused) closeStream(); else openStream();
  render();
});
for (const input of document.querySelectorAll('input[name="fmt"]')) input.addEventListener('change', () => {
  if (input.checked) { state.format = input.value; renderWire(); }
});

function startTick() {
  clearInterval(state.tick);
  if (!document.hidden) state.tick = setInterval(() => { if (state.game && !replay && !state.paused) render(); }, 1000);
}
document.addEventListener('visibilitychange', () => {
  if (document.hidden) {
    closeStream(); clearTimeout(state.boardTimer); clearTimeout(state.boardExpiry); clearTimeout(state.freshTimer); clearInterval(state.tick);
    state.boardAbort?.abort();
    if (replay) state.handle?.pause();
    state.connected = false;
    if (!replay && !state.paused && state.game) render();
  } else {
    startTick();
    if (replay) render(); else { readBoard(); if (state.key && !state.paused) openStream(); }
  }
});
window.addEventListener('pagehide', (event) => {
  closeStream(); clearTimeout(state.boardTimer); clearTimeout(state.boardExpiry); clearTimeout(state.freshTimer); clearInterval(state.tick); clearTimeout(state.scoreTimer);
  state.boardAbort?.abort();
  state.connected = false;
  if (!replay && !state.paused && state.game) render();
  if (event.persisted) state.handle?.pause(); else state.handle?.close();
});
window.addEventListener('pageshow', (event) => {
  if (!event.persisted || document.hidden) return;
  startTick();
  if (replay) render(); else { readBoard(); if (state.key && !state.paused && !state.stream) openStream(); }
});

if (replay) {
  const key = GAMES[replay];
  say('board-day', 'Recorded playback');
  say('board-status', 'A recorded game, not a live feed. The original read date stays on screen.');
  $('game-select').replaceChildren(Object.assign(el('option', null, replay === 'hockey' ? 'Recorded NHL game' : 'Recorded baseball game'), { value: key }));
  $('game-select').disabled = true;
  $('recording-link').href = replay === 'hockey' ? '?replay=baseball' : '?replay=hockey';
  say('recording-link', replay === 'hockey' ? 'Watch recorded baseball' : 'Watch a recorded goal');
  const at = params.has('at') ? Number(params.get('at')) : undefined;
  state.handle = openRecording(key, {
    state: (game) => showState(game),
    patch: (patch) => { const update = patched(state.game, patch); if (update) { state.game = update.state; render(update.fresh); } },
    error: () => down('This recording could not be read. Return to today’s games to try the live feeds.'),
  }, { still: still || reduced.matches, at });
  $('play').addEventListener('click', () => { if (state.handle.paused) state.handle.resume(); else state.handle.pause(); if (state.ctx) drawTransport(state.ctx, state.handle); });
  $('pace').addEventListener('click', () => { state.handle.setPace(state.handle.pace === 'fast' ? 'played' : 'fast'); if (state.ctx) drawTransport(state.ctx, state.handle); });
  $('restart').addEventListener('click', () => state.handle.restart());
  $('back').hidden = false; $('back').href = '/'; say('back', 'Today’s games');
} else { readBoard(); startTick(); }

let width = 0;
new ResizeObserver((entries) => {
  const next = Math.round(entries[0].contentRect.width);
  if (width && next !== width) state.surface?.redraw();
  width = next;
}).observe($('surface'));
