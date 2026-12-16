export class MaintenanceLockError extends Error {
  readonly code: 'run-locked' | 'lock-failed' | 'cancelled' | 'private-file-invalid';
  constructor(code: MaintenanceLockError['code']);
}
export interface ReleaseLock { (): Promise<void>; fd: number }
export function assertPrivateFile(file: string): Promise<void>;
export function acquireMaintenanceLock(file: string, signal?: AbortSignal): Promise<ReleaseLock>;
