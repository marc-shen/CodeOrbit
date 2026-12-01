import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { sleep } from '../core/util.js';

const execute = promisify(execFile);
export async function processIdentity(pid: number): Promise<string | undefined> {
  try { return (await execute('ps', ['-p', String(pid), '-o', 'lstart=', '-o', 'command='], {env: {...process.env, LC_ALL: 'C'}})).stdout.trim() || undefined; }
  catch { return undefined; }
}

export function signalGroup(pid: number, signal: NodeJS.Signals): void {
  try { process.kill(-pid, signal); }
  catch (error) { if ((error as NodeJS.ErrnoException).code !== 'ESRCH') throw error; }
}

export async function stopOwnedGroup(pid: number, identity: string, grace: number): Promise<boolean> {
  const current = await processIdentity(pid);
  if (!current) return true;
  if (current !== identity) return false;
  signalGroup(pid, 'SIGTERM');
  const deadline = Date.now() + grace;
  while (Date.now() < deadline) {
    if (!await processIdentity(pid)) return true;
    await sleep(100);
  }
  if (await processIdentity(pid) === identity) signalGroup(pid, 'SIGKILL');
  for (let i = 0; i < 20; i++) { if (!await processIdentity(pid)) return true; await sleep(100); }
  return false;
}
