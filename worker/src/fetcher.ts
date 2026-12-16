// The only way a source is read: listed hosts, one honest user agent, robots.txt and the source's stated
// usage preferences, a time limit and a size limit. A refusal is an answer. Nothing here retries, and
// nothing changes a header to get past one.

import { NotFound, SourceDown } from './model.ts';
import { RobotsBook, headerRefuses, makeRobotsReader } from './robots.ts';
import type { SharedRobots } from './robots.ts';
import type { Fetched, Fetcher } from './model.ts';
import type { Sign } from './sign.ts';

export const USER_AGENT = 'ShortstopBot/0.1 (+https://shortstop.sh/bot)';

const TIMEOUT_MS = 8_000;
const MAX_BYTES = 6 * 1024 * 1024;
const MAX_REDIRECTS = 3;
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
      const verdict = robots ? await robots.check(url) : null;
      if (verdict && !verdict.allowed) throw new SourceDown(`${host}: ${verdict.reason}`);
      const headers = await requestHeaders(url, sign);
      try {
        const res = await fetch(url, { redirect: 'manual', signal, headers });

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

        const refused = headerRefuses(res.headers);
        if (refused) {
          await discard(res);
          throw new SourceDown(`${host}: ${refused}`);
        }

        const data = await readJson(res, host);
        return {
          data,
          received: new Date().toISOString(),
          maxAge: slowest(maxAge(res.headers.get('cache-control')), verdict?.delay ?? null),
          age: wholeSeconds(res.headers.get('age') ?? ''),
        } satisfies Fetched;
      } catch (err) {
        if (err instanceof NotFound || err instanceof SourceDown) throw err;
        // A network failure or the time limit. The cause stays out of the message.
        throw new SourceDown(`${host}: ${signal.aborted ? 'timed out' : 'no answer'}`);
      }
    }
  };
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

/** Seconds a shared reader may reuse the response: s-maxage when given, else max-age, else null. */
function maxAge(cacheControl: string | null): number | null {
  let shared: number | null = null;
  let own: number | null = null;
  for (const part of (cacheControl ?? '').toLowerCase().split(',')) {
    const [name = '', value = ''] = part.split('=');
    const seconds = wholeSeconds(value.trim().replace(/^"|"$/g, ''));
    if (name.trim() === 's-maxage') shared = seconds;
    if (name.trim() === 'max-age') own = seconds;
  }
  return shared ?? own;
}

/** The longer of the source's two asks (its cache age, robots.txt's delay), in whole seconds, or null. */
function slowest(cacheAge: number | null, robotsDelay: number | null): number | null {
  const delay = robotsDelay === null ? null : Math.ceil(robotsDelay);
  if (cacheAge === null) return delay;
  return delay === null ? cacheAge : Math.max(cacheAge, delay);
}

function wholeSeconds(value: string): number | null {
  return /^\d{1,9}$/.test(value.trim()) ? Number(value.trim()) : null;
}
