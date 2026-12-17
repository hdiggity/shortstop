import { analyticsCollectionStatus, analyticsPrivacyStatus, analyticsProfileStatus, analyticsReportingStatus, MIXPANEL_HOSTS, queryMixpanel } from './mixpanel.ts';
import type { AnalyticsDependencies, AnalyticsEnv, MixpanelRegion, VendorFailure, VendorReply } from './mixpanel.ts';
import { ANALYTICS_FRESHNESS, ANALYTICS_HOSTS, ANALYTICS_OUTCOMES, ANALYTICS_TOOLS, PROFILE_ACTIONS } from './schema.ts';

export type OpsPeriod = '7d' | '30d';
export type OpsScope = 'production' | 'internal' | 'all';
export interface Metric { key: string; label: string; value: number | null; unit: 'count' | 'percent' | 'ms'; denominator: number | null; definition: string }
export interface DailyVolume { date: string; requests: number }
export interface Breakdown { dimension: 'tool' | 'surface' | 'host' | 'outcome' | 'freshness'; items: Array<{ key: string; count: number }> }
export interface Funnel { identity: 'web_session' | 'connected_profile'; steps: Array<{ key: string; label: string; count: number }>; conversionPercent: number | null; definition: string }
export interface Retention { identity: 'connected_profile'; cohortRange: { from: string; to: string }; cohorts: Array<{ date: string; size: number; day1: number | null; day7: number | null; day30: number | null }>; definition: string }
export type SectionReason = 'collection_disabled' | 'reporting_not_configured' | 'profile_analytics_disabled' | 'funnel_not_configured' |
  'delivery_health_not_persisted' | 'query_budget' | 'query_failed' | 'invalid_response' | VendorFailure;
export interface OpsSection<T> { status: 'ready' | 'not_configured' | 'unavailable'; data: T | null; reason: SectionReason | null }
export interface OpsReport {
  schemaVersion: 1;
  status: 'ready' | 'partial' | 'disabled' | 'not_configured' | 'unavailable';
  period: OpsPeriod;
  scope: OpsScope;
  range: { from: string; to: string; timezone: 'UTC' };
  queriedAt: string;
  /** Only a vendor-supplied compute time qualifies; retrieval time is not source freshness. */
  sourceUpdatedAt: string | null;
  validUntil: string | null;
  sections: {
    overview: OpsSection<Metric[]>; daily: OpsSection<DailyVolume[]>; breakdowns: OpsSection<Breakdown[]>;
    websiteFunnel: OpsSection<Funnel>; profileFunnel: OpsSection<Funnel>; retention: OpsSection<Retention>;
    quality: OpsSection<Metric[]>; context: OpsSection<Metric[]>; delivery: OpsSection<Metric[]>;
  };
  setup: { collection: 'disabled' | 'not_configured' | 'ready'; reporting: 'not_configured' | 'ready'; privacy: 'not_configured' | 'ready'; missing: string[] };
  mixpanelUrl: string | null;
}
const ready = <T>(data: T): OpsSection<T> => ({ status: 'ready', data, reason: null });
const absent = <T>(reason: SectionReason): OpsSection<T> => ({ status: 'not_configured', data: null, reason });
const failed = <T>(reason: SectionReason): OpsSection<T> => ({ status: 'unavailable', data: null, reason });
const obj = (value: unknown): Record<string, unknown> | null =>
  value !== null && typeof value === 'object' && !Array.isArray(value) ? value as Record<string, unknown> : null;
const count = (value: unknown): value is number => typeof value === 'number' && Number.isSafeInteger(value) && value >= 0;
const num = (value: unknown): value is number => typeof value === 'number' && Number.isFinite(value) && value >= 0;
const DATE = /^\d{4}-\d{2}-\d{2}$/;
const ratio = (n: number, d: number): number | null => d > 0 ? Math.round(n / d * 10000) / 100 : null;
const metric = (key: string, label: string, value: number | null, unit: Metric['unit'], definition: string, denominator: number | null = null): Metric =>
  ({ key, label, value, unit, denominator, definition });
