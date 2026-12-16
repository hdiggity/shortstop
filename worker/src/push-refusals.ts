// The Reader binding is the capability boundary. This protocol has no public Worker route and no shared secret:
// only the engine holding that binding can call it. The marker is a protocol version, not authentication.
import type { RobotsKeeper } from './robots.ts';
import { MAX_HOLD_UNTIL } from './source-refusal.ts';

export const PUSH_HOSTS = ['ws.statsapi.mlb.com'] as const;
export const PUSH_REFUSAL_S = 86_400;
const ADDRESS = 'https://reader/push-refusal';
const MARKER = 'push-refusal-v1';
const MAX_BODY = 1024;
const TIMEOUT_MS = 2000;
const KINDS = ['challenge', 'usage', 'http-refusal', 'sign-in', 'rate-limit'] as const;
export type PushRefusalKind = (typeof KINDS)[number];

export interface PushHold {
  until: number;
  reason: string;
}

/** These callbacks reach the Reader's existing host refusal memory and durable store. */
export interface PushRefusalState {
  now(): number;
  held(host: string): PushHold | null;
  hold(host: string, value: PushHold): void;
}

export interface PushRefusals {
  check(host: string): Promise<number | null>;
  hold(host: string, kind: PushRefusalKind, seconds: number): Promise<number>;
}

/** Narrow internal handler. No URL, free-text reason, source id or unconstrained duration is accepted. */
export async function handlePushRefusal(request: Request, hosts: readonly string[], state: PushRefusalState): Promise<Response> {
  if (request.url !== ADDRESS || request.headers.get('x-shortstop-internal') !== MARKER) return reply({ ok: false }, 403);
  if (request.method !== 'POST') return reply({ ok: false }, 405);
  if (request.headers.get('content-type')?.split(';')[0]?.trim().toLowerCase() !== 'application/json') return reply({ ok: false }, 400);
  let body: unknown;
  try { body = await boundedJson(request); } catch { return reply({ ok: false }, 400); }
  if (!body || typeof body !== 'object' || Array.isArray(body)) return reply({ ok: false }, 400);
  const b = body as Record<string, unknown>;
  if (!hostOf(b.host, hosts)) return reply({ ok: false }, 400);
  const host = b.host as string;
  if (b.op === 'check') {
    if (Object.keys(b).some((key) => key !== 'op' && key !== 'host')) return reply({ ok: false }, 400);
    try { return reply({ ok: true, until: state.held(host)?.until ?? null }); }
    catch { return reply({ ok: false }, 503); }
  }
  if (b.op !== 'hold' || Object.keys(b).some((key) => !['op', 'host', 'kind', 'seconds'].includes(key)) ||
      !KINDS.includes(b.kind as PushRefusalKind) || typeof b.seconds !== 'number' ||
      !Number.isSafeInteger(b.seconds) || b.seconds < (b.kind === 'rate-limit' ? 60 : 1) ||
      b.seconds > (b.kind === 'rate-limit' ? MAX_HOLD_UNTIL : PUSH_REFUSAL_S)) return reply({ ok: false }, 400);
  try {
    const previous = state.held(host);
    if (previous && (!Number.isSafeInteger(previous.until) || previous.until < 0 || previous.until > MAX_HOLD_UNTIL)) throw new Error('invalid held pause');
    const now = state.now();
    if (!Number.isSafeInteger(now) || now < 0 || now > MAX_HOLD_UNTIL) throw new Error('invalid pause clock');
    const until = Math.max(previous?.until ?? 0, Math.min(MAX_HOLD_UNTIL, now + b.seconds * 1000));
    const value = previous && previous.until === until ? previous : {
      until,
      reason: `${host}: the push host refused a channel (${b.kind}); not asked again while held`,
    };
    state.hold(host, value);
    return reply({ ok: true, until });
  } catch { return reply({ ok: false }, 503); }
}

/** A missing or invalid answer fails closed: the caller must not fall back to asking the source directly. */
export function readerPushRefusals(reader: RobotsKeeper | undefined, hosts: readonly string[]): PushRefusals | undefined {
  if (!reader) return undefined;
  const call = (body: Record<string, unknown>): Promise<number | null> => {
    if (!hostOf(body.host, hosts)) throw new Error('push refusal host is not listed');
    return callRefusal(reader, ADDRESS, MARKER, body);
  };
  return {
    check: (host) => call({ op: 'check', host }),
    async hold(host, kind, seconds) {
      const until = await call({ op: 'hold', host, kind, seconds });
      if (until === null) throw new Error('push refusal store did not keep the refusal');
      return until;
    },
  };
}

/** Both internal refusal protocols require the same bounded, fail-closed outcome. */
export async function callRefusal(reader: RobotsKeeper, address: string, marker: string, body: Record<string, unknown>): Promise<number | null> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    const outcome = async (): Promise<number | null> => {
      const response = await reader.getByName('reader').fetch(address, {
        method: 'POST',
        headers: { 'content-type': 'application/json', 'x-shortstop-internal': marker },
        body: JSON.stringify(body),
      });
      if (!response.ok) throw new Error('refusal store unavailable');
      const got = await boundedJson(response) as { ok?: unknown; until?: unknown } | null;
      if (!got || got.ok !== true || (got.until !== null &&
          (typeof got.until !== 'number' || !Number.isSafeInteger(got.until) || got.until < 0 ||
           got.until > MAX_HOLD_UNTIL))) throw new Error('refusal store gave no outcome');
      return typeof got.until === 'number' && got.until > Date.now() ? got.until : null;
    };
    return await Promise.race([
      outcome(),
      new Promise<never>((_resolve, reject) => { timer = setTimeout(() => reject(new Error('refusal store did not answer')), TIMEOUT_MS); }),
    ]);
  } finally { if (timer !== undefined) clearTimeout(timer); }
}

function hostOf(value: unknown, hosts: readonly string[]): value is string {
  if (typeof value !== 'string' || value.length > 253 || !/^[a-z0-9.-]+$/.test(value) || !hosts.includes(value)) return false;
  try {
    const url = new URL(`https://${value}`);
    return url.hostname === value && url.origin === `https://${value}` && url.pathname === '/';
  } catch { return false; }
}

export async function boundedJson(value: Request | Response, limit = MAX_BODY): Promise<unknown> {
  if (Number(value.headers.get('content-length')) > limit || !value.body) {
    void value.body?.cancel().catch(() => {});
    throw new Error('push refusal body is not bounded JSON');
  }
  const reader = value.body.getReader();
  const decoder = new TextDecoder('utf-8', { fatal: true });
  let text = '';
  let bytes = 0;
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      bytes += value.byteLength;
      if (bytes > limit) throw new Error('push refusal body is too large');
      text += decoder.decode(value, { stream: true });
    }
    return JSON.parse(text + decoder.decode());
  } finally { void reader.cancel().catch(() => {}); }
}

export function reply(value: unknown, status = 200): Response {
  return new Response(JSON.stringify(value), { status, headers: { 'content-type': 'application/json', 'cache-control': 'no-store' } });
}
