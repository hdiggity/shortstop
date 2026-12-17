// Every outgoing field is rebuilt here. Never spread request bodies, answers or profiles into telemetry.
export const ANALYTICS_TOOLS = [
  'ask_sports', 'list_games', 'get_game', 'get_plays', 'show_game', 'find_sports_sources',
  'read_sports_source', 'get_odds', 'get_profile', 'set_profile', 'link_profile', 'delete_profile',
  'observe_user_turn', 'unknown',
] as const;
export const ANALYTICS_HOSTS = ['chatgpt', 'claude', 'codex', 'gemini', 'cursor', 'vscode', 'other', 'unknown'] as const;
export const ANALYTICS_OUTCOMES = ['success', 'error', 'refused', 'busy', 'sign-in'] as const;
export const ANALYTICS_FRESHNESS = ['fresh', 'expired', 'unavailable', 'not_applicable'] as const;
export const PROFILE_ACTIONS = ['create', 'connect', 'link', 'disconnect', 'learn', 'recall', 'clear', 'pause', 'resume', 'delete', 'optout', 'export'] as const;
export const WEB_ACTIONS = ['page_view', 'copy_mcp', 'install_open', 'connect_open', 'api_open', 'docs_open', 'theme_change', 'replay_start', 'replay_change', 'source_open'] as const;
export const WEB_PAGES = ['home', 'connect', 'api', 'docs', 'privacy', 'bot', 'replay', 'other'] as const;
const ERRORS = ['bad-argument', 'no-match', 'not-covered', 'source-down', 'busy', 'refused', 'sign-in', 'internal'] as const;
const ANSWER_TYPES = ['answer', 'game', 'games', 'slate', 'plays', 'feed', 'drawing', 'sources', 'source', 'read', 'handoff', 'odds', 'profile', 'observed', 'error', 'link', 'deleted', 'unknown'] as const;
const ASK_ROUTES = ['game', 'plays', 'slate', 'drawing', 'sources', 'refused', 'odds', 'read', 'next'] as const;
const MEMORY_STATUSES = ['observed', 'context-only', 'paused', 'not-updated'] as const;
export type AnalyticsTraffic = 'production' | 'internal' | 'test';
export type AnalyticsIdentityKind = 'request' | 'connected_profile' | 'web_session';
export interface LookupProperties {
  surface: 'mcp' | 'api';
  tool: typeof ANALYTICS_TOOLS[number];
  host: typeof ANALYTICS_HOSTS[number];
  outcome: typeof ANALYTICS_OUTCOMES[number];
  duration_ms: number;
  status?: number;
  connected?: boolean;
  api_route?: 'ask' | 'sources' | 'source_detail' | 'source_read';
  error_code?: typeof ERRORS[number];
  answer_type?: typeof ANSWER_TYPES[number];
  ask_route?: typeof ASK_ROUTES[number];
  answered?: boolean;
  partial?: boolean;
  missing_count?: number;
  source_count?: number;
  reusable?: boolean;
  cache_age_s?: number;
  freshness?: typeof ANALYTICS_FRESHNESS[number];
  read_age_s?: number;
  remaining_freshness_s?: number;
  lag_basis?: 'live' | 'source' | 'unknown';
  lag_s?: number;
  memory_status?: typeof MEMORY_STATUSES[number];
  memory_duplicate?: boolean;
  memory_learned?: number;
  continued?: boolean;
  context_updated?: boolean;
}
export interface ProfileProperties {
  action: typeof PROFILE_ACTIONS[number];
  surface: 'mcp' | 'api' | 'oauth';
  host: typeof ANALYTICS_HOSTS[number];
  outcome: typeof ANALYTICS_OUTCOMES[number];
}
export interface WebProperties {
  action: typeof WEB_ACTIONS[number];
  page: typeof WEB_PAGES[number];
}
interface EventBase {
  distinctId: string;
  insertId: string;
  /** Epoch milliseconds; converted to seconds exactly once at the vendor boundary. */
  time: number;
  identityKind: AnalyticsIdentityKind;
  traffic: AnalyticsTraffic;
}
export type AnalyticsEvent = EventBase & (
  | { event: 'shortstop_request'; properties: LookupProperties }
  | { event: 'shortstop_profile'; properties: ProfileProperties }
  | { event: 'shortstop_web'; properties: WebProperties }
);
export interface MixpanelEvent {
  event: AnalyticsEvent['event'];
  properties: Record<string, string | number | boolean> & {
    distinct_id: string; $insert_id: string; time: number; identity_kind: AnalyticsIdentityKind;
    traffic: AnalyticsTraffic; schema_version: 1; ip: 0;
  };
}
const member = <T extends string>(value: unknown, choices: readonly T[]): value is T =>
  typeof value === 'string' && choices.includes(value as T);
