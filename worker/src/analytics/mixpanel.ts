import { analyticsIdentityKey } from './identity.ts';
import { PROFILE_ANALYTICS_ID, sanitizeAnalyticsEvent } from './schema.ts';
import type { AnalyticsEvent } from './schema.ts';

export interface AnalyticsEnv {
  ANALYTICS_ENABLED?: string;
  ANALYTICS_PROFILE_ENABLED?: string;
  ANALYTICS_PRIVACY_READY?: string;
  ANALYTICS_ID_KEY?: string;
  MIXPANEL_REGION?: string;
  /** Operator-set only after the deployed outbound path requires hybrid TLS, not merely supports it. */
  MIXPANEL_TRANSPORT_READY?: string;
  MIXPANEL_PROJECT_ID?: string;
  MIXPANEL_WORKSPACE_ID?: string;
  MIXPANEL_PROJECT_TIMEZONE?: string;
  MIXPANEL_PROJECT_TOKEN?: string;
  MIXPANEL_INGEST_USERNAME?: string;
  MIXPANEL_INGEST_SECRET?: string;
  MIXPANEL_QUERY_USERNAME?: string;
  MIXPANEL_QUERY_SECRET?: string;
  MIXPANEL_GDPR_TOKEN?: string;
  /** Saved ordered funnels; no API caller can supply a report ID or URL. */
  MIXPANEL_WEBSITE_FUNNEL_ID?: string;
  MIXPANEL_PROFILE_FUNNEL_ID?: string;
}
export type MixpanelRegion = 'us' | 'eu' | 'in';
export const MIXPANEL_HOSTS = {
  us: { ingest: 'https://api.mixpanel.com', query: 'https://mixpanel.com', privacy: 'https://mixpanel.com' },
  eu: { ingest: 'https://api-eu.mixpanel.com', query: 'https://eu.mixpanel.com', privacy: 'https://eu.mixpanel.com' },
  in: { ingest: 'https://api-in.mixpanel.com', query: 'https://in.mixpanel.com', privacy: 'https://in.mixpanel.com' },
} as const;
export type SetupStatus = 'disabled' | 'not_configured' | 'ready';
export interface Capability { status: SetupStatus; missing: string[] }
export interface AnalyticsDependencies { fetch?: typeof fetch; now?: () => number }
export type VendorFailure = 'timeout' | 'network' | 'auth' | 'rate_limited' | 'http' | 'invalid_response' | 'response_too_large';
export type VendorReply = { ok: true; status: number; data: unknown } | { ok: false; status: number | null; reason: VendorFailure; importedRecords?: number };
const region = (env: AnalyticsEnv): MixpanelRegion | null =>
  env.MIXPANEL_REGION === 'us' || env.MIXPANEL_REGION === 'eu' || env.MIXPANEL_REGION === 'in' ? env.MIXPANEL_REGION : null;
const positiveId = (value: unknown): value is string => typeof value === 'string' && /^[1-9][0-9]{0,15}$/.test(value);
const secret = (value: unknown): value is string => typeof value === 'string' && value.length >= 1 && value.length <= 2048 && !/[\r\n\u0000]/.test(value);
const username = (value: unknown): value is string => secret(value) && !value.includes(':');
const object = (value: unknown): value is Record<string, unknown> => value !== null && typeof value === 'object' && !Array.isArray(value);
const missingBase = (env: AnalyticsEnv): string[] => [
  ...(env.MIXPANEL_TRANSPORT_READY !== 'true' ? ['hybrid_transport_verification'] : []),
  ...(!region(env) ? ['region'] : []), ...(!positiveId(env.MIXPANEL_PROJECT_ID) ? ['project_id'] : []),
  ...(env.MIXPANEL_WORKSPACE_ID && !positiveId(env.MIXPANEL_WORKSPACE_ID) ? ['workspace_id'] : []),
];

export function analyticsCollectionStatus(env: AnalyticsEnv): Capability {
  if (env.ANALYTICS_ENABLED !== 'true') return { status: 'disabled', missing: [] };
  const tokenAuth = username(env.MIXPANEL_PROJECT_TOKEN);
  const missing = [...missingBase(env), ...(!tokenAuth && !username(env.MIXPANEL_INGEST_USERNAME) ? ['ingest_username_or_project_token'] : []),
    ...(!tokenAuth && !secret(env.MIXPANEL_INGEST_SECRET) ? ['ingest_secret_or_project_token'] : [])];
  return { status: missing.length ? 'not_configured' : 'ready', missing };
}

export function analyticsReportingStatus(env: AnalyticsEnv): Capability {
  const missing = [...missingBase(env), ...(!username(env.MIXPANEL_QUERY_USERNAME) ? ['query_username'] : []),
    ...(!secret(env.MIXPANEL_QUERY_SECRET) ? ['query_secret'] : []), ...(env.MIXPANEL_PROJECT_TIMEZONE !== 'UTC' ? ['project_timezone_utc'] : [])];
  return { status: missing.length ? 'not_configured' : 'ready', missing };
}