type Series = Record<string, Record<string, number>>;
function seriesOf(reply: VendorReply, labels: readonly string[], from: string, to: string): Series | null {
  if (!reply.ok) return null;
  const data = obj(obj(reply.data)?.data), values = obj(data?.values);
  if (!data || !values || !Array.isArray(data.series) || data.series.length > 31 || Object.keys(values).length > labels.length + 2) return null;
  if (data.series.some(date => typeof date !== 'string' || !DATE.test(date) || date < from || date > to)) return null;
  const safe: Series = Object.create(null) as Series;
  for (const [label, raw] of Object.entries(values)) {
    // Vendor result names are also untrusted; unknown values never become UI labels.
    if (!labels.includes(label) && label !== 'undefined' && label !== '(not set)') return null;
    const daily = obj(raw);
    if (!daily || Object.keys(daily).length > 31) return null;
    safe[label] = Object.create(null) as Record<string, number>;
    for (const [date, n] of Object.entries(daily)) {
      if (!DATE.test(date) || date < from || date > to || !count(n)) return null;
      safe[label][date] = n;
    }
  }
  return safe;
}
const sum = (series: Series, label?: string): number => label === undefined
  ? Object.values(series).reduce((total, dates) => total + Object.values(dates).reduce((n, x) => n + x, 0), 0)
  : Object.values(series[label] ?? {}).reduce((n, x) => n + x, 0);
const reason = (reply: VendorReply): SectionReason => reply.ok ? 'invalid_response' : reply.reason;
const scopeFilter = (scope: OpsScope): string => scope === 'all'
  ? '(properties["traffic"] == "production" or properties["traffic"] == "internal")'
  : `properties["traffic"] == "${scope}"`;
const combine = (a: string, b: string): string => `(${a}) and (${b})`;
const dimensions = { tool: ANALYTICS_TOOLS, surface: ['mcp', 'api'], host: ANALYTICS_HOSTS,
  outcome: ANALYTICS_OUTCOMES, freshness: ANALYTICS_FRESHNESS } as const;
// A full configured report takes at most15queries; five minutes keeps one watched report below200/hour.
const CACHE_MS = 300_000;
interface Cached { key: string; expires: number; report: OpsReport }
let cached: Cached[] = [];
const inflight = new Map<string, Promise<OpsReport>>();
let queryTimes: number[] = [];
// Per-isolate protection is a safety bound; it does not pretend to be a global vendor quota.
function admitQueries(now: number, n: number): boolean {
  queryTimes = queryTimes.filter(time => time > now - 3_600_000);
  if (queryTimes.length + n > 180 || queryTimes.filter(time => time > now - 60_000).length + n > 45) return false;
  for (let i = 0; i < n; i++) queryTimes.push(now);
  return true;
}
export function resetAnalyticsReportCache(): void { cached = []; queryTimes = []; inflight.clear(); }

function baseReport(env: AnalyticsEnv, period: OpsPeriod, scope: OpsScope, now: number): OpsReport {
  const collection = analyticsCollectionStatus(env), reporting = analyticsReportingStatus(env), privacy = analyticsPrivacyStatus(env);
  const from = new Date(now - ((period === '7d' ? 7 : 30) - 1) * 86400000).toISOString().slice(0, 10);
  const to = new Date(now).toISOString().slice(0, 10);
  const why = collection.status === 'disabled' && reporting.status !== 'ready' ? 'collection_disabled' : 'reporting_not_configured';
  return {
    schemaVersion: 1, status: collection.status === 'disabled' && reporting.status !== 'ready' ? 'disabled' : 'not_configured',
    period, scope, range: { from, to, timezone: 'UTC' }, queriedAt: new Date(now).toISOString(), sourceUpdatedAt: null, validUntil: null,
    sections: { overview: absent(why), daily: absent(why), breakdowns: absent(why), websiteFunnel: absent('funnel_not_configured'),
      profileFunnel: absent('profile_analytics_disabled'), retention: absent('profile_analytics_disabled'),
      quality: absent(why), context: absent(why), delivery: absent('delivery_health_not_persisted') },
    setup: { collection: collection.status, reporting: reporting.status === 'ready' ? 'ready' : 'not_configured',
      privacy: privacy.status === 'ready' ? 'ready' : 'not_configured', missing: [...new Set([...collection.missing, ...reporting.missing, ...privacy.missing])] },
    mixpanelUrl: reporting.status === 'ready' ? `${MIXPANEL_HOSTS[env.MIXPANEL_REGION as MixpanelRegion].query}/project/${env.MIXPANEL_PROJECT_ID}/view/${env.MIXPANEL_WORKSPACE_ID ?? 'all'}/app/events` : null,
  };
}

