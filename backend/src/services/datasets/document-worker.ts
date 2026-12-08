import type { ChildProcess } from 'node:child_process';

export const isolateDocumentWorker = process.platform !== 'win32';

export function killDocumentWorker(child: ChildProcess): void {
  if (!child.pid) return;
  try {
    if (isolateDocumentWorker) process.kill(-child.pid, 'SIGKILL');
    else child.kill('SIGKILL');
  } catch {
    // The worker or its process group may have exited before the timeout.
  }
}
