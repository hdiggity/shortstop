import { PROFILES_OBJECT, PROFILES_OP } from '../mcp/contracts.ts';
import type { ProfileEnv, DoStub, DoNamespace } from '../mcp/contracts.ts';
import type { Sql, SqlValue } from '../sql.ts';
import type { AnalyticsEnv, AnalyticsDependencies } from '../analytics/mixpanel.ts';
import { analyticsCollectionStatus, analyticsPrivacyStatus, checkAnalyticsPrivacyJob, submitAnalyticsPrivacyJob } from '../analytics/mixpanel.ts';
import type { AnalyticsEvent } from '../analytics/schema.ts';

export const ANALYTICS_SCHEMA = `
CREATE TABLE IF NOT EXISTS analytics_subjects (
  profile_id TEXT PRIMARY KEY, distinct_id TEXT NOT NULL UNIQUE, created_at INTEGER NOT NULL
) WITHOUT ROWID;
CREATE TABLE IF NOT EXISTS analytics_controls (
  profile_id TEXT PRIMARY KEY, changed_at INTEGER NOT NULL
) WITHOUT ROWID;
CREATE TABLE IF NOT EXISTS analytics_erasures (
  distinct_id TEXT PRIMARY KEY, profile_id TEXT, created_at INTEGER NOT NULL, updated_at INTEGER NOT NULL,
  tracking_id TEXT, state TEXT NOT NULL DEFAULT 'QUEUED', next_attempt INTEGER NOT NULL, attempts INTEGER NOT NULL DEFAULT 0,
  error TEXT
) WITHOUT ROWID;
CREATE INDEX IF NOT EXISTS analytics_erasures_due ON analytics_erasures(next_attempt);
`;
interface Writer {
  run(sql: string, ...args: SqlValue[]): number;
  one<T>(sql: string, ...args: SqlValue[]): T | null;
}

/** Written atomically with consent/profile changes; vendor erasure never depends on an in-memory callback. */
export function enqueueAnalyticsErasure(w: Writer, profileId: string, now: number, forgetProfile = false): void {
  w.run(`INSERT OR IGNORE INTO analytics_erasures (distinct_id, profile_id, created_at, updated_at, next_attempt)
    SELECT distinct_id, ?, ?, ?, ? FROM analytics_subjects WHERE profile_id = ?`,
  forgetProfile ? null : profileId, now, now, now, profileId);
  w.run('DELETE FROM analytics_subjects WHERE profile_id = ?', profileId);
  if (forgetProfile) {
    w.run('UPDATE analytics_erasures SET profile_id = NULL WHERE profile_id = ?', profileId);
    w.run('DELETE FROM analytics_controls WHERE profile_id = ?', profileId);
  }
}

export async function dispatchConnectedAnalytics(env: Partial<ProfileEnv> & AnalyticsEnv, event: AnalyticsEvent,
  info: { grantId: string; started: number }): Promise<unknown> {
  if (!env.PROFILES || analyticsCollectionStatus(env).status !== 'ready') return;
  return env.PROFILES.getByName(PROFILES_OBJECT).fetch(PROFILES_OP, {
    method: 'POST', headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ op: 'analytics-record', grantId: info.grantId, started: info.started, event }),
  });
}

/** Only fixed admission metadata crosses the internal boundary; never forward raw request headers. */
export function withProfileAnalytics(stub: DoStub, request: Request, env: AnalyticsEnv & { ANALYTICS_TRAFFIC?: string }, surface: 'api' | 'mcp' | 'oauth'): DoStub {
  if (analyticsCollectionStatus(env).status !== 'ready') return stub;
  const hint = request.headers.get('x-shortstop-traffic');
  const traffic = env.ANALYTICS_TRAFFIC === 'test' || hint === 'test' ? 'test' : hint === 'internal' ? 'internal' : env.ANALYTICS_TRAFFIC === 'production' ? 'production' : 'internal';
  const analytics = { enabled: request.headers.get('dnt') !== '1' && request.headers.get('sec-gpc') !== '1', traffic, surface };
  return { fetch(input, init) {
    if (input !== PROFILES_OP || init?.method !== 'POST' || typeof init.body !== 'string') return stub.fetch(input, init);
    try { return stub.fetch(input, { ...init, body: JSON.stringify({ ...JSON.parse(init.body), analytics }) }); }
    catch { return stub.fetch(input, init); }
  } };
}