/** Current UTC calendar-day range, including today. Anonymous requests are counts, never people. */
export async function getOpsReport(env: AnalyticsEnv, options: { period?: OpsPeriod; scope?: OpsScope } = {}, deps: AnalyticsDependencies = {}): Promise<OpsReport> {
  const period: OpsPeriod = options.period === '30d' ? '30d' : '7d';
  const scope: OpsScope = options.scope === 'production' || options.scope === 'all' ? options.scope : 'internal';
  const now = (deps.now ?? Date.now)();
  const base = baseReport(env, period, scope, now);
  if (base.setup.reporting !== 'ready') return base;
  // This key stays in memory only; a changed credential must not receive a previous account's cache.
  const config = JSON.stringify([env.MIXPANEL_REGION, env.MIXPANEL_PROJECT_ID, env.MIXPANEL_WORKSPACE_ID, env.MIXPANEL_QUERY_USERNAME,
    env.MIXPANEL_QUERY_SECRET, env.ANALYTICS_PROFILE_ENABLED, env.ANALYTICS_PRIVACY_READY, env.ANALYTICS_ID_KEY, env.MIXPANEL_GDPR_TOKEN,
    env.MIXPANEL_WEBSITE_FUNNEL_ID, env.MIXPANEL_PROFILE_FUNNEL_ID, env.MIXPANEL_PROJECT_TIMEZONE]);
  const key = `${config}\0${period}\0${scope}\0${base.range.to}`;
  if (!deps.fetch) {
    const prior = cached.find(item => item.key === key && item.expires > now);
    if (prior) return structuredClone(prior.report);
    const pending = inflight.get(key);
    if (pending) return structuredClone(await pending);
  }
  const work = buildReport(env, base, now, deps);
  if (!deps.fetch) inflight.set(key, work);
  try {
    const report = await work;
    // Failed sections never gain a newer deadline from a previously cached report.
    if (!deps.fetch && report.status !== 'unavailable') {
      cached = cached.filter(item => item.expires > now && item.key !== key).slice(-5);
      cached.push({ key, expires: now + CACHE_MS, report: structuredClone(report) });
    }
    return report;
  } finally { if (!deps.fetch) inflight.delete(key); }
}

