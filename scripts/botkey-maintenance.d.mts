export const STATE_FILE: string;
export const DIRECTORY_URL: string;
export const LIMITS: Readonly<{ rotateMs: number; overlapMs: number; runMs: number; childMs: number; requestMs: number;
  publicBytes: number; directoryBytes: number; stateBytes: number }>;
export const TLS_OPTIONS: Readonly<{ minVersion: 'TLSv1.3'; maxVersion: 'TLSv1.3'; ecdhCurve: 'X25519MLKEM768' }>;
export interface PublicKey { kid: string; x: string }
export interface KeyAge { kid: string; createdAt: string }
export interface Pending { op: 'rotate' | 'retire'; phase: 'local' | 'publish'; before: string[]; after: string[] | null; startedAt: string }
export interface MaintenanceState {
  version: 1;
  current: KeyAge;
  previous: KeyAge | null;
  published: { kids: string[]; confirmedAt: string };
  pending: Pending | null;
}
export interface MaintenanceReport { status: 'ok' | 'pending' | 'failed' | 'locked'; reason: string }
export interface ReleaseLock { (): Promise<void>; fd?: number }
export interface Dependencies {
  now(): number;
  load(): Promise<MaintenanceState | null>;
  save(state: MaintenanceState): Promise<void>;
  run(command: 'public' | 'rotate' | 'retire' | 'push', signal: AbortSignal): Promise<string>;
  fetch(url: string, options: { signal: AbortSignal }): Promise<Response>;
  acquire(signal?: AbortSignal): Promise<ReleaseLock>;
}
export function parseLocalPublic(text: string): Promise<PublicKey[]>;
export function parseDirectory(value: unknown): Promise<PublicKey[]>;
export function validateState(state: unknown, now: number): MaintenanceState;
export function publicDirectoryFetch(input?: string | URL, options?: { signal?: AbortSignal }): Promise<Response>;
export function runMaintenance(options?: { mode?: 'check' | 'init'; createdAt?: string; signal?: AbortSignal; maxRunMs?: number },
  injected?: Partial<Dependencies>): Promise<MaintenanceReport>;
export function assertPrivateFile(file: string): Promise<void>;
export function createStateStore(file?: string): Pick<Dependencies, 'load' | 'save'>;
export function spawnBounded(command: string, args: string[], options?: { signal?: AbortSignal; timeoutMs?: number; fd?: number }): Promise<string>;
export function acquireFileLock(file: string, signal?: AbortSignal): Promise<ReleaseLock>;
export function runHelper(command: 'public' | 'rotate' | 'retire' | 'push', signal?: AbortSignal, fd?: number): Promise<string>;
export function cliOptions(args: string[]): { mode: 'check' | 'init'; createdAt?: string };
export function main(args?: string[]): Promise<number>;
