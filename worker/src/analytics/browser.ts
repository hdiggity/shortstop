import { analyticsCollectionStatus, sendAnalyticsEvents } from './mixpanel.ts';
import type { AnalyticsEnv } from './mixpanel.ts';
import { WEB_ACTIONS, WEB_PAGES } from './schema.ts';
import type { AnalyticsEvent, AnalyticsTraffic } from './schema.ts';

export interface BrowserAnalyticsEnv extends AnalyticsEnv { ANALYTICS_TRAFFIC?: string }
const sessions = new Map<string, { until: number; count: number }>();
let minute = 0, count = 0;
const json = (body: unknown, status = 200): Response => new Response(JSON.stringify(body), {
  status, headers: { 'content-type': 'application/json', 'cache-control': 'no-store', 'x-content-type-options': 'nosniff' },
});
const allowed = (r: Request): boolean => r.headers.get('dnt') !== '1' && r.headers.get('sec-gpc') !== '1';
const originOkay = (r: Request): boolean => {
  const u = new URL(r.url), origin = r.headers.get('origin');
  return ['shortstop.sh', 'www.shortstop.sh', 'localhost', '127.0.0.1'].includes(u.hostname) &&
    (!origin || origin === u.origin) && !['cross-site', 'same-site'].includes(r.headers.get('sec-fetch-site') ?? '');
};
export function handleAnalyticsConfig(request: Request, env: BrowserAnalyticsEnv): Response {
  if (!['GET', 'HEAD'].includes(request.method)) return new Response(null, { status: 405, headers: { allow: 'GET, HEAD' } });
  const response = json({ enabled: allowed(request) && originOkay(request) && analyticsCollectionStatus(env).status === 'ready' });
  return request.method === 'HEAD' ? new Response(null, response) : response;
}
export async function handleAnalyticsEvent(request: Request, env: BrowserAnalyticsEnv, execution?: { waitUntil(work: Promise<unknown>): void }): Promise<Response> {
  if (request.method !== 'POST') return new Response(null, { status: 405, headers: { allow: 'POST', 'cache-control': 'no-store' } });
  if (!originOkay(request) || request.headers.get('origin') !== new URL(request.url).origin) return json({ error: 'origin_required' }, 403);
  if (!allowed(request) || analyticsCollectionStatus(env).status !== 'ready') return new Response(null, { status: 204, headers: { 'cache-control': 'no-store' } });
  if (request.headers.get('content-type')?.split(';')[0].trim() !== 'application/json') return json({ error: 'json_required' }, 415);
  if (Number(request.headers.get('content-length') ?? 0) > 512) return json({ error: 'too_large' }, 413);
  const reader = request.body?.getReader(); if (!reader) return json({ error: 'invalid_event' }, 400);
  let text = '', size = 0; const decoder = new TextDecoder();
  let timer: ReturnType<typeof setTimeout> | undefined;
  const deadline = new Promise<never>((_, reject) => { timer = setTimeout(() => { void reader.cancel().catch(() => {}); reject(new Error('body_timeout')); }, 2000); });
  try {
    for (;;) {
      const { done, value } = await Promise.race([reader.read(), deadline]); if (done) break;
      size += value.byteLength; if (size > 512) { void reader.cancel().catch(() => {}); return json({ error: 'too_large' }, 413); }
      text += decoder.decode(value, { stream: true });
    }
    text += decoder.decode();
  } catch { return json({ error: 'invalid_event' }, 400); }
  finally { clearTimeout(timer); reader.releaseLock(); }
  let body: Record<string, unknown>;
  try { body = JSON.parse(text); } catch { return json({ error: 'invalid_event' }, 400); }
  if (!body || typeof body !== 'object' || Array.isArray(body) || Object.keys(body).some(k => !['sessionId', 'action', 'page'].includes(k)) ||
      typeof body.sessionId !== 'string' || !/^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/.test(body.sessionId) ||
      !WEB_ACTIONS.includes(body.action as never) || !WEB_PAGES.includes(body.page as never) || body.page === 'other' || body.page === 'replay') return json({ error: 'invalid_event' }, 400);
  const now = Date.now(), currentMinute = Math.floor(now / 60000);
  if (minute !== currentMinute) { minute = currentMinute; count = 0; }
  for (const [id, state] of sessions) if (state.until <= now) sessions.delete(id);
  const session = sessions.get(body.sessionId) ?? { count: 0, until: now + 60000 };
  if (count >= 300 || session.count >= 30 || (!sessions.has(body.sessionId) && sessions.size >= 1000)) return json({ error: 'busy' }, 429);
  count++; session.count++; sessions.set(body.sessionId, session);
  let traffic: AnalyticsTraffic = env.ANALYTICS_TRAFFIC === 'production' ? 'production' : env.ANALYTICS_TRAFFIC === 'test' ? 'test' : 'internal';
  const hint = request.headers.get('x-shortstop-traffic');
  if (env.ANALYTICS_TRAFFIC === 'test' || hint === 'test') traffic = 'test';
  else if (hint === 'internal') traffic = 'internal';
  const event: AnalyticsEvent = { event: 'shortstop_web', distinctId: `w_${body.sessionId}`, identityKind: 'web_session',
    insertId: crypto.randomUUID(), time: now, traffic, properties: { action: body.action as typeof WEB_ACTIONS[number], page: body.page as typeof WEB_PAGES[number] } };
  if (execution) execution.waitUntil(sendAnalyticsEvents(env, [event]).catch(() => undefined));
  // Without a runtime lifetime hook no best-effort request is allowed to outlive its request.
  return new Response(null, { status: 204, headers: { 'cache-control': 'no-store' } });
}
