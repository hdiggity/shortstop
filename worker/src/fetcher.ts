// The only way a source is read: listed hosts, one honest user agent, robots.txt and the source's stated
// usage preferences, a time limit and a size limit. A refusal is an answer. Nothing here retries, and
// nothing changes a header to get past one.

import { NotFound, SourceDown } from './model.ts';
import { RobotsBook, headerRefuses, makeRobotsReader } from './robots.ts';
import type { SharedRobots } from './robots.ts';
import type { Fetched, Fetcher } from './model.ts';
import type { Sign } from './sign.ts';
import { PUSH_REFUSAL_S } from './push-refusals.ts';
import type { PushRefusals, PushRefusalKind } from './push-refusals.ts';
import { blockPage, retryAfterUntil, signInPage, signInUrl } from './source-refusal.ts';
import type { SourceRefusals } from './source-refusals.ts';
import { MAX_FRESH_MS } from './freshness.ts';
import { sourceLife } from './source-life.ts';

export const USER_AGENT = 'ShortstopBot/0.1 (+https://shortstop.sh/bot)';

const TIMEOUT_MS = 8_000;
const MAX_BYTES = 6 * 1024 * 1024;
const MAX_REDIRECTS = 3;
const PUSH_HEAD_BYTES = 32_768;
const REDIRECTS = new Set([301, 302, 303, 307, 308]);

/** Says whether a URL may be read. */
export type Allow = (url: URL) => boolean;

/** The real rule: https on the default port, no credentials, and a host on the adapter's list. */
export function allowHosts(hosts: string[]): Allow {
  const listed = new Set(hosts.map((host) => host.toLowerCase()));
  return (url) =>
    url.protocol === 'https:' && url.port === '' && url.username === '' && url.password === '' && listed.has(url.hostname);
}

export interface FetcherOptions {
  /** Replaces the host rule. Tests use it to reach a local server; nothing else should. */
  allow?: Allow;
  /** Replaces the 8 second limit, which covers the whole read: every redirect and the body. */
  timeoutMs?: number;
  /**
   * The robots.txt check, made before every address is read, redirects included. On by default with the
   * real host rule; off when a test swaps the rule for a local server, unless it hands in a book.
   */
  robots?: RobotsBook | null;
  /**
   * Where the book takes an origin's outcome first: the Reader's copy, which every Room and the Board share, so the
   * Worker reads one origin's robots.txt about once a day (robots.ts, readerRobots). None: the book reads alone.
   */
  sharedRobots?: SharedRobots;
  /**
   * Signs a request (Web Bot Auth, sign.ts): the headers for one address, asked for again on every hop, so a
   * redirect to another host is signed for that host. A signer that fails stops the read. robots.txt reads
   * are not signed. None: nothing is signed.
   */
  sign?: Sign;
  /** The engine's binding-only source refusal memory. An unavailable outcome stops this read. */
  sourceRefusals?: SourceRefusals;
}