export function analyticsPrivacyStatus(env: AnalyticsEnv): Capability {
  const missing = [...missingBase(env), ...(!secret(env.MIXPANEL_PROJECT_TOKEN) ? ['project_token'] : []),
    ...(!secret(env.MIXPANEL_GDPR_TOKEN) ? ['gdpr_token'] : [])];
  return { status: missing.length ? 'not_configured' : 'ready', missing };
}

export function analyticsProfileStatus(env: AnalyticsEnv): Capability {
  if (env.ANALYTICS_PROFILE_ENABLED !== 'true') return { status: 'disabled', missing: [] };
  const missing = [...analyticsPrivacyStatus(env).missing, ...(!analyticsIdentityKey(env.ANALYTICS_ID_KEY) ? ['identity_key'] : []),
    ...(env.ANALYTICS_PRIVACY_READY !== 'true' ? ['privacy_workflow'] : [])];
  return { status: missing.length ? 'not_configured' : 'ready', missing };
}

function basic(user: string, password: string): string {
  const bytes = new TextEncoder().encode(`${user}:${password}`);
  return `Basic ${btoa(Array.from(bytes, b => String.fromCharCode(b)).join(''))}`;
}

// Includes headers, streaming body, parsing and a hard wall-clock bound, even if a fetcher ignores abort.
async function boundedJson(url: URL, init: RequestInit, deps: AnalyticsDependencies, timeoutMs: number, maxBytes: number): Promise<VendorReply> {
  const controller = new AbortController();
  let timer: ReturnType<typeof setTimeout> | undefined;
  const expired = new Promise<VendorReply>(resolve => {
    timer = setTimeout(() => { controller.abort(); resolve({ ok: false, status: null, reason: 'timeout' }); }, timeoutMs);
  });
  const operation = (async (): Promise<VendorReply> => {
    try {
      // Manual works at the deployed Workers compatibility date. Every3xx fails below; never follow it.
      const response = await (deps.fetch ?? fetch)(url, { ...init, redirect: 'manual', credentials: 'omit', signal: controller.signal });
      if (!response.ok && response.status !== 400) {
        await response.body?.cancel().catch(() => {});
        return { ok: false, status: response.status, reason: response.status === 401 || response.status === 403 ? 'auth'
          : response.status === 429 ? 'rate_limited' : 'http' };
      }
      const reader = response.body?.getReader();
      if (!reader) return { ok: false, status: response.status, reason: 'invalid_response' };
      const decoder = new TextDecoder('utf-8', { fatal: true });
      let bytes = 0, body = '';
      try {
        while (true) {
          const chunk = await reader.read();
          if (chunk.done) break;
          bytes += chunk.value.byteLength;
          if (bytes > maxBytes) { await reader.cancel().catch(() => {}); return { ok: false, status: response.status, reason: 'response_too_large' }; }
          body += decoder.decode(chunk.value, { stream: true });
        }
        body += decoder.decode();
        const data: unknown = JSON.parse(body);
        if (!response.ok) {
          // Strict import may accept valid rows in a 400 batch; retain only its numeric acknowledgement.
          const imported = object(data) && data.code === 400 && typeof data.num_records_imported === 'number' &&
            Number.isSafeInteger(data.num_records_imported) && data.num_records_imported >= 0 && data.num_records_imported <= 25
            ? data.num_records_imported : undefined;
          return { ok: false, status: response.status, reason: 'http', ...(imported === undefined ? {} : { importedRecords: imported }) };
        }
        return { ok: true, status: response.status, data };
      } catch { return { ok: false, status: response.status, reason: 'invalid_response' }; }
      finally { reader.releaseLock(); }
    } catch { return { ok: false, status: null, reason: controller.signal.aborted ? 'timeout' : 'network' }; }
  })();
  try { return await Promise.race([operation, expired]); }
  finally { clearTimeout(timer); }
}

