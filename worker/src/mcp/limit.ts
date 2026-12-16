// The per-client limit behind ctx.admit (docs/mcp.md): at most 60 tool calls a minute from one address, so one looping
// client cannot spend the Free plan's day of Durable Object requests alone, and at most 240 a minute from one IPv6
// /48, since whoever holds a /48 holds 65,536 /64s. It guards the objects and the sources, not the Worker's own request
// count: by the time it is asked, the Worker has already run.
//
// Anthropic's published outbound ranges are never limited per address, since every Claude user's connector calls
// come from them; nothing on the Free plan can tell those users apart. A request with no client address (a local
// run) is admitted. The counts are Cloudflare's rate-limiting bindings CALLS and CALLS_WIDE when they are bound, else
// this isolate's own counts with the same limits. Keys are addresses: they stay in memory and are never logged.

import type { McpEnv, RateLimit } from './types.ts';

/** Anthropic's outbound addresses (platform.claude.com, docs/en/api/ip-addresses). Connectors come from inside them. */
export const ANTHROPIC_RANGES: readonly string[] = Object.freeze(['160.79.104.0/21', '153.61.208.0/20']);
/** Calls admitted per key per window, the window, and the most keys the isolate's own count holds. */
export const LIMIT = 60;
/** Calls admitted per IPv6 /48 per window: four /64s at the full rate. */
export const WIDE_LIMIT = 240;
export const WINDOW_MS = 60_000;
export const MAX_KEYS = 10_000;

const OCTET = '(?:25[0-5]|2[0-4]\\d|1\\d\\d|[1-9]?\\d)';
const IPV4 = new RegExp(`^${OCTET}(?:\\.${OCTET}){3}$`);
const HEXTET = /^[0-9a-f]{1,4}$/;
const RAW_KEY_MAX = 64;

type Address = { v4: number } | { v6: number[] };

/** Dotted IPv4 as a 32-bit number, or null. */
function dotted(text: string): number | null {
  if (!IPV4.test(text)) return null;
  return text.split('.').reduce((n, part) => n * 256 + Number(part), 0);
}

/**
 * An address as IPv4 (a number) or IPv6 (eight 16-bit groups), or null when it is neither. IPv6 takes :: and a
 * dotted IPv4 tail, and loses a %zone. IPv4 written as IPv6 (::ffff:a.b.c.d, in any spelling) is IPv4.
 */
function parse(text: string): Address | null {
  const plain = text.trim().toLowerCase().replace(/%.*$/, '');
  if (!plain.includes(':')) {
    const v4 = dotted(plain);
    return v4 === null ? null : { v4 };
  }
  if (plain.length > 45) return null;
  const halves = plain.split('::');
  if (halves.length > 2) return null;
  // A dotted IPv4 part may only end the address.
  const groups = (part: string, ends: boolean): number[] | null => {
    if (part === '') return [];
    const out: number[] = [];
    const pieces = part.split(':');
    for (const [i, piece] of pieces.entries()) {
      if (ends && i === pieces.length - 1 && piece.includes('.')) {
        const v4 = dotted(piece);
        if (v4 === null) return null;
        out.push(Math.floor(v4 / 65_536), v4 % 65_536);
      } else if (HEXTET.test(piece)) {
        out.push(parseInt(piece, 16));
      } else {
        return null;
      }
    }
    return out;
  };
  const head = groups(halves[0], halves.length === 1);
  const tail = halves.length === 2 ? groups(halves[1], true) : [];
  if (head === null || tail === null) return null;
  let v6: number[];
  if (halves.length === 1) {
    if (head.length !== 8) return null;
    v6 = head;
  } else {
    const gap = 8 - head.length - tail.length;
    if (gap < 1) return null;
    v6 = [...head, ...new Array<number>(gap).fill(0), ...tail];
  }
  if (v6.slice(0, 5).every((group) => group === 0) && v6[5] === 0xffff) return { v4: v6[6] * 65_536 + v6[7] };
  return { v6 };
}

/** Whether an IPv4 address lies in one of the ranges (a.b.c.d/n). Anything that is not IPv4 is in none. */
export function inRanges(ip: string, ranges: readonly string[]): boolean {
  const parsed = parse(ip);
  if (parsed === null || !('v4' in parsed)) return false;
  const address = parsed.v4;
  return ranges.some((range) => {
    const [base = '', bits = ''] = range.split('/');
    const start = dotted(base);
    const n = Number(bits);
    if (start === null || !/^\d{1,2}$/.test(bits) || n > 32) return false;
    const size = 2 ** (32 - n);
    return Math.floor(address / size) === Math.floor(start / size);
  });
}

/**
 * What one client is counted by: an IPv4 address whole, an IPv6 address cut to its /64 (one home or one server
 * holds a whole /64), anything else as sent, at most 64 characters. Null when there is no address.
 */
export function clientKey(ip: string | null): string | null {
  if (ip === null || ip.trim() === '') return null;
  const parsed = parse(ip);
  if (parsed === null) return ip.trim().toLowerCase().slice(0, RAW_KEY_MAX);
  if ('v4' in parsed) return [24, 16, 8, 0].map((shift) => Math.floor(parsed.v4 / 2 ** shift) % 256).join('.');
  return `${parsed.v6.slice(0, 4).map((group) => group.toString(16)).join(':')}::/64`;
}

