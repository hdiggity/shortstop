// The registry's call rules, ported from scripts/sources.mjs so the Worker builds exactly the address the script
// builds: a caller's value checked against its parameter's declared type (paramValue), the address of one call
// (callUrl), and the outline of a JSON value (shape). Two checks the script does not need are added here: the
// hosts a source may be read from (hostsOf), and that a built address kept its template's host and climbs no
// directory (builtUrlOk). Robots and usage rules are worker/src/robots.ts and are not ported; the one piece it
// lacks is the usage signals alone (signalsRefuse), for a documented API whose path robots.txt disallows, where
// judge() stops at the disallow and never reads the signals. worker/test/reader-rules.test.ts holds every
// function here to the script's results.

import { AGENT, parseRobots, prefsRefuse } from '../robots.ts';
import type { Prefs } from '../robots.ts';
import type { RegistryEndpoint, RegistryParam, RegistrySource } from '../mcp/types.ts';

/** The names in an address's {placeholders}, in order, repeats included. */
const placeholders = (url: string): string[] => [...url.matchAll(/\{([^{}]+)\}/g)].map((m) => m[1] ?? '');

/** A caller's value as it goes into the URL, or null when it does not pass the parameter's type. */
export function paramValue(p: RegistryParam, raw: unknown): string | null {
  const v = String(raw ?? '').trim();
  if (v.length === 0 || v.length > 120) return null;
  if (p.type === 'int') return /^\d{1,15}$/.test(v) ? v : null;
  if (p.type === 'year') return /^(18|19|20)\d{2}$/.test(v) ? v : null;
  if (p.type === 'slug') return /^[A-Za-z0-9][A-Za-z0-9._~-]{0,79}$/.test(v) ? v : null;
  if (p.type === 'enum') return Array.isArray(p.values) && p.values.includes(v) ? encodeURIComponent(v) : null;
  if (p.type === 'text') return /^[\p{L}\p{N} .,'&+:_-]{1,100}$/u.test(v) ? encodeURIComponent(v) : null;
  if (p.type === 'date') {
    const d = /^(\d{4})-(\d{2})-(\d{2})$/.exec(v);
    if (!d || Number.isNaN(Date.parse(`${v}T00:00:00Z`)) || new Date(`${v}T00:00:00Z`).toISOString().slice(0, 10) !== v) return null;
    const [, Y = '', M = '', D = ''] = d;
    return (p.format ?? 'YYYY-MM-DD').replace('YYYY', Y).replace('MM', M).replace('DD', D);
  }
  return null;
}

/**
 * The URL for one call, or the reason it cannot be made, in the script's words. There is no secrets branch: a
 * keyed source never reaches the Worker's reader, so a placeholder naming a key is always an error here.
 *
 * One difference from the script, on purpose: a parameter name is looked up as the endpoint's own property.
 * The script's `in` also finds names every object inherits (`constructor`, `__proto__`, `toString`) and lets a
 * caller's `constructor=1` through silently; here it is an unknown parameter. No manifest declares such a name.
 */
export function callUrl(
  src: RegistrySource,
  endpoint: string,
  given: Record<string, string>,
): { url: string; endpoint: RegistryEndpoint } | { error: string } {
  const callable = (src.endpoints ?? []).filter((e) => e.params !== undefined);
  const ep = callable.find((e) => e.name === endpoint);
  if (!ep) return { error: `no callable endpoint "${endpoint}": ${callable.map((e) => e.name).join(', ') || 'this source has none'}` };
  for (const name of Object.keys(given)) {
    if (!Object.hasOwn(ep.params, name)) {
      return { error: `unknown parameter "${name}": ${Object.keys(ep.params).join(', ') || 'this endpoint takes none'}` };
    }
  }
  let url = ep.url;
  for (const name of placeholders(ep.url)) {
    const p = Object.hasOwn(ep.params, name) ? ep.params[name] : undefined;
    if (!p) return { error: `this source needs the key ${name}, which this deployment does not have` };
    const raw = (Object.hasOwn(given, name) ? given[name] : undefined) ?? p.default;
    if (raw === undefined) {
      return { error: `missing parameter "${name}" (${p.type}${p.type === 'enum' ? `: ${(p.values ?? []).join(', ')}` : ''}), for example ${p.example}` };
    }
    const value = paramValue(p, raw);
    if (value === null) {
      const want = p.type === 'enum' ? `one of ${(p.values ?? []).join(', ')}` : p.type === 'date' ? 'a date as YYYY-MM-DD' : `a ${p.type}`;
      return { error: `parameter "${name}" must be ${want}, for example ${p.example}` };
    }
    url = url.split(`{${name}}`).join(value);
  }
  return { url, endpoint: ep };
}

/**
 * The outline of a JSON value: keys, types and array lengths, to a depth. What an agent needs to ask for a part.
 * Same results as the script's, except that a key named __proto__ is kept as a key (the script's assignment
 * would set the outline's prototype instead and drop it).
 */
export function shape(value: unknown, depth = 3): unknown {
  if (value === null) return 'null';
  if (Array.isArray(value)) {
    if (value.length === 0) return '[]';
    return depth <= 0 ? `[${value.length} items]` : [`${value.length} items, each like`, shape(value[0], depth - 1)];
  }
  if (typeof value === 'object') {
    const keys = Object.keys(value);
    if (depth <= 0) return `{${keys.length} keys}`;
    const out: Record<string, unknown> = {};
    for (const key of keys.slice(0, 40)) own(out, key, shape((value as Record<string, unknown>)[key], depth - 1));
    if (keys.length > 40) out['...'] = `${keys.length - 40} more keys`;
    return out;
  }
  return typeof value === 'string' && value.length > 40 ? `string(${value.length})` : value;
}

/** Sets a key as the object's own property, even __proto__. */
function own(target: Record<string, unknown>, key: string, value: unknown): void {
  Object.defineProperty(target, key, { value, enumerable: true, writable: true, configurable: true });
}

/**
 * The hosts a source may be read from: those of its endpoint addresses and of its homepage, lower case. An
 * address whose host holds a placeholder, credentials or a port gives none: the reader reads only https on the
 * default port (fetcher.ts allowHosts), and a host is never filled in from a value.
 */
export function hostsOf(src: RegistrySource): string[] {
  const hosts = new Set<string>();
  for (const address of [...(src.endpoints ?? []).map((e) => e.url), src.homepage]) {
    const host = hostOf(address);
    if (host) hosts.add(host);
  }
  return [...hosts];
}

function hostOf(address: unknown): string | null {
  if (typeof address !== 'string') return null;
  const authority = /^(?:https|wss):\/\/([^/?#\\]*)/i.exec(address)?.[1];
  if (authority === undefined || /[{}@%]/.test(authority)) return null;
  try {
    const url = new URL(address.replace(/^wss:/i, 'https:'));
    return url.port === '' && url.hostname !== '' ? url.hostname : null;
  } catch {
    return null;
  }
}

/**
 * Whether an address built from a template may be read: the same scheme and host as the template, and no '.'
 * or '..' segment in its path. The path is checked on the string, before new URL() would resolve the dots away
 * (it turns https://host/a/../b into https://host/b), in every spelling URL parsing treats as a dot (%2e) and
 * with a backslash counted as a slash, as URL parsing counts it. A space or a control character anywhere is
 * refused too, since URL parsing would drop a tab or a line break and join what is on either side.
 */
export function builtUrlOk(url: string, template: string): boolean {
  if (typeof url !== 'string' || typeof template !== 'string') return false;
  if (/[\u0000- \u007f]/.test(url)) return false;
  const built = parts(url);
  const base = parts(template);
  if (!built || !base) return false;
  if (built.scheme !== base.scheme || built.authority !== base.authority) return false;
  if (built.path.split(/[/\\]/).some(isDotSegment)) return false;
  let parsed: URL;
  let wanted: URL;
  try {
    parsed = new URL(url);
    wanted = new URL(template);
  } catch {
    return false;
  }
  return parsed.protocol === wanted.protocol && parsed.host === wanted.host && parsed.username === '' && parsed.password === '';
}

function parts(url: string): { scheme: string; authority: string; path: string } | null {
  const m = /^([a-z][a-z0-9+.-]*):\/\/([^/?#\\]*)([^?#]*)/i.exec(url);
  return m ? { scheme: (m[1] ?? '').toLowerCase(), authority: (m[2] ?? '').toLowerCase(), path: m[3] ?? '' } : null;
}

function isDotSegment(segment: string): boolean {
  const s = segment.replace(/%2e/gi, '.');
  return s === '.' || s === '..';
}

/**
 * What robots.txt's usage preferences refuse this reader on a path, or null: the script's
 * robotsSignals(text, path).refuses. The group that names the reader is the one followed, else the * group; the
 * longest matching line decides, a no winning a tie. Disallow and Allow lines are not read here.
 */
export function signalsRefuse(robotsText: string, path: string): string | null {
  const groups = parseRobots(String(robotsText ?? ''));
  const named = groups.filter((g) => g.agents.includes(AGENT));
  const lines = (named.length > 0 ? named : groups.filter((g) => g.agents.includes('*')))
    .flatMap((g) => g.signals)
    .filter((s) => s.pattern === '' || patternRegex(s.pattern).test(path));
  if (lines.length === 0) return null;
  const longest = Math.max(...lines.map((s) => s.pattern.length));
  const prefs: Prefs = {};
  for (const line of lines.filter((s) => s.pattern.length === longest)) {
    for (const [key, said] of Object.entries(line.prefs)) prefs[key] = prefs[key] === false ? false : said;
  }
  return prefsRefuse(prefs);
}

/** A robots.txt path pattern as a regular expression: * is any run, a final $ anchors. As robots.ts reads one. */
function patternRegex(pattern: string): RegExp {
  const anchored = pattern.endsWith('$');
  const body = (anchored ? pattern.slice(0, -1) : pattern).replace(/[.*+?^${}()|[\]\\]/g, '\\$&').replace(/\\\*/g, '.*');
  return new RegExp(`^${body}${anchored ? '$' : ''}`);
}
