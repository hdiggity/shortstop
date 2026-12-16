// Binding-only refusal memory for the compiled live adapters. No public route or caller-chosen host.
import type { RobotsKeeper } from './robots.ts';
import { boundedJson, callRefusal, PUSH_REFUSAL_S, reply } from './push-refusals.ts';
import type { PushHold, PushRefusalKind } from './push-refusals.ts';
import { MAX_HOLD_UNTIL } from './source-refusal.ts';

export const SOURCE_HOSTS = ['api-web.nhle.com', 'statsapi.mlb.com'] as const;
export const SOURCE_URL_BYTES = 8192;
const ADDRESS = 'https://reader/source-refusal';
const MARKER = 'source-refusal-v1';
const KINDS = ['challenge', 'usage', 'http-refusal', 'sign-in', 'rate-limit'] as const;

export interface SourceRefusals {
  check(url: URL): Promise<number | null>;
  hold(url: URL, kind: PushRefusalKind, seconds: number): Promise<number>;
}

export interface SourceRefusalState {
  now(): number;
  held(key: string): PushHold | null;
  hold(key: string, value: PushHold): void;
  paused(host: string): PushHold | null;
  pause(host: string, until: number): void;
}

function sourceUrl(value: unknown, hosts: readonly string[]): URL | null {
  if (typeof value !== 'string' || value.length > SOURCE_URL_BYTES || /[\u0000-\u0020\u007f]/.test(value)) return null;
  try {
    const url = new URL(value);
    return url.protocol === 'https:' && !url.port && !url.username && !url.password && !url.hash
      && hosts.includes(url.hostname) && url.href === value ? url : null;
  } catch { return null; }
}

/** Storage keys never contain a long query, source argument or URL. */
export async function sourceAddressKey(url: URL): Promise<string> {
  const bytes = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(url.href));
  return `address:${Array.from(new Uint8Array(bytes), (n) => n.toString(16).padStart(2, '0')).join('')}`;
}

export async function handleSourceRefusal(request: Request, hosts: readonly string[], state: SourceRefusalState): Promise<Response> {
  if (request.url !== ADDRESS || request.headers.get('x-shortstop-internal') !== MARKER) return reply({ ok: false }, 403);
  if (request.method !== 'POST') return reply({ ok: false }, 405);
  if (request.headers.get('content-type')?.split(';')[0]?.trim().toLowerCase() !== 'application/json') return reply({ ok: false }, 400);
  let body: unknown;
  try { body = await boundedJson(request, SOURCE_URL_BYTES + 512); } catch { return reply({ ok: false }, 400); }
  if (!body || typeof body !== 'object' || Array.isArray(body)) return reply({ ok: false }, 400);
  const b = body as Record<string, unknown>;
  const url = sourceUrl(b.url, hosts);
  if (!url) return reply({ ok: false }, 400);
  if (b.op === 'check' ? Object.keys(b).some((key) => !['op', 'url'].includes(key)) :
      b.op !== 'hold' || Object.keys(b).some((key) => !['op', 'url', 'kind', 'seconds'].includes(key)) ||
      !KINDS.includes(b.kind as PushRefusalKind) || typeof b.seconds !== 'number' || !Number.isSafeInteger(b.seconds) ||
      b.seconds < (b.kind === 'rate-limit' ? 60 : 1) || b.seconds > (b.kind === 'rate-limit' ? MAX_HOLD_UNTIL : PUSH_REFUSAL_S)) return reply({ ok: false }, 400);
  try {
    const address = await sourceAddressKey(url);
    const wide = [state.held(`host:${url.hostname}`), state.paused(url.hostname)];
    const narrow = [state.held(address), state.held(`url:${url.href}`)];
    const holds = [...wide, ...narrow].filter((v) => v !== null);
    if (holds.some((v) => !Number.isSafeInteger(v.until) || v.until < 0 || v.until > MAX_HOLD_UNTIL)) throw new Error('invalid held pause');
    const longest = (values: Array<PushHold | null>) => values.reduce<PushHold | null>((held, value) => value && (!held || value.until > held.until) ? value : held, null);
    if (b.op === 'check') return reply({ ok: true, until: longest(holds)?.until ?? null });
    const now = state.now();
    if (!Number.isSafeInteger(now) || now < 0 || now > MAX_HOLD_UNTIL) throw new Error('invalid pause clock');
    const addressOnly = b.kind === 'http-refusal' || b.kind === 'sign-in';
    const until = Math.max(longest(addressOnly ? narrow : wide)?.until ?? 0, Math.min(MAX_HOLD_UNTIL, now + (b.seconds as number) * 1000));
    if (b.kind === 'rate-limit') state.pause(url.hostname, until);
    else {
      const key = addressOnly ? address : `host:${url.hostname}`;
      state.hold(key, { until, reason: `${url.hostname}: the source refused this read (${b.kind}); not asked again while held` });
    }
    return reply({ ok: true, until });
  } catch { return reply({ ok: false }, 503); }
}

export function readerSourceRefusals(reader: RobotsKeeper | undefined, hosts: readonly string[]): SourceRefusals | undefined {
  if (!reader) return undefined;
  const call = (url: URL, extra: Record<string, unknown>): Promise<number | null> => {
    if (!sourceUrl(url.href, hosts)) throw new Error('source refusal address is not listed');
    return callRefusal(reader, ADDRESS, MARKER, { ...extra, url: url.href });
  };
  return {
    check: (url) => call(url, { op: 'check' }),
    async hold(url, kind, seconds) {
      const until = await call(url, { op: 'hold', kind, seconds });
      if (until === null) throw new Error('source refusal store did not keep the refusal');
      return until;
    },
  };
}