export interface DeliveryResult {
  status: 'sent' | 'disabled' | 'not_configured' | 'invalid' | 'busy' | 'failed';
  accepted: number;
  dropped: number;
  attempts: number;
  reason: VendorFailure | 'invalid_event' | 'batch_limit' | 'profile_privacy' | null;
}
let delivering = 0;
export async function sendAnalyticsEvents(env: AnalyticsEnv, events: readonly AnalyticsEvent[], deps: AnalyticsDependencies = {}): Promise<DeliveryResult> {
  const result = (status: DeliveryResult['status'], reason: DeliveryResult['reason'] = null, attempts = 0, accepted = 0): DeliveryResult =>
    ({ status, reason, attempts, accepted, dropped: events.length - accepted });
  const setup = analyticsCollectionStatus(env);
  if (setup.status !== 'ready') return result(setup.status);
  if (events.length < 1 || events.length > 25) return result('invalid', 'batch_limit');
  if (delivering >= 4) return result('busy');
  const now = (deps.now ?? Date.now)();
  const safe = events.map(event => sanitizeAnalyticsEvent(event, now));
  if (safe.some(event => event === null)) return result('invalid', 'invalid_event');
  if (safe.some(event => event?.properties.identity_kind === 'connected_profile') && analyticsProfileStatus(env).status !== 'ready') {
    return result('invalid', 'profile_privacy');
  }
  const body = JSON.stringify(safe);
  if (new TextEncoder().encode(body).byteLength > 32768) return result('invalid', 'batch_limit');
  const url = new URL('/import', MIXPANEL_HOSTS[region(env)!].ingest);
  url.searchParams.set('strict', '1');
  const tokenAuth = username(env.MIXPANEL_PROJECT_TOKEN);
  // /import selects token authentication only when project_id is absent. It grants ingestion, not admin/query access.
  if (!tokenAuth) url.searchParams.set('project_id', env.MIXPANEL_PROJECT_ID!);
  url.searchParams.set('ip', '0');
  const headers = { authorization: tokenAuth ? basic(env.MIXPANEL_PROJECT_TOKEN!, '') : basic(env.MIXPANEL_INGEST_USERNAME!, env.MIXPANEL_INGEST_SECRET!),
    'content-type': 'application/json', accept: 'application/json' };
  delivering++;
  try {
    for (let attempt = 1; attempt <= 2; attempt++) {
      const reply = await boundedJson(url, { method: 'POST', headers, body }, deps, 700, 8192);
      if (reply.ok) {
        return object(reply.data) && reply.data.code === 200 && reply.data.status === 'OK' && reply.data.num_records_imported === safe.length
          ? result('sent', null, attempt, safe.length) : result('failed', 'invalid_response', attempt);
      }
      if (attempt === 1 && (reply.status === 429 || reply.status === 502 || reply.status === 503)) {
        await new Promise(resolve => setTimeout(resolve, 80));
        continue;
      }
      return result('failed', reply.reason, attempt, reply.importedRecords !== undefined && reply.importedRecords <= safe.length ? reply.importedRecords : 0);
    }
    return result('failed', 'http', 2);
  } catch { return result('failed', 'network'); }
  finally { delivering--; }
}

export type QueryEndpoint = 'segmentation' | 'segmentation/average' | 'retention' | 'funnels' | 'insights';
let querying = 0;
const queryWaiters: Array<{ resolve(allowed: boolean): void; timer: ReturnType<typeof setTimeout> }> = [];
async function acquireQuery(): Promise<boolean> {
  if (querying < 4) { querying++; return true; }
  if (queryWaiters.length >= 8) return false;
  return new Promise(resolve => {
    const waiter = { resolve, timer: setTimeout(() => {
      const index = queryWaiters.indexOf(waiter);
      if (index >= 0) queryWaiters.splice(index, 1);
      resolve(false);
    }, 1000) };
    queryWaiters.push(waiter);
  });
}
function releaseQuery(): void {
  const waiter = queryWaiters.shift();
  if (waiter) { clearTimeout(waiter.timer); waiter.resolve(true); }
  else querying--;
}
export async function queryMixpanel(env: AnalyticsEnv, endpoint: QueryEndpoint, parameters: Readonly<Record<string, string>>, deps: AnalyticsDependencies = {}): Promise<VendorReply> {
  if (analyticsReportingStatus(env).status !== 'ready') return { ok: false, status: null, reason: 'auth' };
  // Keep the path closed even for a caller compiled without TypeScript.
  if (!['segmentation', 'segmentation/average', 'retention', 'funnels', 'insights'].includes(endpoint)) return { ok: false, status: null, reason: 'http' };
  const url = new URL(`/api/query/${endpoint}`, MIXPANEL_HOSTS[region(env)!].query);
  for (const [key, value] of Object.entries(parameters)) url.searchParams.set(key, value);
  url.searchParams.set('project_id', env.MIXPANEL_PROJECT_ID!);
  if (env.MIXPANEL_WORKSPACE_ID) url.searchParams.set('workspace_id', env.MIXPANEL_WORKSPACE_ID);
  if (!await acquireQuery()) return { ok: false, status: null, reason: 'rate_limited' };
  try {
    return await boundedJson(url, { method: 'GET', headers: { authorization: basic(env.MIXPANEL_QUERY_USERNAME!, env.MIXPANEL_QUERY_SECRET!), accept: 'application/json' } }, deps, 4000, 524288);
  } finally { releaseQuery(); }
}

