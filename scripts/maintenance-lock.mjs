// macOS kernel-held exclusion. No PID guessing, stale-file unlinking, credentials or network.
import { spawn } from 'node:child_process';
import { constants } from 'node:fs';
import { lstat, mkdir, open } from 'node:fs/promises';
import { dirname } from 'node:path';

export class MaintenanceLockError extends Error {
  constructor(code) { super(code); this.code = code; }
}

export async function assertPrivateFile(file) {
  const stat = await lstat(file);
  if (!stat.isFile() || stat.isSymbolicLink() || (stat.mode & 0o777) !== 0o600 || (process.getuid && stat.uid !== process.getuid())) {
    throw new MaintenanceLockError('private-file-invalid');
  }
}

function lockDescriptor(fd, signal) {
  return new Promise((done, reject) => {
    if (signal?.aborted) { reject(new MaintenanceLockError('cancelled')); return; }
    const child = spawn('/opt/homebrew/bin/gtimeout', ['--signal=TERM', '--kill-after=1s', '3s', '/usr/bin/lockf', '-s', '-t', '0', '3'], {
      detached: true, stdio: ['ignore', 'ignore', 'ignore', fd],
    });
    const stop = () => { if (child.pid) { try { process.kill(-child.pid, 'SIGKILL'); } catch {} } };
    signal?.addEventListener('abort', stop, { once: true });
    if (signal?.aborted) stop();
    child.once('exit', stop);
    child.once('error', () => {
      stop(); signal?.removeEventListener('abort', stop);
      reject(new MaintenanceLockError('lock-failed'));
    });
    child.once('close', (code) => {
      stop(); signal?.removeEventListener('abort', stop);
      if (signal?.aborted) reject(new MaintenanceLockError('cancelled'));
      else if (code === 75) reject(new MaintenanceLockError('run-locked'));
      else if (code !== 0) reject(new MaintenanceLockError('lock-failed'));
      else done();
    });
  });
}

export async function acquireMaintenanceLock(file, signal) {
  let handle;
  try {
    if (signal?.aborted) throw new MaintenanceLockError('cancelled');
    await mkdir(dirname(file), { recursive: true, mode: 0o700 });
    handle = await open(file, constants.O_CREAT | constants.O_RDWR | constants.O_NOFOLLOW, 0o600);
    await assertPrivateFile(file);
    await lockDescriptor(handle.fd, signal);
    if (signal?.aborted) throw new MaintenanceLockError('cancelled');
    // flock belongs to this shared open-file description. Parent and inheriting supervisors retain it.
    // Never unlink the file; kernel release on the last close makes stale contents harmless.
    const release = () => handle.close();
    release.fd = handle.fd;
    return release;
  } catch (error) {
    await handle?.close().catch(() => {});
    if (error instanceof MaintenanceLockError) throw error;
    throw new MaintenanceLockError('lock-failed');
  }
}