/**
 * The wider count an IPv6 client is also held to: its /48, the most one site is given, so one holder cannot spread
 * its calls over 65,536 /64s. Null for IPv4 (one address is already one key) and for what is not an address.
 */
export function wideKey(ip: string | null): string | null {
  if (ip === null || ip.trim() === '') return null;
  const parsed = parse(ip);
  if (parsed === null || 'v4' in parsed) return null;
  return `${parsed.v6.slice(0, 3).map((group) => group.toString(16)).join(':')}::/48`;
}

/** 16 hex characters of a key's SHA-256: the same key, the same tag, and no address in it. */
async function hashTag(key: string): Promise<string> {
  const digest = new Uint8Array(await crypto.subtle.digest('SHA-256', new TextEncoder().encode(key)));
  return [...digest.subarray(0, 8)].map((byte) => byte.toString(16).padStart(2, '0')).join('');
}

/**
 * A short tag for the client a request comes from, so a Durable Object can count one client's streams without
 * holding an address: its clientKey hashed, then for IPv6 a dash and its /48 hashed (`<16 hex>-<16 hex>`). Null
 * when there is no address.
 */
export async function clientTag(request: Request): Promise<string | null> {
  const ip = request.headers.get('cf-connecting-ip');
  const key = clientKey(ip);
  if (key === null) return null;
  const wide = wideKey(ip);
  return wide === null ? hashTag(key) : `${await hashTag(key)}-${await hashTag(wide)}`;
}

/**
 * The tag the Reader counts a caller's share of its budget by (reader.ts, LIMITS.callerPerMinute): clientTag, or
 * null for Anthropic's published ranges, whose one address carries every Claude user's calls, and for no address.
 */
export async function readerTag(request: Request): Promise<string | null> {
  const key = clientKey(request.headers.get('cf-connecting-ip'));
  if (key === null || inRanges(key, ANTHROPIC_RANGES)) return null;
  return clientTag(request);
}

/**
 * The isolate's own count: LIMIT calls per key in a window that starts at the key's first call. At most MAX_KEYS
 * keys are held; when full, windows that have ended go first, then the oldest window.
 */
export class CallCounts {
  // Insertion order is window-start order: a new window is deleted and set again, so it moves to the end.
  private readonly windows = new Map<string, { start: number; count: number }>();
  private readonly limit: number;
  private readonly windowMs: number;
  private readonly maxKeys: number;

  constructor(limit = LIMIT, windowMs = WINDOW_MS, maxKeys = MAX_KEYS) {
    this.limit = limit;
    this.windowMs = windowMs;
    this.maxKeys = maxKeys;
  }

  get size(): number {
    return this.windows.size;
  }

  admit(key: string, at: number): boolean {
    const held = this.windows.get(key);
    if (held && at - held.start < this.windowMs && at >= held.start) {
      if (held.count >= this.limit) return false;
      held.count += 1;
      return true;
    }
    this.windows.delete(key);
    this.makeRoom(at);
    this.windows.set(key, { start: at, count: 1 });
    return true;
  }

  clear(): void {
    this.windows.clear();
  }

  private makeRoom(at: number): void {
    if (this.windows.size < this.maxKeys) return;
    for (const [key, held] of this.windows) {
      if (at - held.start < this.windowMs || this.windows.size < this.maxKeys) break;
      this.windows.delete(key);
    }
    while (this.windows.size >= this.maxKeys) {
      const oldest = this.windows.keys().next().value;
      if (oldest === undefined) break;
      this.windows.delete(oldest);
    }
  }
}

// One count per isolate for each level, used when its binding is absent or fails.
const counts = new CallCounts();
const wideCounts = new CallCounts(WIDE_LIMIT);
let warned = false;

/** Forget the isolate's counts (tests). */
export function resetCounts(): void {
  counts.clear();
  wideCounts.clear();
  warned = false;
}

/** One level's answer: its binding when bound and sane, else the isolate's count. */
async function admitted(binding: RateLimit | undefined, own: CallCounts, key: string, at: () => number): Promise<boolean> {
  if (binding) {
    try {
      const out = await binding.limit({ key });
      if (typeof out?.success === 'boolean') return out.success;
    } catch {
      // falls through to the isolate's count
    }
    if (!warned) console.warn('rate limit: a binding failed; counting in this isolate instead');
    warned = true;
  }
  return own.admit(key, at());
}

/**
 * The admission check for one request: true when the client may make one more call. Asked once per tools/call and
 * once per new /api/ask, /api/sources or /api/source request. The client's own count goes first, so a call it is
 * refused never spends its /48's. Never throws.
 */
export function makeAdmit(env: McpEnv, request: Request, now: () => number): (tool: string) => Promise<boolean> {
  const ip = request.headers.get('cf-connecting-ip');
  return async () => {
    const key = clientKey(ip);
    if (key === null || inRanges(key, ANTHROPIC_RANGES)) return true;
    if (!(await admitted(env.CALLS, counts, key, now))) return false;
    const wide = wideKey(ip);
    return wide === null || admitted(env.CALLS_WIDE, wideCounts, wide, now);
  };
}