export function profileAnalyticsEnv<T extends Partial<ProfileEnv> & AnalyticsEnv & { ANALYTICS_TRAFFIC?: string }>(env: T, request: Request, surface: 'api' | 'mcp' | 'oauth'): T {
  if (!env.PROFILES || analyticsCollectionStatus(env).status !== 'ready') return env;
  const namespace = env.PROFILES;
  const PROFILES: DoNamespace = { getByName(name) { return withProfileAnalytics(namespace.getByName(name), request, env, surface); } };
  return { ...env, PROFILES };
}

interface ErasureRow {
  distinct_id: string; tracking_id: string | null; state: string; attempts: number;
}
/** Delivery and erasure use one serial lane; normal profile reads/writes never await vendor traffic. */
export class AnalyticsDelivery {
  private tail: Promise<unknown> = Promise.resolve();
  private flushing: Promise<void> | null = null;
  private queued = 0;
  private sql: Sql;
  private env: AnalyticsEnv;
  private tally: (rows: number) => void;
  private deps: AnalyticsDependencies;
  constructor(sql: Sql, env: AnalyticsEnv, tally: (rows: number) => void, deps: AnalyticsDependencies = {}) {
    this.sql = sql; this.env = env; this.tally = tally; this.deps = deps;
  }

  publish<T>(work: () => Promise<T>, privacy = false): Promise<T | undefined> {
    if (!privacy && this.queued >= 8) return Promise.resolve(undefined);
    this.queued++;
    const next = this.tail.then(work, work).finally(() => { this.queued--; });
    this.tail = next.catch(() => undefined); return next;
  }

  flush(): Promise<void> {
    if (this.flushing) return this.flushing;
    const task = this.publish(async () => {
      const now = (this.deps.now ?? Date.now)();
      const slot = this.sql.one<{ v: string }>("SELECT v FROM meta WHERE k = 'analytics-privacy-at'");
      if (slot && Number(slot.v) > now) return;
      const jobs = this.sql.all<ErasureRow>("SELECT distinct_id, tracking_id, state, attempts FROM analytics_erasures WHERE state <> 'SUCCESS' AND next_attempt <= ? ORDER BY created_at LIMIT 1", now);
      for (const job of jobs) {
        if (analyticsPrivacyStatus(this.env).status === 'ready') this.sql.batch(() => {
          const written = this.sql.run("INSERT INTO meta(k,v) VALUES('analytics-privacy-at',?) ON CONFLICT(k) DO UPDATE SET v=excluded.v", String(now + 1100));
          if (written) this.tally(written);
        });
        const response = job.tracking_id
          ? await checkAnalyticsPrivacyJob(this.env, 'deletion', job.tracking_id, this.deps)
          : await submitAnalyticsPrivacyJob(this.env, 'deletion', [job.distinct_id], this.deps);
        const at = (this.deps.now ?? Date.now)();
        const result = response.ok ? response.jobs[0] : null;
        // A missing/failed vendor job is resubmitted, with the same pseudonym, after a bounded backoff.
        const terminalFailure = result && ['FAILURE', 'REVOKED', 'NOT_FOUND'].includes(result.state);
        const state = result?.state === 'SUCCESS' ? 'SUCCESS' : terminalFailure ? 'QUEUED' : result?.state ?? 'QUEUED';
        const tracking = terminalFailure ? null : result?.trackingId ?? job.tracking_id;
        const delay = state === 'SUCCESS' ? 0 : Math.min(3600000, 60000 * 2 ** Math.min(job.attempts, 6));
        this.sql.batch(() => {
          const written = this.sql.run('UPDATE analytics_erasures SET tracking_id = ?, state = ?, updated_at = ?, next_attempt = ?, attempts = attempts + 1, error = ? WHERE distinct_id = ?',
            tracking, state, at, at + delay, response.ok ? null : response.reason, job.distinct_id);
          if (written) this.tally(written);
        });
      }
      // Keep completion receipts for 30 days; unresolved erasures are never silently discarded.
      this.sql.batch(() => {
        const written = this.sql.run("DELETE FROM analytics_erasures WHERE state = 'SUCCESS' AND updated_at < ?", now - 30 * 86400000);
        if (written) this.tally(written);
      });
    }, true);
    this.flushing = task.finally(() => { this.flushing = null; });
    return this.flushing;
  }
}