async function buildReport(env: AnalyticsEnv, report: OpsReport, now: number, deps: AnalyticsDependencies): Promise<OpsReport> {
  const { from, to } = report.range;
  const where = scopeFilter(report.scope);
  const common = { event: 'shortstop_request', from_date: from, to_date: to, unit: 'day', type: 'general', limit: '60', where };
  const profileReady = analyticsProfileStatus(env).status === 'ready';
  // Include older birth cohorts so D30 can be observed without counting an immature bucket as zero.
  const cohortFrom = new Date(Date.parse(`${from}T00:00:00Z`) - 32 * 86400000).toISOString().slice(0, 10);
  const requests: Array<{ key: string; endpoint: 'segmentation' | 'segmentation/average' | 'retention' | 'funnels'; params: Record<string, string> }> =
    Object.keys(dimensions).map(key => ({ key, endpoint: 'segmentation', params: { ...common, on: `properties["${key}"]` } }));
  requests.push({ key: 'partial', endpoint: 'segmentation', params: { ...common, on: 'properties["partial"]' } },
    { key: 'continued', endpoint: 'segmentation', params: { ...common, on: 'properties["continued"]' } },
    { key: 'context_updated', endpoint: 'segmentation', params: { ...common, on: 'properties["context_updated"]' } },
    { key: 'latency', endpoint: 'segmentation/average', params: { ...common, on: 'properties["duration_ms"]' } },
    { key: 'identity_kind', endpoint: 'segmentation', params: { ...common, on: 'properties["identity_kind"]' } },
    { key: 'profile_actions', endpoint: 'segmentation', params: { ...common, event: 'shortstop_profile', on: 'properties["action"]' } });
  if (profileReady) {
    const profiles = combine(where, 'properties["identity_kind"] == "connected_profile"');
    const sportsTools = ANALYTICS_TOOLS.slice(0, 8).map(tool => `properties["tool"] == "${tool}"`).join(' or ');
    const successfulSports = combine(combine(profiles, `(${sportsTools})`), 'properties["outcome"] == "success"');
    // One bucket over the entire range: summing daily uniques would overcount returning profiles.
    const { unit: _unit, ...wholeRange } = common;
    requests.push({ key: 'profiles', endpoint: 'segmentation', params: { ...wholeRange, where: profiles, type: 'unique', interval: report.period === '7d' ? '7' : '30' } },
      { key: 'retention', endpoint: 'retention', params: { project_id: env.MIXPANEL_PROJECT_ID!, from_date: cohortFrom, to_date: to,
        born_event: 'shortstop_request', event: 'shortstop_request', born_where: successfulSports,
        where: successfulSports, retention_type: 'birth', interval: '1', unit: 'day', interval_count: '31', unbounded_retention: 'false' } });
  }
  if (/^[1-9][0-9]{0,15}$/.test(env.MIXPANEL_WEBSITE_FUNNEL_ID ?? '')) requests.push({ key: 'website_funnel', endpoint: 'funnels', params: {
    from_date: from, to_date: to, funnel_id: env.MIXPANEL_WEBSITE_FUNNEL_ID!, interval: report.period === '7d' ? '7' : '30',
    where: combine(where, 'properties["identity_kind"] == "web_session"'), length: '1', length_unit: 'hour',
  } });
  if (profileReady && /^[1-9][0-9]{0,15}$/.test(env.MIXPANEL_PROFILE_FUNNEL_ID ?? '')) requests.push({ key: 'profile_funnel', endpoint: 'funnels', params: {
    from_date: from, to_date: to, funnel_id: env.MIXPANEL_PROFILE_FUNNEL_ID!, interval: report.period === '7d' ? '7' : '30',
    where: combine(where, 'properties["identity_kind"] == "connected_profile"'), length: '1', length_unit: 'day',
  } });
  if (!admitQueries(now, requests.length)) {
    for (const key of ['overview', 'daily', 'breakdowns', 'quality', 'context'] as const) report.sections[key] = failed('query_budget');
    report.status = 'unavailable';
    return report;
  }
  const replies = new Map<string, VendorReply>();
  // Transport also caps simultaneous queries across different report ranges/scopes in this isolate.
  for (let offset = 0; offset < requests.length; offset += 4) {
    const group = requests.slice(offset, offset + 4);
    const settled = await Promise.allSettled(group.map(request => queryMixpanel(env, request.endpoint, request.params, deps)));
    for (let i = 0; i < group.length; i++) {
      const reply = settled[i];
      replies.set(group[i].key, reply.status === 'fulfilled' ? reply.value : { ok: false, status: null, reason: 'network' });
    }
  }
  const get = (key: string): VendorReply => replies.get(key) ?? { ok: false, status: null, reason: 'http' };
  const out = seriesOf(get('outcome'), ANALYTICS_OUTCOMES, from, to);
  const metrics: Metric[] = [];
  if (out) {
    const total = sum(out), success = sum(out, 'success');
    metrics.push(metric('requests', 'Requests', total, 'count', 'Completed top-level tool and HTTP mirror requests, including errors; retries are deduplicated.'),
      metric('success_percent', 'Successful requests', ratio(success, total), 'percent', 'Successful requests divided by all completed requests.', total),
      metric('errors', 'Errors and refusals', total - success, 'count', 'Completed requests whose outcome is error, refused, busy or sign-in.'));
    const dates: string[] = [];
    for (let time = Date.parse(`${from}T00:00:00Z`); time <= Date.parse(`${to}T00:00:00Z`); time += 86400000) dates.push(new Date(time).toISOString().slice(0, 10));
    report.sections.daily = ready(dates.map(date => ({ date, requests: Object.values(out).reduce((n, values) => n + (values[date] ?? 0), 0) })));
    const latency = get('latency'), averages = latency.ok ? obj(obj(latency.data)?.results) : null;
    let weighted = 0, valid = !!averages;
    for (const { date, requests: n } of report.sections.daily.data!) {
      const average = averages?.[date];
      if (n > 0 && (!num(average) || average > 600_000)) valid = false;
      else if (n > 0 && num(average)) weighted += average * n;
    }
    metrics.push(metric('mean_latency_ms', 'Mean response time', valid && total > 0 ? Math.round(weighted / total) : null,
      'ms', 'Daily duration means weighted by completed request counts; includes source fetch time.', valid ? total : null));
  } else {
    report.sections.daily = failed(reason(get('outcome')));
  }
  let active: number | null = null;
  if (profileReady) {
    const data = seriesOf(get('profiles'), ['shortstop_request'], from, to);
    if (data && Object.values(data).every(values => Object.keys(values).length <= 1)) active = sum(data);
  }
  metrics.push(metric('connected_profiles', 'Active connected profiles', active, 'count',
    'Distinct pseudonymous connected profile generations with a request in the selected range. Anonymous requests and browser sessions are excluded; reactivation starts a new generation.'));
  const identityCounts = seriesOf(get('identity_kind'), ['request', 'connected_profile'], from, to);
  metrics.push(metric('request_scoped_requests', 'Request-scoped requests', identityCounts ? sum(identityCounts, 'request') : null, 'count',
    'Requests using a fresh per-request ID. Includes anonymous callers and connected callers when stable profile analytics is disabled; these IDs are not people.'),
  metric('profile_linked_requests', 'Profile-linked requests', identityCounts ? sum(identityCounts, 'connected_profile') : null, 'count',
    'Requests using an eligible connected profile generation ID. This is a request count, not distinct profiles or people.'));
  const actions = seriesOf(get('profile_actions'), PROFILE_ACTIONS, from, to);
  const actionLabels = { create: 'Profile creations', connect: 'Profile connections', link: 'Profile links', learn: 'Learning actions', recall: 'Context recalls',
    pause: 'Learning pauses', resume: 'Learning resumes', clear: 'Learning clears', export: 'Profile exports' } as const;
  for (const [action, label] of Object.entries(actionLabels)) metrics.push(metric(`profile_${action}`, label, actions ? sum(actions, action) : null, 'count',
    `Successful ${action} lifecycle actions observed at the profile store or final tool guard. Counts actions, not distinct profiles or people; these totals are not an ordered activation funnel.`));
  report.sections.overview = out ? ready(metrics) : failed(reason(get('outcome')));
  const breakdowns: Breakdown[] = [];
  let breakdownFailure: SectionReason | null = null;
  for (const [dimension, labels] of Object.entries(dimensions)) {
    const data = seriesOf(get(dimension), labels, from, to);
    if (!data) { breakdownFailure = reason(get(dimension)); continue; }
    breakdowns.push({ dimension: dimension as Breakdown['dimension'], items: labels.map(key => ({ key, count: sum(data, key) })).filter(item => item.count > 0) });
  }
  // A section never silently omits a failed dimension.
  report.sections.breakdowns = breakdownFailure ? failed(breakdownFailure) : ready(breakdowns);
  const freshness = seriesOf(get('freshness'), ANALYTICS_FRESHNESS, from, to);
  const partial = seriesOf(get('partial'), ['true', 'false'], from, to);
  if (freshness && partial) {
    const current = sum(freshness, 'fresh') + sum(freshness, 'expired') + sum(freshness, 'unavailable');
    const annotated = sum(partial, 'true') + sum(partial, 'false');
    report.sections.quality = ready([
      metric('fresh_percent', 'Fresh result coverage', ratio(sum(freshness, 'fresh'), current), 'percent',
        'Fresh results divided by requests carrying fresh, expired or unavailable classification; static/profile replies are excluded.', current),
      metric('expired_results', 'Expired final results', sum(freshness, 'expired'), 'count', 'Final results explicitly classified expired after the freshness guard.'),
      metric('partial_percent', 'Partial answers', ratio(sum(partial, 'true'), annotated), 'percent', 'Partial results divided by results explicitly annotated partial=true or false.', annotated),
    ]);
  } else report.sections.quality = failed(!freshness ? reason(get('freshness')) : reason(get('partial')));
  const continued = seriesOf(get('continued'), ['true', 'false'], from, to);
  const updated = seriesOf(get('context_updated'), ['true', 'false'], from, to);
  report.sections.context = continued && updated ? ready([
    metric('continued_context', 'Shared context continued', sum(continued, 'true'), 'count', 'Requests whose final memory metadata confirms actual prior context continuation.'),
    metric('continued_percent', 'Context continuation rate', ratio(sum(continued, 'true'), sum(continued, 'true') + sum(continued, 'false')), 'percent',
      'Confirmed continuations divided by requests explicitly reporting continued=true or false.', sum(continued, 'true') + sum(continued, 'false')),
    metric('context_updated', 'Context updates', sum(updated, 'true'), 'count', 'Requests whose final memory metadata confirms a context update.'),
  ]) : failed(!continued ? reason(get('continued')) : reason(get('context_updated')));
  if (profileReady) {
    report.sections.retention = retentionOf(get('retention'), cohortFrom, to, now);
    report.sections.profileFunnel = replies.has('profile_funnel') ? funnelOf(get('profile_funnel'), 'connected_profile') : absent('funnel_not_configured');
  }
  if (replies.has('website_funnel')) report.sections.websiteFunnel = funnelOf(get('website_funnel'), 'web_session');
  const states = Object.values(report.sections).map(section => section.status);
  report.status = states.every(state => state === 'ready') ? 'ready' : states.some(state => state === 'ready') ? 'partial' : 'unavailable';
  if (states.some(state => state === 'ready')) report.validUntil = new Date(now + CACHE_MS).toISOString();
  return report;
}