export type PrivacyKind = 'deletion' | 'retrieval';
export type PrivacyJobState = 'PENDING' | 'STAGING' | 'STARTED' | 'SUCCESS' | 'FAILURE' | 'REVOKED' | 'NOT_FOUND' | 'UNKNOWN';
export interface PrivacyJob { trackingId: string; state: PrivacyJobState }
export type PrivacyReply = { ok: true; jobs: PrivacyJob[] } | { ok: false; reason: 'not_configured' | 'invalid' | VendorFailure };
const JOB_ID = /^[A-Za-z0-9-]{1,80}$/;
const JOB_STATES: readonly string[] = ['PENDING', 'STAGING', 'STARTED', 'SUCCESS', 'FAILURE', 'REVOKED', 'NOT_FOUND', 'UNKNOWN'];
function privacyUrl(env: AnalyticsEnv, kind: PrivacyKind, trackingId?: string): URL {
  const noun = kind === 'deletion' ? 'data-deletions' : 'data-retrievals';
  const url = new URL(`/api/app/${noun}/v3.0/${trackingId ? `${trackingId}/` : ''}`, MIXPANEL_HOSTS[region(env)!].privacy);
  url.searchParams.set('token', env.MIXPANEL_PROJECT_TOKEN!);
  return url;
}
export async function submitAnalyticsPrivacyJob(env: AnalyticsEnv, kind: PrivacyKind, ids: readonly string[], deps: AnalyticsDependencies = {}): Promise<PrivacyReply> {
  if (analyticsPrivacyStatus(env).status !== 'ready') return { ok: false, reason: 'not_configured' };
  if (!['deletion', 'retrieval'].includes(kind) || ids.length < 1 || ids.length > 100 ||
      ids.some(id => !PROFILE_ANALYTICS_ID.test(id)) || new Set(ids).size !== ids.length) return { ok: false, reason: 'invalid' };
  const reply = await boundedJson(privacyUrl(env, kind), {
    method: 'POST', headers: { authorization: `Bearer ${env.MIXPANEL_GDPR_TOKEN!}`, 'content-type': 'application/json', accept: 'application/json' },
    body: JSON.stringify({ compliance_type: 'GDPR', distinct_ids: ids }),
  }, deps, 4000, 32768);
  if (!reply.ok) return { ok: false, reason: reply.reason };
  if (!object(reply.data) || reply.data.status !== 'ok' || !Array.isArray(reply.data.results)) return { ok: false, reason: 'invalid_response' };
  const jobs: PrivacyJob[] = [];
  for (const row of reply.data.results) {
    if (!object(row) || typeof row.tracking_id !== 'string' || !JOB_ID.test(row.tracking_id) ||
        typeof row.status !== 'string' || !JOB_STATES.includes(row.status) ||
        (row.project_id !== undefined && String(row.project_id) !== env.MIXPANEL_PROJECT_ID) ||
        (row.distinct_ids !== undefined && (!Array.isArray(row.distinct_ids) || row.distinct_ids.length < 1 ||
          row.distinct_ids.some(id => typeof id !== 'string' || !ids.includes(id))))) return { ok: false, reason: 'invalid_response' };
    jobs.push({ trackingId: row.tracking_id, state: row.status as PrivacyJobState });
  }
  return jobs.length >= 1 && jobs.length <= ids.length ? { ok: true, jobs } : { ok: false, reason: 'invalid_response' };
}
export async function checkAnalyticsPrivacyJob(env: AnalyticsEnv, kind: PrivacyKind, trackingId: string, deps: AnalyticsDependencies = {}): Promise<PrivacyReply> {
  if (analyticsPrivacyStatus(env).status !== 'ready') return { ok: false, reason: 'not_configured' };
  if (!['deletion', 'retrieval'].includes(kind) || !JOB_ID.test(trackingId)) return { ok: false, reason: 'invalid' };
  const reply = await boundedJson(privacyUrl(env, kind, trackingId), {
    method: 'GET', headers: { authorization: `Bearer ${env.MIXPANEL_GDPR_TOKEN!}`, accept: 'application/json' },
  }, deps, 4000, 32768);
  if (!reply.ok) return { ok: false, reason: reply.reason };
  if (!object(reply.data) || reply.data.status !== 'ok' || !object(reply.data.results) ||
      typeof reply.data.results.status !== 'string' || !JOB_STATES.includes(reply.data.results.status) ||
      (reply.data.results.tracking_id !== undefined && reply.data.results.tracking_id !== trackingId) ||
      (reply.data.results.project_id !== undefined && String(reply.data.results.project_id) !== env.MIXPANEL_PROJECT_ID)) return { ok: false, reason: 'invalid_response' };
  return { ok: true, jobs: [{ trackingId, state: reply.data.results.status as PrivacyJobState }] };
}