export function makeFetcher(hosts: string[], options: FetcherOptions = {}): Fetcher {
  const allow = options.allow ?? allowHosts(hosts);
  const timeoutMs = options.timeoutMs ?? TIMEOUT_MS;
  const sign = options.sign;
  const robots =
    options.robots !== undefined
      ? options.robots
      : options.allow
        ? null
        : new RobotsBook(makeRobotsReader(allow, USER_AGENT, timeoutMs), Date.now, options.sharedRobots);

  return async (target) => {
    const first = parse(target);
    if (!first || !allow(first)) throw new SourceDown(`${first?.hostname ?? 'address'}: not on the host list`);
    let url: URL = first;
    const signal = AbortSignal.timeout(timeoutMs);

    for (let hop = 0; ; hop++) {
      const host = url.hostname;
      if (options.sourceRefusals) {
        let until: number | null;
        try { until = await options.sourceRefusals.check(url); }
        catch { throw new SourceDown(`${host}: the shared refusal store did not answer`); }
        if (until !== null) throw new SourceDown(`${host}: the shared reader holds a source refusal`);
      }
      const verdict = robots ? await robots.check(url) : null;
      if (verdict && !verdict.allowed) throw new SourceDown(`${host}: ${verdict.reason}`);
      const headers = await requestHeaders(url, sign);
      try {
        const startedAt = Date.now();
        const res = await fetch(url, { redirect: 'manual', signal, headers });
        const headersAt = Date.now();
        if (headersAt < startedAt) {
          void res.body?.cancel().catch(() => {});
          throw new SourceDown(`${host}: invalid source read time`);
        }
        const usage = headerRefuses(res.headers);
        let challenge = res.headers.has('cf-mitigated');
        let signIn = false;
        if (REDIRECTS.has(res.status)) {
          const destination = parse(res.headers.get('location') ?? '', url);
          signIn = !!destination && ['https:', 'http:'].includes(destination.protocol) && signInUrl(destination);
        }
        if (!usage && !challenge && res.status !== 429) {
          const head = await pushHead(res.clone(), signal);
          challenge = blockPage(head);
          signIn ||= signInPage(head, 'json');
        }
        const kind: PushRefusalKind | null = res.status === 429 ? 'rate-limit' : usage ? 'usage' : challenge ? 'challenge' :
          signIn ? 'sign-in' : [401, 403, 451].includes(res.status) ? 'http-refusal' : null;
        if (kind) {
          void res.body?.cancel().catch(() => {});
          if (options.sourceRefusals) {
            const now = Date.now();
            const until = kind === 'rate-limit' ? Math.max(retryAfterUntil(res.headers.get('retry-after'), now),
              usage || challenge ? now + PUSH_REFUSAL_S * 1000 : 0) : now + PUSH_REFUSAL_S * 1000;
            try { await options.sourceRefusals.hold(url, kind, Math.ceil((until - now) / 1000)); }
            catch { throw new SourceDown(`${host}: the shared refusal could not be saved`); }
          }
          throw new SourceDown(usage ? `${host}: ${usage}` : challenge ? `${host}: a challenge` : signIn ? `${host}: a sign-in page` : `${host} answered ${res.status}`);
        }

        if (REDIRECTS.has(res.status)) {
          await discard(res);
          // Every hop is held to the same list as the first address.
          const location = res.headers.get('location');
          const next: URL | null = location ? parse(location, url) : null;
          if (!next || !allow(next)) throw new SourceDown(`${host}: redirect off the host list`);
          if (hop === MAX_REDIRECTS) throw new SourceDown(`${host}: too many redirects`);
          url = next;
          continue;
        }
        if (res.status === 404) {
          await discard(res);
          throw new NotFound(`${host} answered 404`);
        }
        if (!res.ok) {
          await discard(res);
          throw new SourceDown(`${host} answered ${res.status}`);
        }

        const life = sourceLife(res.headers, MAX_FRESH_MS / 1000, MAX_FRESH_MS / 1000, Date.now(), headersAt, MAX_FRESH_MS / 1000);
        if (!life.usable || life.ttlS <= 0) {
          void res.body?.cancel().catch(() => {});
          throw new SourceDown(`${host}: expired source copy or no reusable freshness window`);
        }
        const data = await readJson(res, host);
        const receivedAt = Date.now();
        const after = sourceLife(res.headers, MAX_FRESH_MS / 1000, MAX_FRESH_MS / 1000, receivedAt, headersAt, MAX_FRESH_MS / 1000);
        if (!after.usable || after.ttlS <= 0) throw new SourceDown(`${host}: source copy expired during read`);
        const until = Math.floor(receivedAt + after.ttlS * 1000);
        const explicit = res.headers.has('expires') || /(?:^|,)\s*(?:s-maxage|max-age)\s*=/i.test(res.headers.get('cache-control') ?? '');
        // The source's poll floor can outlast our current-data window; never refetch around it.
        const pace = explicit ? sourceLife(res.headers, MAX_FRESH_MS / 1000, Number.MAX_SAFE_INTEGER / 1000, receivedAt, headersAt).ttlS : null;
        const age = res.headers.has('age') ? Number(res.headers.get('age')!.trim()) : null;
        return {
          data,
          received: new Date(receivedAt).toISOString(),
          freshUntil: new Date(until).toISOString(),
          maxAge: slowest(pace, verdict?.delay ?? null),
          minGap: verdict?.delay ?? null,
          age,
        } satisfies Fetched;
      } catch (err) {
        if (err instanceof NotFound || err instanceof SourceDown) throw err;
        // A network failure or the time limit. The cause stays out of the message.
        throw new SourceDown(`${host}: ${signal.aborted ? 'timed out' : 'no answer'}`);
      }
    }
  };
}