function retentionOf(reply: VendorReply, from: string, to: string, now: number): OpsSection<Retention> {
  const rows = reply.ok ? obj(reply.data) : null;
  if (!rows || Object.keys(rows).length > 62) return failed(reason(reply));
  const cohorts: Retention['cohorts'] = [];
  for (const [date, raw] of Object.entries(rows)) {
    const row = obj(raw);
    if (!DATE.test(date) || date < from || date > to || !row || !count(row.first) || !Array.isArray(row.counts) ||
        row.counts.length > 32) return failed('invalid_response');
    const first = row.first, counts: unknown[] = row.counts;
    if (counts.some(n => !count(n) || n > first)) return failed('invalid_response');
    const mature = (day: number): number | null => {
      // Birth cohorts span a calendar day; the entire cohort needs (day+1) full 24h intervals.
      const completeAt = Date.parse(`${date}T00:00:00Z`) + (day + 2) * 86400000;
      return now >= completeAt && count(counts[day]) ? ratio(counts[day], first) : null;
    };
    cohorts.push({ date, size: row.first, day1: mature(1), day7: mature(7), day30: mature(30) });
  }
  cohorts.sort((a, b) => a.date.localeCompare(b.date));
  return ready({ identity: 'connected_profile', cohortRange: { from, to }, cohorts, definition:
    'Birth cohorts begin at a connected profile generation’s first successful sports-tool request and return on successful sports-tool use; profile controls do not count. The lookback extends 32 days before the selected range to include mature D30 cohorts. D1/D7/D30 are exact 24-hour return intervals, not rolling return rates. Immature or unreturned vendor buckets stay unavailable.' });
}

