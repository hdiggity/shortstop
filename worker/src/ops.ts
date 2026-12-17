import type { AnalyticsEnv } from './analytics/mixpanel.ts';
import { getOpsReport } from './analytics/reports.ts';

export interface OpsEnv extends AnalyticsEnv {
  OPS_ACCESS_ISSUER?: string;
  OPS_ACCESS_AUDIENCES?: string;
  OPS_OWNER_EMAIL?: string;
}
type AccessJwk = { kty: 'RSA'; kid: string; n: string; e: string; alg?: string; use?: string; key_ops?: string[]; ext?: boolean };
type KeySet = { keys: AccessJwk[]; until: number };
const keys = new Map<string, KeySet>();
const pending = new Map<string, Promise<KeySet | null>>();
const json = (body: unknown, status = 200): Response => new Response(JSON.stringify(body), {
  status, headers: { 'content-type': 'application/json', 'cache-control': 'no-store', 'x-content-type-options': 'nosniff' },
});
const decode = (part: string): unknown => {
  if (!/^[A-Za-z0-9_-]+$/.test(part)) throw new Error('encoding');
  const bytes = Uint8Array.from(atob(part.replace(/-/g, '+').replace(/_/g, '/').padEnd(Math.ceil(part.length / 4) * 4, '=')), c => c.charCodeAt(0));
  return JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(bytes));
};
const object = (v: unknown): v is Record<string, unknown> => !!v && typeof v === 'object' && !Array.isArray(v);

async function loadKeys(issuer: string, now: number, fetcher: typeof fetch): Promise<KeySet | null> {
  const cached = keys.get(issuer);
  if (cached && cached.until > now) return cached;
  const current = pending.get(issuer);
  if (current) return current;
  let expired = false;
  const controller = new AbortController();
  let timer: ReturnType<typeof setTimeout> | undefined;
  const deadline = new Promise<null>(resolve => { timer = setTimeout(() => { expired = true; controller.abort(); resolve(null); }, 4000); });
  const operation = (async () => {
    try {
      const r = await fetcher(`${issuer}/cdn-cgi/access/certs`, { redirect: 'manual', signal: controller.signal, headers: { accept: 'application/json' } });
      if (!r.ok || Number(r.headers.get('content-length') ?? 0) > 65536) { void r.body?.cancel().catch(() => {}); return null; }
      const reader = r.body?.getReader();
      if (!reader) return null;
      const chunks: Uint8Array[] = []; let size = 0;
      try {
        for (;;) {
          const { done, value } = await reader.read(); if (done) break;
          size += value.byteLength;
          if (size > 65536) { await reader.cancel(); return null; }
          chunks.push(value);
        }
      } finally { reader.releaseLock(); }
      const all = new Uint8Array(size); let offset = 0;
      for (const chunk of chunks) { all.set(chunk, offset); offset += chunk.length; }
      const value: unknown = JSON.parse(new TextDecoder().decode(all));
      if (!object(value) || !Array.isArray(value.keys) || value.keys.length > 32) return null;
      const valid = value.keys.filter((key): key is AccessJwk => object(key) && key.kty === 'RSA' &&
        typeof key.kid === 'string' && key.kid.length <= 200 && typeof key.n === 'string' && typeof key.e === 'string' &&
        (key.alg === undefined || key.alg === 'RS256') && (key.use === undefined || key.use === 'sig'));
      const result = { keys: valid, until: now + 10 * 60_000 };
      if (keys.size >= 4 && !keys.has(issuer)) keys.delete(keys.keys().next().value!);
      if (expired) return null;
      keys.set(issuer, result); return result;
    } catch { return null; }
  })();
  const work = Promise.race([operation, deadline]).finally(() => clearTimeout(timer));
  pending.set(issuer, work);
  try { return await work; } finally { pending.delete(issuer); }
}

