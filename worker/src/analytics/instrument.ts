// Project only the final structured outcome. Question text, answers, citations and profile contents never leave here.
import type { Surface } from '../mcp/contracts.ts';
import type { ToolUsageCompletion } from '../mcp/types.ts';
import { createRequestAnalyticsId } from './identity.ts';
import { analyticsCollectionStatus, sendAnalyticsEvents } from './mixpanel.ts';
import type { AnalyticsEnv } from './mixpanel.ts';
import { ANALYTICS_TOOLS } from './schema.ts';
import type { AnalyticsEvent, AnalyticsTraffic, LookupProperties, ProfileProperties } from './schema.ts';

export interface AnalyticsExecutionContext { waitUntil(task: Promise<unknown>): void }
export interface InstrumentationEnv extends AnalyticsEnv { ANALYTICS_TRAFFIC?: string }
export interface UsageOptions {
  env: InstrumentationEnv;
  request: Request;
  surface: Surface;
  execution?: AnalyticsExecutionContext;
  caller?: { grantId: string } | null;
  /** The profile store serializes fresh consent/identity checks and delivery against deletion, opt-out and relinking. */
  connected?: (event: AnalyticsEvent, info: { grantId: string; started: number }) => Promise<unknown>;
}
interface InstrumentationDependencies { send?: typeof sendAnalyticsEvents }

const CURRENT_TYPES = ['feed', 'slate', 'plays', 'drawing', 'read', 'odds'] as const;
const NON_CURRENT_TOOLS = ['get_profile', 'set_profile', 'link_profile', 'delete_profile', 'observe_user_turn', 'find_sports_sources'] as const;
const ANSWER_TYPES = ['feed', 'slate', 'plays', 'drawing', 'sources', 'read', 'handoff', 'error', 'odds', 'profile'] as const;
const ASK_ROUTES = ['game', 'plays', 'slate', 'drawing', 'sources', 'refused', 'odds', 'read', 'next'] as const;
const ERROR_CODES = ['bad-argument', 'no-match', 'not-covered', 'source-down', 'busy', 'refused', 'sign-in'] as const;
const MEMORY_STATUSES = ['observed', 'context-only', 'paused', 'not-updated'] as const;
const object = (value: unknown): Record<string, unknown> | null =>
  value !== null && typeof value === 'object' && !Array.isArray(value) ? value as Record<string, unknown> : null;
const member = <T extends string>(value: unknown, choices: readonly T[]): value is T =>
  typeof value === 'string' && choices.includes(value as T);
const bounded = (value: unknown, max: number): value is number =>
  typeof value === 'number' && Number.isFinite(value) && value >= 0 && value <= max;
const time = (value: unknown, now: number): number | null => {
  const parsed = typeof value === 'string' ? Date.parse(value) : NaN;
  return Number.isFinite(parsed) && parsed > 0 && parsed <= now ? parsed : null;
};

/** Host names are aliases, never a client's arbitrary name, version, address or user agent. */
export function analyticsHost(surface: Pick<Surface, 'client' | 'chatgpt'>): LookupProperties['host'] {
  if (surface.chatgpt) return 'chatgpt';
  if (typeof surface.client !== 'string' || !surface.client.trim()) return 'unknown';
  const client = surface.client.trim().toLowerCase();
  if (['chatgpt', 'openai-chatgpt'].includes(client)) return 'chatgpt';
  if (['claude', 'claude-desktop', 'claude-code', 'claude-ai'].includes(client)) return 'claude';
  if (['codex', 'codex-mcp-client'].includes(client)) return 'codex';
  if (['gemini', 'gemini-cli-mcp-client'].includes(client)) return 'gemini';
  if (['cursor', 'cursor-mcp'].includes(client)) return 'cursor';
  if (['vscode', 'visual studio code', 'vscode-mcp'].includes(client)) return 'vscode';
  return 'other';
}

