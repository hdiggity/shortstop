// Types for scripts/sources.mjs, which is plain JavaScript with none of its own. Tests import it to hold the
// Worker's ports (worker/src/reader/rules.ts) and its robots rules (worker/src/robots.ts) to the script's results;
// without these, `npm run check` fails with TS7016 under strict. Running the script needs none of this.

/** The one user agent every read sends. */
export const UA: string;

export interface Param {
  type: 'int' | 'year' | 'date' | 'slug' | 'enum' | 'text';
  values?: string[];
  format?: string;
  default?: string | number;
  example?: string | number;
  about?: string;
}

export interface Endpoint {
  name: string;
  url: string;
  format: string;
  about?: string;
  cadence_s?: number | null;
  params?: Record<string, Param>;
}

/** A caller's value as it goes into the URL, or null when it does not pass the parameter's type. */
export function paramValue(p: Param, raw: unknown): string | null;

/** The URL for one call, or the reason it cannot be made. Keys come from `secrets`, never from the caller. */
export function callUrl(
  m: { endpoints?: Endpoint[] },
  endpointName: string,
  given?: Record<string, string>,
  secrets?: Record<string, string>,
): { url: string; endpoint: Endpoint; error?: undefined } | { error: string; url?: undefined; endpoint?: undefined };

/** The outline of a JSON value: keys, types and array lengths, to a depth (3 by default). */
export function shape(v: unknown, depth?: number): unknown;

export type Prefs = Record<string, boolean>;
export function parsePrefs(text: string | null | undefined): Prefs;
export function prefsRefuse(prefs: Prefs): string | null;

export interface Visit {
  from: number;
  to: number;
  text: string;
}

/** The usage preferences robots.txt states for a path, and what they refuse this reader, if anything. */
export function robotsSignals(text: string, path: string, agent?: string): { prefs: Prefs; text: string; refuses: string | null };

/** What the file asks of a reader's pace: seconds between requests, and the UTC hours it may visit. */
export function robotsPace(text: string, agent?: string): { delay: number | null; visit: Visit | null };

/** Whether the file's Allow and Disallow lines let this reader read a path, with the pace it asks. */
export function robotsAllows(
  text: string,
  path: string,
  agent?: string,
): { allowed: boolean; rule: string; group: string; delay: number | null; visit: Visit | null };

/** The makers whose agents that fetch for a person's AI question a robots.txt refuses by name on a path. */
export function fetcherMakersRefusing(text: string, path: string): string[];

/** Whether a robots refusal is aimed at this reader rather than at every crawler. */
export function refusalAimed(robots: { aimed?: boolean; note?: string } | null | undefined): boolean;

/** A documented API refused only by the group for every crawler: its own documentation decides. */
export function apiExcepted(m: { access?: { basis?: string } }, robots: { verdict?: string; aimed?: boolean; note?: string } | null | undefined): boolean;

/** Reads a URL's robots.txt over the network and says what it allows. */
export function robotsVerdict(target: string): Promise<{
  url: string;
  verdict: 'allowed' | 'disallowed' | 'none' | 'unreachable';
  note: string;
  crawl_delay_s?: number;
  visit_time?: string;
  visit_now?: boolean;
  signals?: string;
}>;

/** Every problem with one manifest, in words; empty when it passes. */
export function validate(m: unknown, rel: string, cat: string, raw: string): string[];