/** Verify the edge assertion again before exposing operator data. Static Assets do not pass ctx.access. */
export async function isOpsOwner(request: Request, env: OpsEnv, deps: { fetch?: typeof fetch; now?: () => number } = {}): Promise<boolean> {
  if (env.MIXPANEL_TRANSPORT_READY !== 'true') return false;
  const issuer = env.OPS_ACCESS_ISSUER;
  const audiences = env.OPS_ACCESS_AUDIENCES?.split(',').map(v => v.trim()).filter(Boolean) ?? [];
  const owner = env.OPS_OWNER_EMAIL?.trim().toLowerCase();
  if (!issuer || !/^https:\/\/[a-z0-9-]+\.cloudflareaccess\.com$/.test(issuer) ||
      audiences.length < 1 || audiences.length > 4 || audiences.some(v => !/^[a-f0-9]{64}$/.test(v)) ||
      !owner || owner.length > 254 || !/^[^\s@]+@[^\s@]+$/.test(owner)) return false;
  const token = request.headers.get('cf-access-jwt-assertion');
  if (!token || token.length > 16384) return false;
  try {
    const parts = token.split('.'); if (parts.length !== 3) return false;
    const header = decode(parts[0]), claims = decode(parts[1]);
    if (!object(header) || header.alg !== 'RS256' || typeof header.kid !== 'string' || header.kid.length > 200 ||
        header.crit !== undefined || !object(claims)) return false;
    const nowMs = (deps.now ?? Date.now)(), now = nowMs / 1000;
    const aud = Array.isArray(claims.aud) ? claims.aud : [claims.aud];
    if (claims.iss !== issuer || !aud.some(v => typeof v === 'string' && audiences.includes(v)) ||
        typeof claims.exp !== 'number' || !Number.isFinite(claims.exp) || claims.exp <= now ||
        (claims.nbf !== undefined && (typeof claims.nbf !== 'number' || !Number.isFinite(claims.nbf) || claims.nbf > now)) ||
        (claims.iat !== undefined && (typeof claims.iat !== 'number' || !Number.isFinite(claims.iat) || claims.iat > now + 30)) ||
        typeof claims.email !== 'string' || claims.email.toLowerCase() !== owner) return false;
    const set = await loadKeys(issuer, nowMs, deps.fetch ?? fetch);
    const jwk = set?.keys.find(k => k.kid === header.kid);
    if (!jwk || !/^[A-Za-z0-9_-]+$/.test(parts[2])) return false;
    const key = await crypto.subtle.importKey('jwk', jwk, { name: 'RSASSA-PKCS1-v1_5', hash: 'SHA-256' }, false, ['verify']);
    const signature = Uint8Array.from(atob(parts[2].replace(/-/g, '+').replace(/_/g, '/').padEnd(Math.ceil(parts[2].length / 4) * 4, '=')), c => c.charCodeAt(0));
    return await crypto.subtle.verify('RSASSA-PKCS1-v1_5', key, signature, new TextEncoder().encode(`${parts[0]}.${parts[1]}`));
  } catch { return false; }
}

export async function handleOps(request: Request, env: OpsEnv): Promise<Response> {
  if (!['GET', 'HEAD'].includes(request.method)) return new Response(null, { status: 405, headers: { allow: 'GET, HEAD', 'cache-control': 'no-store' } });
  if (env.MIXPANEL_TRANSPORT_READY !== 'true') return json({ error: 'analytics_transport_not_configured' }, 503);
  if (!await isOpsOwner(request, env)) return json({ error: 'owner_access_required' }, 403);
  const url = new URL(request.url), period = url.searchParams.get('period') ?? '7d', scope = url.searchParams.get('scope') ?? 'internal';
  if (!['7d', '30d'].includes(period) || !['internal', 'production', 'all'].includes(scope) ||
      url.searchParams.getAll('period').length > 1 || url.searchParams.getAll('scope').length > 1 ||
      [...url.searchParams.keys()].some(k => !['period', 'scope'].includes(k))) return json({ error: 'invalid_report_range' }, 400);
  if (request.method === 'HEAD') return new Response(null, { headers: { 'cache-control': 'no-store' } });
  return json(await getOpsReport(env, { period: period as '7d' | '30d', scope: scope as 'internal' | 'production' | 'all' }));
}