/** A route category contains none of the source/endpoint names or query parameters from a request. */
export function analyticsApiRoute(pathname: string): LookupProperties['api_route'] {
  if (pathname === '/api/ask') return 'ask';
  if (pathname === '/api/sources') return 'sources';
  if (/^\/api\/sources\/[^/]+$/.test(pathname)) return 'source_detail';
  if (/^\/api\/source\/[^/]+\/[^/]+$/.test(pathname)) return 'source_read';
  return undefined;
}

/** Deployments default to owner/internal traffic. A request can suppress production inclusion, never enable it. */
export function analyticsTraffic(env: InstrumentationEnv, request: Request): AnalyticsTraffic {
  if (env.ANALYTICS_TRAFFIC === 'test' || request.headers.get('x-shortstop-traffic') === 'test') return 'test';
  if (request.headers.get('x-shortstop-traffic') === 'internal') return 'internal';
  return env.ANALYTICS_TRAFFIC === 'production' ? 'production' : 'internal';
}

/** No configuration or lifetime extension means no task and no external request, including in direct Worker tests. */
export function createUsageObserver(options: UsageOptions, dependencies: InstrumentationDependencies = {}): ((completion: ToolUsageCompletion) => void) | undefined {
  const { env, request, surface, execution, caller, connected } = options;
  if (!execution || typeof execution.waitUntil !== 'function' || analyticsCollectionStatus(env).status !== 'ready'
    || request.headers.get('dnt') === '1' || request.headers.get('sec-gpc') === '1' || (caller && !connected)) return undefined;
  const pathname = new URL(request.url).pathname;
  const apiRoute = analyticsApiRoute(pathname);
  if (surface.route === 'mcp' ? request.method !== 'POST' || !['/mcp', '/mcp/'].includes(pathname) : request.method !== 'GET' || !apiRoute) return undefined;
  const traffic = analyticsTraffic(env, request);
  let queued: Array<{ event: AnalyticsEvent; started: number }> = [];
  let scheduled = false;
  return (completion) => {
    try {
      const properties = lookupProperties(completion, surface, caller != null, apiRoute);
      const event: AnalyticsEvent = {
        event: 'shortstop_request', distinctId: createRequestAnalyticsId(), insertId: crypto.randomUUID(),
        time: completion.finished, identityKind: 'request', traffic,
        properties,
      };
      queued.push({ event, started: completion.started });
      if (caller) {
        for (const profile of profileActions(completion, properties)) queued.push({
          event: { ...event, event: 'shortstop_profile', insertId: crypto.randomUUID(), properties: profile }, started: completion.started,
        });
      }
      if (scheduled) return;
      scheduled = true;
      // Start delivery only after waitUntil accepts the task. Connected events have no direct-send fallback.
      let registered = false;
      const task = Promise.resolve().then(async () => {
        const batch = queued;
        queued = [];
        scheduled = false;
        if (!registered) return;
        if (caller) {
          for (const item of batch) await connected!(item.event, { grantId: caller.grantId, started: item.started }).catch(() => {});
        } else await (dependencies.send ?? sendAnalyticsEvents)(env, batch.map((item) => item.event));
      }).catch(() => {});
      try { execution.waitUntil(task); registered = true; } catch { /* the response still succeeds */ }
    } catch { /* projection failures must not affect a source response */ }
  };
}

/** Completed learning/recall only. The store owns lifecycle changes such as links and connections. */
export function profileActions(completion: ToolUsageCompletion, lookup: LookupProperties): ProfileProperties[] {
  const sc = completion.result.structuredContent;
  const actions = new Set<ProfileProperties['action']>();
  const observation = object(sc.observation);
  if (completion.tool === 'observe_user_turn' && lookup.outcome === 'success' && observation?.enabled === true
    && observation.duplicate === false && bounded(observation.learned, 1000) && observation.learned > 0) actions.add('learn');
  const memory = object(completion.result._meta?.['shortstop/memory']);
  if (memory?.status === 'observed' && memory.duplicate === false && bounded(memory.learned, 1000) && memory.learned > 0) actions.add('learn');
  if (memory && member(memory.status, ['observed', 'context-only']) && memory.continued === true) actions.add('recall');
  return [...actions].map((action) => ({ action, surface: lookup.surface, host: lookup.host, outcome: 'success' }));
}

