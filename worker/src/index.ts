// The front door. It only routes: every read of a source and every parse of what comes back
// happens in a Durable Object, so a request costs this Worker a few string checks. The same
// checks and objects are open to code inside the Worker, as data, in engine.ts.

import { adapters } from './adapters/index.ts';
import { FORMATS, ask, boardOf, roomOf } from './engine.ts';
import type { Env } from './engine.ts';
import { SSE_HEADERS, badDate, badFormat, findGame, methodNotAllowed, notFound, slateDateOk, unavailable } from './http.ts';

export { Board } from './board.ts';
export { Room } from './room.ts';
export type { Env } from './engine.ts';

const GAME = /^\/api\/game\/([^/]+)(?:\/(events|stream))?$/;

export default {
  async fetch(request: Request, env: Env): Promise<Response> {
    const url = new URL(request.url);
    // Static files are served before this Worker runs. What is left outside /api/ is a missing page.
    if (!url.pathname.startsWith('/api/')) return env.ASSETS.fetch(request);
    if (request.method !== 'GET' && request.method !== 'HEAD') return methodNotAllowed();
    const head = request.method === 'HEAD';
    try {
      const res = await route(url, env, head);
      if (!head) return res;
      await res.body?.cancel();
      return new Response(null, { status: res.status, headers: res.headers });
    } catch (err) {
      // A Durable Object could not be reached or failed. The reason goes to the log, never into the answer.
      console.error('route failed:', err instanceof Error ? err.message : 'unknown error');
      return unavailable();
    }
  },
};

async function route(url: URL, env: Env, head: boolean): Promise<Response> {
  const board = boardOf(env);
  if (url.pathname === '/api/health') return board.fetch('https://board/health');
  if (url.pathname === '/api/board') {
    const date = url.searchParams.get('date');
    if (date === null) return board.fetch('https://board/slate');
    return slateDateOk(date, Date.now()) ? board.fetch(`https://board/slate?date=${date}`) : badDate();
  }

  const [, key, view = 'state'] = GAME.exec(url.pathname) ?? [];
  // A key is taken only when its shape, adapter, league and id all check out, and the board has listed it.
  // Anything else stops here: no room is made for it and no source is asked about it.
  if (key === undefined || !findGame(key, adapters)) return notFound();
  const format = view === 'state' ? url.searchParams.get('format') : null;
  if (format !== null && !FORMATS.has(format)) return badFormat();
  if (!(await roomOf(env, key))) return notFound();

  // A HEAD request must not hold a stream open.
  if (view === 'stream' && head) return new Response(null, { headers: SSE_HEADERS });
  return ask(env, key, view === 'events' || view === 'stream' ? view : 'state', format ?? undefined);
}