/**
 * A WebSocket the room only listens on, as the platform hands one over (Response.webSocket). Nothing is sent on it.
 */
export interface PushSocket {
  accept(): void;
  addEventListener(type: 'message', listener: (event: { data: unknown }) => void): void;
  addEventListener(type: 'close' | 'error', listener: () => void): void;
  close(code?: number, reason?: string): void;
}

/** Opens a source's push channel at one address, or throws SourceDown saying why it did not. */
export type Pusher = (url: string) => Promise<PushSocket>;

/** A source refused the channel. A room keeps that answer instead of reconnecting around it. */
export class PushRefused extends SourceDown {
  readonly until: number;
  constructor(message: string, until = Date.now() + PUSH_REFUSAL_S * 1000) {
    super(message);
    this.until = until;
  }
}

export interface PusherOptions extends FetcherOptions {
  /** The binding-only shared host refusal check. An unavailable store stops the connection, never bypasses it. */
  refusals?: PushRefusals;
}

/**
 * The only way a push channel is opened: held to the same rules as a read. A listed host, https on the default port,
 * robots.txt asked first, the one honest user agent and a signature, and a usage preference in the answer's headers
 * refuses. The platform does the WebSocket handshake for a fetch that asks for an upgrade; an answer that brings no
 * socket is inspected for a refusal within 32 KiB and the handshake deadline. A 429 pauses the whole host for
 * Retry-After, at least a minute. Nothing retries here; an accepted socket has no handshake timer left running.
 */
export function makePusher(hosts: string[], options: PusherOptions = {}): Pusher {
  const allow = options.allow ?? allowHosts(hosts);
  const timeoutMs = options.timeoutMs ?? TIMEOUT_MS;
  const robots =
    options.robots !== undefined
      ? options.robots
      : options.allow
        ? null
        : new RobotsBook(makeRobotsReader(allow, USER_AGENT, timeoutMs), Date.now, options.sharedRobots);
  let nextAt = 0;
  return async (target) => {
    const url = parse(target);
    if (!url || !allow(url)) throw new PushRefused(`${url?.hostname ?? 'address'}: not on the host list`);
    const host = url.hostname;
    if (options.refusals) {
      let until: number | null;
      try { until = await options.refusals.check(host); }
      catch { throw new SourceDown(`${host}: the shared refusal store did not answer`); }
      if (until !== null) throw new PushRefused(`${host}: the shared reader holds a push host refusal`, until);
    }
    const verdict = robots ? await robots.check(url) : null;
    if (verdict && !verdict.allowed) throw new SourceDown(`${host}: ${verdict.reason}`);
    if (Date.now() < nextAt) throw new SourceDown(`${host}: robots.txt delay has not passed`);
    const headers = await requestHeaders(url, options.sign);
    headers.set('upgrade', 'websocket');
    nextAt = Date.now() + (verdict?.delay ?? 0) * 1000;
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), timeoutMs);
    let res: Response & { webSocket?: PushSocket | null };
    try {
      // No redirect is followed: a channel that moves is not the one that was checked.
      res = await fetch(url, { redirect: 'manual', headers, signal: controller.signal });
      const socket = res.webSocket ?? null;
      const usage = headerRefuses(res.headers);
      let challenge = res.headers.has('cf-mitigated');
      let signIn = false;
      if (!socket || res.status !== 101 || usage || challenge) {
        if (socket) {
          try { socket.close(1000, 'refused'); } catch { /* Already closed. */ }
        }
        if (!usage && !challenge && res.status !== 429) {
          const head = await pushHead(res, controller.signal);
          challenge = blockPage(head);
          signIn = signInPage(head, 'json');
        } else void res.body?.cancel().catch(() => {});
        const refused = usage ?? (challenge ? 'a challenge' : signIn ? 'a sign-in page' : null);
        const reason = `${host}: ${refused ?? `the push channel answered ${res.status}`}`;
        if (!refused && res.status >= 500) throw new SourceDown(reason);
        const kind: PushRefusalKind | null = res.status === 429 ? 'rate-limit' : usage ? 'usage' : challenge ? 'challenge' :
          signIn ? 'sign-in' : [401, 403, 451].includes(res.status) ? 'http-refusal' : null;
        const now = Date.now();
        let until = res.status === 429 ? retryAfterUntil(res.headers.get('retry-after'), now) : now + PUSH_REFUSAL_S * 1000;
        if (refused) until = Math.max(until, now + PUSH_REFUSAL_S * 1000);
        if (kind && options.refusals) {
          try { until = await options.refusals.hold(host, kind, Math.ceil((until - now) / 1000)); }
          catch { throw new PushRefused(`${reason}; the shared hold could not be saved`, until); }
        }
        throw new PushRefused(reason, until);
      }
      try {
        socket.accept();
      } catch {
        try { socket.close(1000, 'not accepted'); } catch { /* Already closed. */ }
        throw new SourceDown(`${host}: push channel not accepted`);
      }
      return socket;
    } catch (err) {
      if (err instanceof SourceDown) throw err;
      throw new SourceDown(`${host}: ${controller.signal.aborted ? 'timed out' : 'no answer'}`);
    } finally {
      clearTimeout(timer);
    }
  };
}