const object = (value: unknown): Record<string, unknown> | null =>
  value !== null && typeof value === 'object' && !Array.isArray(value) ? value as Record<string, unknown> : null;
const bounded = (value: unknown, max: number): value is number =>
  typeof value === 'number' && Number.isFinite(value) && value >= 0 && value <= max;
const UUID = '[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}';
const REQUEST_ID = new RegExp(`^r_${UUID}$`);
const WEB_ID = new RegExp(`^w_${UUID}$`);
export const PROFILE_ANALYTICS_ID = /^p_[0-9a-f]{64}$/;
const INSERT_ID = new RegExp(`^${UUID}$`);

export function validAnalyticsId(id: unknown, kind: AnalyticsIdentityKind): id is string {
  return typeof id === 'string' && (kind === 'request' ? REQUEST_ID : kind === 'web_session' ? WEB_ID : PROFILE_ANALYTICS_ID).test(id);
}

export function sanitizeAnalyticsEvent(input: unknown, now = Date.now()): MixpanelEvent | null {
  const e = object(input), p = object(e?.properties);
  if (!e || !p || !member(e.identityKind, ['request', 'connected_profile', 'web_session']) ||
      !validAnalyticsId(e.distinctId, e.identityKind) || typeof e.insertId !== 'string' || !INSERT_ID.test(e.insertId) ||
      !member(e.traffic, ['production', 'internal', 'test']) || !bounded(e.time, now + 5000) || e.time < 1) return null;
  const properties: MixpanelEvent['properties'] = {
    distinct_id: e.distinctId, $insert_id: e.insertId, time: Math.floor(e.time / 1000),
    identity_kind: e.identityKind, traffic: e.traffic, schema_version: 1, ip: 0,
  };
  if (e.event === 'shortstop_web') {
    if (e.identityKind !== 'web_session' || !member(p.action, WEB_ACTIONS) || !member(p.page, WEB_PAGES)) return null;
    properties.action = p.action;
    properties.page = p.page;
  } else if (e.event === 'shortstop_profile') {
    if (e.identityKind === 'web_session' || !member(p.action, PROFILE_ACTIONS) ||
        !member(p.surface, ['mcp', 'api', 'oauth']) || !member(p.host, ANALYTICS_HOSTS) || !member(p.outcome, ANALYTICS_OUTCOMES)) return null;
    properties.action = p.action;
    properties.surface = p.surface;
    properties.host = p.host;
    properties.outcome = p.outcome;
  } else if (e.event === 'shortstop_request') {
    if (e.identityKind === 'web_session' || !member(p.surface, ['mcp', 'api']) || !member(p.tool, ANALYTICS_TOOLS) ||
        !member(p.host, ANALYTICS_HOSTS) || !member(p.outcome, ANALYTICS_OUTCOMES) || !bounded(p.duration_ms, 600_000)) return null;
    for (const key of ['surface', 'tool', 'host', 'outcome'] as const) properties[key] = p[key] as string;
    properties.duration_ms = Math.round(p.duration_ms);
    const enums = { error_code: ERRORS, answer_type: ANSWER_TYPES, ask_route: ASK_ROUTES,
      freshness: ANALYTICS_FRESHNESS, lag_basis: ['live', 'source', 'unknown'], memory_status: MEMORY_STATUSES,
      api_route: ['ask', 'sources', 'source_detail', 'source_read'] };
    for (const [key, values] of Object.entries(enums)) if (member(p[key], values)) properties[key] = p[key];
    if (Number.isInteger(p.status) && bounded(p.status, 599) && p.status >= 100) properties.status = p.status;
    for (const key of ['answered', 'partial', 'reusable', 'memory_duplicate', 'continued', 'context_updated', 'connected']) {
      if (typeof p[key] === 'boolean') properties[key] = p[key];
    }
    for (const [key, max] of Object.entries({ missing_count: 1000, source_count: 1000, cache_age_s: 86400,
      read_age_s: 31_536_000, remaining_freshness_s: 86400, lag_s: 31_536_000, memory_learned: 1000 })) {
      if (bounded(p[key], max)) properties[key] = Math.round(p[key] * 1000) / 1000;
    }
  } else return null;
  return { event: e.event, properties };
}