function funnelOf(reply: VendorReply, identity: Funnel['identity']): OpsSection<Funnel> {
  const data = reply.ok ? obj(obj(reply.data)?.data) : null;
  if (!data || Object.keys(data).length > 1) return failed(reason(reply));
  if (!Object.keys(data).length) return ready({ identity, steps: [], conversionPercent: null, definition: 'Ordered saved funnel; no eligible entries in this range.' });
  const row = obj(Object.values(data)[0]);
  if (!row || !Array.isArray(row.steps) || row.steps.length < 2 || row.steps.length > 5) return failed('invalid_response');
  const approvedLabels: Record<string, string> = identity === 'web_session'
    ? { page_view: 'Viewed site', copy_mcp: 'Copied MCP address', install_open: 'Opened setup', connect_open: 'Opened connection',
      'Viewed site': 'Viewed site', 'Copied MCP address': 'Copied MCP address', 'Opened setup': 'Opened setup' }
    : { connect: 'Connected profile', learn: 'Learned from a turn', recall: 'Used shared context',
      'Connected profile': 'Connected profile', 'First successful sports request': 'First successful sports request', 'Used shared context': 'Used shared context' };
  const steps: Funnel['steps'] = [];
  for (let i = 0; i < row.steps.length; i++) {
    const step = obj(row.steps[i]);
    if (!step || !count(step.count) || (i > 0 && step.count > steps[i - 1].count)) return failed('invalid_response');
    const allowedEvent = typeof step.event === 'string' && (step.event === 'shortstop_web' && identity === 'web_session' ||
      identity === 'connected_profile' && ['shortstop_profile', 'shortstop_request'].includes(step.event) || /^\$custom_event:[0-9]{1,16}$/.test(step.event));
    if (!allowedEvent) return failed('invalid_response');
    const reportedLabel = typeof step.step_label === 'string' ? step.step_label : typeof step.goal === 'string' ? step.goal : '';
    // Do not invent step meaning from its position or echo arbitrary vendor report prose.
    steps.push({ key: `step_${i + 1}`, label: Object.hasOwn(approvedLabels, reportedLabel) ? approvedLabels[reportedLabel] : `Step ${i + 1}`, count: step.count });
  }
  return ready({ identity, steps, conversionPercent: ratio(steps.at(-1)!.count, steps[0].count), definition: identity === 'web_session'
    ? 'Ordered actions within one anonymous browser session and a one-hour window. These sessions are not people and are not linked to profile connections.'
    : 'Ordered connected profile generation actions within one day. Anonymous requests and website sessions are excluded.' });
}