/** The input has already passed the same guard as the wire result; freshness is never inferred from cache reuse. */
export function lookupProperties(completion: ToolUsageCompletion, surface: Surface, connected: boolean, apiRoute?: LookupProperties['api_route']): LookupProperties {
  const sc = completion.result.structuredContent;
  const code = member(sc.error?.code, ERROR_CODES) ? sc.error.code : undefined;
  const failed = completion.result.isError === true || sc.type === 'error' || code !== undefined;
  const outcome: LookupProperties['outcome'] = code === 'busy' || code === 'refused' || code === 'sign-in' ? code : failed ? 'error' : 'success';
  const properties: LookupProperties = {
    surface: surface.route, tool: member(completion.tool, ANALYTICS_TOOLS) ? completion.tool : 'unknown',
    host: analyticsHost(surface), outcome,
    duration_ms: Math.min(600_000, Math.max(0, Math.round(completion.finished - completion.started))), connected,
  };
  if (Number.isSafeInteger(completion.status) && completion.status >= 100 && completion.status <= 599) properties.status = completion.status;
  if (apiRoute && surface.route === 'api') properties.api_route = apiRoute;
  if (code) properties.error_code = code;
  if (member(sc.type, ANSWER_TYPES)) properties.answer_type = sc.type;
  if (member(sc.route, ASK_ROUTES)) properties.ask_route = sc.route;
  if (typeof sc.answered === 'boolean') properties.answered = sc.answered;
  if (typeof sc.partial === 'boolean') properties.partial = sc.partial;
  if (Array.isArray(sc.missing)) properties.missing_count = Math.min(sc.missing.length, 1000);
  if (Array.isArray(sc.sources)) properties.source_count = Math.min(sc.sources.length, 1000);

  const current = member(sc.type, CURRENT_TYPES) || typeof sc.fresh_until === 'string';
  properties.freshness = failed ? member(completion.tool, NON_CURRENT_TOOLS) ? 'not_applicable' : 'unavailable' : current ? 'fresh' : 'not_applicable';
  if (!failed && current) {
    if (typeof sc.reusable === 'boolean') properties.reusable = sc.reusable;
    if (bounded(sc.cache_age_s, 86_400)) properties.cache_age_s = sc.cache_age_s;
    // The earliest actual successful read describes aggregate answers without emitting a source timestamp.
    let earliest = time(sc.as_of, completion.finished);
    for (const source of sc.sources.slice(0, 1000)) {
      const read = time(source.read_at, completion.finished);
      if (read !== null && (earliest === null || read < earliest)) earliest = read;
    }
    if (earliest !== null) {
      const age = (completion.finished - earliest) / 1000;
      if (bounded(age, 31_536_000)) properties.read_age_s = age;
    }
    const until = typeof sc.fresh_until === 'string' ? Date.parse(sc.fresh_until) : NaN;
    const remaining = (until - completion.finished) / 1000;
    if (bounded(remaining, 86_400)) properties.remaining_freshness_s = remaining;
    const lag = object(sc.lag);
    if (lag && member(lag.basis, ['event-wall', 'source-stamp', 'none', 'cache'])) {
      properties.lag_basis = lag.basis === 'event-wall' ? 'live' : lag.basis === 'source-stamp' ? 'source' : 'unknown';
      // Cache age is not source-publication lag. A null/unknown lag must stay unknown.
      if (lag.basis !== 'cache' && lag.basis !== 'none' && bounded(lag.seconds, 31_536_000)) properties.lag_s = lag.seconds;
    }
  }

  const memory = object(completion.result._meta?.['shortstop/memory']);
  if (memory) {
    if (member(memory.status, MEMORY_STATUSES)) properties.memory_status = memory.status;
    if (typeof memory.duplicate === 'boolean') properties.memory_duplicate = memory.duplicate;
    if (bounded(memory.learned, 1000) && Number.isSafeInteger(memory.learned)) properties.memory_learned = memory.learned;
    if (typeof memory.continued === 'boolean') properties.continued = memory.continued;
    if (typeof memory.context_updated === 'boolean') properties.context_updated = memory.context_updated;
  }
  return properties;
}