/** A bounded handshake prefix. Cancellation of a cloned stream must never hold its refusal open. */
async function pushHead(res: Response, signal: AbortSignal): Promise<string> {
  if (!res.body) return '';
  const reader = res.body.getReader();
  const decoder = new TextDecoder();
  let abort = (): void => {};
  const deadline = new Promise<never>((_resolve, reject) => {
    abort = () => reject(new Error('handshake deadline'));
    if (signal.aborted) abort(); else signal.addEventListener('abort', abort, { once: true });
  });
  let head = '';
  let bytes = 0;
  try {
    while (bytes < PUSH_HEAD_BYTES) {
      const { done, value } = await Promise.race([reader.read(), deadline]);
      if (done) break;
      const part = value.subarray(0, PUSH_HEAD_BYTES - bytes);
      bytes += part.byteLength;
      head += decoder.decode(part, { stream: true });
      if (blockPage(head) || signInPage(head, 'json')) break;
    }
    return head + decoder.decode();
  } finally {
    signal.removeEventListener('abort', abort);
    void reader.cancel().catch(() => {});
  }
}

/** The user agent, what is asked for, and a signature for this address when there is a signer. */
async function requestHeaders(url: URL, sign: Sign | undefined): Promise<Headers> {
  let headers: Headers;
  try {
    headers = new Headers(sign ? await sign(url) : undefined);
  } catch {
    // Why it failed stays out of the message, as with every other failure here.
    throw new SourceDown(`${url.hostname}: request not signed`);
  }
  // Set last: a signature adds headers and never replaces these two.
  headers.set('user-agent', USER_AGENT);
  headers.set('accept', 'application/json');
  return headers;
}

function parse(address: string, base?: URL): URL | null {
  try {
    return new URL(address, base);
  } catch {
    return null;
  }
}

/** Lets go of a body nobody will read, so the connection is free again. */
async function discard(res: Response): Promise<void> {
  await res.body?.cancel().catch(() => {});
}

/** Reads the body up to the size limit and parses it. The limit counts bytes after decompression. */
async function readJson(res: Response, host: string): Promise<unknown> {
  const tooBig = new SourceDown(`${host}: body over the size limit`);
  if (Number(res.headers.get('content-length')) > MAX_BYTES) {
    await discard(res);
    throw tooBig;
  }
  if (!res.body) throw new SourceDown(`${host}: not JSON`);

  const reader = res.body.getReader();
  const decoder = new TextDecoder();
  let text = '';
  let bytes = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    bytes += value.byteLength;
    if (bytes > MAX_BYTES) {
      await reader.cancel().catch(() => {});
      throw tooBig;
    }
    text += decoder.decode(value, { stream: true });
  }
  text += decoder.decode();

  try {
    return JSON.parse(text);
  } catch {
    throw new SourceDown(`${host}: not JSON`);
  }
}

/** The longer of the source's two asks (its cache age, robots.txt's delay), in whole seconds, or null. */
function slowest(cacheAge: number | null, robotsDelay: number | null): number | null {
  const delay = robotsDelay === null ? null : Math.ceil(robotsDelay);
  if (cacheAge === null) return delay;
  return delay === null ? cacheAge : Math.max(cacheAge, delay);
}
