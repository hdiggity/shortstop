export const ORIGIN: string;
export const REGISTRY_URL: string;
export const REPORT_DIR: string;
export const LIMITS: Readonly<{ spacingMs: number; requestMs: number; runMs: number; registryBytes: number; replyBytes: number; sources: number; endpoints: number }>;
export const TLS_OPTIONS: Readonly<{ minVersion: 'TLSv1.3'; maxVersion: 'TLSv1.3'; ecdhCurve: 'X25519MLKEM768' }>;
export interface ProbeItem {
  id: string;
  endpoint?: string;
  status: string;
  reason: string;
  ignored?: Array<{ endpoint: string; reason: string }>;
  startedAt?: string;
  finishedAt?: string;
  httpStatus?: number;
  asOf?: string;
  ageS?: number;
}
export interface ProbeReport {
  version: number;
  status: string;
  reason: string;
  startedAt: string;
  updatedAt: string;
  finishedAt: string | null;
  registryAt: string | null;
  registryBuilt: string | null;
  results: ProbeItem[];
  counts: Record<string, number>;
}
export interface ProbeDependencies {
  fetch(url: string, init: { signal: AbortSignal; redirect: 'manual'; credentials: 'omit' }): Promise<Response>;
  now(): number;
  sleep(ms: number, signal: AbortSignal): Promise<void>;
  progress(report: ProbeReport): Promise<void>;
}
export function planRegistry(registry: unknown, only?: string[]): ProbeItem[];
export function publicFetch(input: string | URL, init?: { signal?: AbortSignal }): Promise<Response>;
export function sleep(ms: number, signal: AbortSignal): Promise<void>;
export function runDailyProbe(options?: { only?: string[]; signal?: AbortSignal; maxRunMs?: number }, dependencies?: Partial<ProbeDependencies>): Promise<ProbeReport>;
export function createReporter(now?: number, options?: { latest?: boolean }): Promise<(report: unknown) => Promise<void>>;
export function cliOptions(args: string[]): { only?: string[] };
export function main(args?: string[]): Promise<number>;
